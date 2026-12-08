package com.yee94.yuri.nsh;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Pure-Java notification-only SSE stream client for `/api/notifications/native-stream`.
 * Reuses `RuntimeBridgeHttp` (direct LAN with `/health` serverId pinning) and `RelayTunnel`
 * (P-256 E2EE relay-v1), keeping all credentials in memory with zero external dependencies.
 */
public final class NotificationStreamClient implements Closeable {
    public static final String PATH = "/api/notifications/native-stream";
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int HEALTH_TIMEOUT_MS = 8_000;
    private static final int READ_TIMEOUT_MS = 90_000;
    private static final long RELAY_STREAM_TIMEOUT_SEC = 24L * 60L * 60L;

    public enum FailureKind {
        NETWORK(false, "reconnecting"),
        RELAY(false, "reconnecting"),
        RESPONSE(false, "reconnecting"),
        IDENTITY(false, "reconnecting"),
        AUTH(true, "auth"),
        INITIALIZATION(true, "reconnecting");

        public final boolean permanent;
        public final String label;

        FailureKind(boolean permanent, String label) {
            this.permanent = permanent;
            this.label = label;
        }
    }

    public interface Listener {
        void onEvent(String id, Map<String, Object> event);
        void onFailure(FailureKind failure);
    }

    private final AtomicBoolean closed = new AtomicBoolean();
    private final Object cancelLock = new Object();
    private final NotificationStreamConfig config;
    private final boolean useRelay;
    private final String cursor;
    private final Listener listener;
    private final Thread worker;
    private Runnable cancelActive;
    private RelayTunnel activeTunnel;
    private volatile long lastReceivedNanos = System.nanoTime();

    public NotificationStreamClient(NotificationStreamConfig config, boolean useRelay, String cursor, Listener listener) {
        this.config = config;
        this.useRelay = useRelay;
        this.cursor = cursor == null ? "" : cursor;
        this.listener = listener;
        this.worker = new Thread(this::run, "yuri-nsh-notify-stream");
        this.worker.setDaemon(true);
        this.worker.start();
    }

    public long idleMillis() {
        return Math.max(0L, (System.nanoTime() - lastReceivedNanos) / 1_000_000L);
    }

    private void run() {
        try {
            Map<String, String> headers = buildHeaders();
            NotificationSseParser parser = new NotificationSseParser((id, data) -> {
                if (closed.get()) return;
                lastReceivedNanos = System.nanoTime();
                Map<String, Object> parsed = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(data));
                if (parsed != null) listener.onEvent(id, parsed);
            });
            if (useRelay) {
                if (config.relay == null) {
                    fail(FailureKind.INITIALIZATION);
                    return;
                }
                openRelay(headers, parser);
            } else {
                if (config.baseUrl.isEmpty()) {
                    fail(FailureKind.INITIALIZATION);
                    return;
                }
                if (config.relay != null && !verifyDirectIdentity(config.baseUrl, config.relay.serverId)) {
                    return;
                }
                openDirect(headers, parser);
            }
        } catch (Throwable error) {
            if (!closed.get()) fail(classify(error));
        }
    }

    private Map<String, String> buildHeaders() {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Accept", "text/event-stream");
        headers.put("Accept-Language", config.language);
        if (!config.token.isEmpty()) headers.put("Authorization", "Bearer " + config.token);
        if (!cursor.isEmpty()) headers.put("Last-Event-ID", cursor);
        return headers;
    }

    private boolean verifyDirectIdentity(String baseUrl, String expectedServerId) {
        if (closed.get()) return false;
        String healthUrl = joinOriginPath(baseUrl, "/health");
        if (healthUrl == null) {
            fail(FailureKind.INITIALIZATION);
            return false;
        }
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Accept", "application/json");
        try (RuntimeBridgeHttp.Stream response = RuntimeBridgeHttp.open(
                healthUrl, "GET", headers, null, CONNECT_TIMEOUT_MS, HEALTH_TIMEOUT_MS, this::attachSocket)) {
            if (closed.get()) return false;
            if (response.status != 200) {
                fail(httpFailure(response.status, false));
                return false;
            }
            byte[] data = readBounded(response.body, 8192);
            if (data == null) {
                fail(FailureKind.RESPONSE);
                return false;
            }
            Map<String, Object> parsed = RuntimeBridgeJson.object(
                    RuntimeBridgeJson.parse(new String(data, StandardCharsets.UTF_8)));
            Object serverId = parsed == null ? null : parsed.get("serverId");
            if (!expectedServerId.equals(serverId)) {
                fail(FailureKind.IDENTITY);
                return false;
            }
            return true;
        } catch (IOException error) {
            fail(FailureKind.NETWORK);
            return false;
        } catch (Exception error) {
            fail(FailureKind.RESPONSE);
            return false;
        }
    }

    private void openDirect(Map<String, String> headers, NotificationSseParser parser) {
        if (closed.get()) return;
        String url = joinOriginPath(config.baseUrl, PATH);
        if (url == null) {
            fail(FailureKind.INITIALIZATION);
            return;
        }
        try (RuntimeBridgeHttp.Stream stream = RuntimeBridgeHttp.open(
                url, "GET", headers, null, CONNECT_TIMEOUT_MS, READ_TIMEOUT_MS, this::attachSocket)) {
            if (closed.get()) return;
            if (!validSseResponse(stream.status, stream.header("content-type"))) return;
            lastReceivedNanos = System.nanoTime();
            byte[] buffer = new byte[4096];
            int count;
            while (!closed.get() && (count = stream.body.read(buffer)) >= 0) {
                if (count == 0) continue;
                lastReceivedNanos = System.nanoTime();
                byte[] chunk = new byte[count];
                System.arraycopy(buffer, 0, chunk, 0, count);
                parser.accept(chunk);
            }
            if (!closed.get()) fail(FailureKind.NETWORK);
        } catch (IOException error) {
            if (!closed.get()) fail(FailureKind.NETWORK);
        } catch (Exception error) {
            if (!closed.get()) fail(FailureKind.RESPONSE);
        }
    }

    private void openRelay(Map<String, String> headers, NotificationSseParser parser) {
        if (closed.get()) return;
        RelayTunnel tunnel;
        try {
            tunnel = new RelayTunnel(config.relay.relayUrl, config.relay.serverId, config.relay.hostEncPubJwk);
        } catch (Exception error) {
            fail(FailureKind.RELAY);
            return;
        }
        synchronized (cancelLock) {
            if (closed.get()) {
                tunnel.close();
                return;
            }
            activeTunnel = tunnel;
        }
        try {
            tunnel.stream(PATH, "GET", headers, null, RELAY_STREAM_TIMEOUT_SEC,
                    (status, responseHeaders) -> {
                        String contentType = responseHeaders == null ? null : responseHeaders.get("content-type");
                        if (!validSseResponse(status, contentType)) {
                            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                        }
                        lastReceivedNanos = System.nanoTime();
                    },
                    chunk -> {
                        if (closed.get()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                        lastReceivedNanos = System.nanoTime();
                        parser.accept(chunk);
                    },
                    this::attachCancel);
            if (!closed.get()) fail(FailureKind.RELAY);
        } catch (RelayTunnelFailure failure) {
            if (!closed.get()) fail(classifyRelayFailure(failure));
        } catch (Exception error) {
            if (!closed.get()) fail(FailureKind.RESPONSE);
        } finally {
            tunnel.close();
            synchronized (cancelLock) {
                if (activeTunnel == tunnel) activeTunnel = null;
            }
        }
    }

    private boolean validSseResponse(int status, String contentType) {
        String normalized = contentType == null ? "" : contentType.toLowerCase(Locale.ROOT);
        if (status != 200 || !normalized.startsWith("text/event-stream")) {
            fail(httpFailure(status, true));
            return false;
        }
        return true;
    }

    public static FailureKind httpFailure(int status, boolean authExpected) {
        if (authExpected && (status == 401 || status == 403)) return FailureKind.AUTH;
        return status >= 500 ? FailureKind.NETWORK : FailureKind.RESPONSE;
    }

    public static FailureKind classifyRelayFailure(RelayTunnelFailure failure) {
        if (failure.isAuthentication() || (failure.kind == RelayTunnelFailure.Kind.WEB_SOCKET_CLOSED && failure.status == 4003)) {
            return FailureKind.AUTH;
        }
        return FailureKind.RELAY;
    }

    private static FailureKind classify(Throwable error) {
        if (error instanceof RelayTunnelFailure) return classifyRelayFailure((RelayTunnelFailure) error);
        if (error instanceof IOException) return FailureKind.NETWORK;
        return FailureKind.RESPONSE;
    }

    public static String joinOriginPath(String baseUrl, String path) {
        RuntimeHostUri.Parts origin = RuntimeHostUri.parse(baseUrl);
        if (origin == null || origin.scheme == null || origin.host == null || !origin.authority) return null;
        StringBuilder out = new StringBuilder();
        out.append(origin.scheme).append("://").append(origin.host);
        if (origin.port != null) out.append(':').append(origin.port);
        out.append(path);
        return out.toString();
    }

    private static byte[] readBounded(InputStream input, int limit) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[1024];
        int total = 0;
        int count;
        while ((count = input.read(buffer)) >= 0) {
            total += count;
            if (total > limit) return null;
            out.write(buffer, 0, count);
        }
        return out.toByteArray();
    }

    private void attachSocket(Socket socket) {
        attachCancel(() -> {
            try { socket.close(); } catch (IOException ignored) { /* closed */ }
        });
    }

    private void attachCancel(Runnable cancel) {
        boolean alreadyClosed;
        synchronized (cancelLock) {
            alreadyClosed = closed.get();
            if (!alreadyClosed) cancelActive = cancel;
        }
        if (alreadyClosed && cancel != null) {
            try { cancel.run(); } catch (RuntimeException ignored) { /* closed */ }
        }
    }

    private void fail(FailureKind failure) {
        if (!closed.compareAndSet(false, true)) return;
        cancel();
        listener.onFailure(failure);
    }

    private void cancel() {
        Runnable cancel;
        RelayTunnel tunnel;
        synchronized (cancelLock) {
            cancel = cancelActive;
            cancelActive = null;
            tunnel = activeTunnel;
            activeTunnel = null;
        }
        if (cancel != null) {
            try { cancel.run(); } catch (RuntimeException ignored) { /* closed */ }
        }
        if (tunnel != null) {
            try { tunnel.close(); } catch (RuntimeException ignored) { /* closed */ }
        }
        worker.interrupt();
    }

    @Override
    public void close() {
        closed.set(true);
        cancel();
    }
}
