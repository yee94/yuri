package com.yee94.yuri.nsh;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import java.util.zip.GZIPInputStream;

/**
 * Native relay-v1 HTTP/SSE/WebSocket multiplexer. One instance owns one carrier
 * connection; a broken connection fails every stream and the next call reconnects with
 * fresh keys, never replaying a mutation. The Relay is untrusted: no bearer is placed on
 * the socket and every application byte is encrypted to the paired Host key.
 */
public final class RelayTunnel {
    public static final class Response {
        public final int status;
        public final Map<String, String> headers;
        public final byte[] body;

        Response(int status, Map<String, String> headers, byte[] body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }

        public String header(String name) { return headers.get(name.toLowerCase(Locale.ROOT)); }
    }

    public interface OnResponse { void onResponse(int status, Map<String, String> headers) throws Exception; }

    public interface OnData { void onData(byte[] chunk) throws Exception; }

    /** The bounded mailbox shared with the direct socket paths; never drops silently. */
    public static final class Inbox {
        public static final class Message {
            public final String text;
            public final byte[] binary;
            public final int closeCode;
            public final boolean closed;

            private Message(String text, byte[] binary, int closeCode, boolean closed) {
                this.text = text;
                this.binary = binary;
                this.closeCode = closeCode;
                this.closed = closed;
            }

            public boolean isText() { return text != null; }
            public boolean isClosed() { return closed; }
        }

        private final int maxMessageBytes;
        private final int maxMessages;
        private final long byteBudget;
        private final List<Message> messages = new ArrayList<>();
        private final Map<Integer, ByteArrayOutputStream> fragments = new LinkedHashMap<>();
        private boolean opened;
        private RelayTunnelFailure failure;
        private Integer closeCode;
        private long bytes;

        public Inbox(int maxMessageBytes) { this(maxMessageBytes, 2, 1024 * 1024); }

        private Inbox(int maxMessageBytes, int maxMessages, long byteBudget) {
            this.maxMessageBytes = maxMessageBytes;
            this.maxMessages = maxMessages;
            this.byteBudget = byteBudget;
        }

        public static Inbox sessionStream() { return new Inbox(1024 * 1024, 4096, 8L * 1024 * 1024); }

        // GUI TCP egress frames are at most one 16 KiB chunk plus the 4-byte stream ID.
        // The 5 MiB / 4096 budget matches iOS NativeSocketInbox.guiNetwork() and covers
        // 32 concurrent streams at 128 KiB credit without widening other domains.
        public static Inbox remotePreview() { return new Inbox(16 * 1024 + 4, 4096, 5L * 1024 * 1024); }

        // Initial WebRTC ready/offer/ICE candidates burst before fallback crosses the Relay.
        static Inbox remoteDesktop() { return new Inbox(512 * 1024, 32, 1024 * 1024); }

        public synchronized void waitUntilOpen(long timeoutMs) throws RelayTunnelFailure {
            long deadline = System.currentTimeMillis() + timeoutMs;
            while (!opened && failure == null && closeCode == null) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT);
                try { wait(remaining); } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                }
            }
            if (failure != null) throw failure;
            if (closeCode != null) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_CLOSED, closeCode);
        }

        public synchronized void didOpen() throws RelayTunnelFailure {
            if (opened || failure != null || closeCode != null) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
            opened = true;
            notifyAll();
        }

        public synchronized Message receive(long timeoutMs) throws RelayTunnelFailure {
            long deadline = System.currentTimeMillis() + timeoutMs;
            while (messages.isEmpty()) {
                if (failure != null) throw failure;
                if (closeCode != null) return new Message(null, null, closeCode, true);
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT);
                try { wait(remaining); } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                }
            }
            Message message = messages.remove(0);
            bytes -= size(message);
            return message;
        }

        public synchronized void consume(int type, byte[] payload, boolean more) throws RelayTunnelFailure {
            if (!opened || failure != null || closeCode != null || (type != 8 && type != 9)) {
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
            }
            ByteArrayOutputStream existing = fragments.get(type);
            int previous = existing == null ? 0 : existing.size();
            if (payload.length > maxMessageBytes - previous) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
            long bufferedFragments = 0;
            for (ByteArrayOutputStream value : fragments.values()) bufferedFragments += value.size();
            if (bytes + bufferedFragments + payload.length > byteBudget) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
            ByteArrayOutputStream data = fragments.remove(type);
            if (data == null) data = new ByteArrayOutputStream();
            data.write(payload, 0, payload.length);
            if (more) { fragments.put(type, data); return; }
            Message message;
            if (type == 8) {
                String text = new String(data.toByteArray(), StandardCharsets.UTF_8);
                if (text.indexOf('\uFFFD') >= 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                message = new Message(text, null, 0, false);
            } else message = new Message(null, data.toByteArray(), 0, false);
            if (messages.size() >= maxMessages) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
            messages.add(message);
            bytes += size(message);
            notifyAll();
        }

        public synchronized void end(int code) {
            if (failure != null || closeCode != null) return;
            closeCode = code;
            messages.clear();
            fragments.clear();
            bytes = 0;
            notifyAll();
        }

        public synchronized void fail(Throwable error) {
            if (failure != null || closeCode != null) return;
            failure = error instanceof RelayTunnelFailure
                ? (RelayTunnelFailure) error
                : new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
            messages.clear();
            fragments.clear();
            bytes = 0;
            notifyAll();
        }

        private static int size(Message message) {
            if (message.text != null) return RuntimeHostText.utf8Length(message.text);
            if (message.binary != null) return message.binary.length;
            return 0;
        }
    }

    /** An opened multiplexed WebSocket substream. */
    public static final class WebSocket {
        public interface Receive { Inbox.Message receive() throws RelayTunnelFailure; }
        public interface Send { void send(byte[] value) throws RelayTunnelFailure; }

        private final Receive receiver;
        private final Send textSender;
        private final Send binarySender;
        private final Runnable closer;

        WebSocket(Receive receiver, Send textSender, Send binarySender, Runnable closer) {
            this.receiver = receiver;
            this.textSender = textSender;
            this.binarySender = binarySender;
            this.closer = closer;
        }

        public Inbox.Message receive() throws RelayTunnelFailure { return receiver.receive(); }

        public void send(String text) throws RelayTunnelFailure { textSender.send(text.getBytes(StandardCharsets.UTF_8)); }

        public void sendBinary(byte[] data) throws RelayTunnelFailure { binarySender.send(data); }

        public void close() { closer.run(); }
    }

    private static final int MAX_PLAINTEXT = 65536;
    private static final int MAX_PAYLOAD = RelayTunnelFrame.MAX_PAYLOAD;
    private static final int MAX_BODY = 32 * 1024 * 1024;
    private static final long TOTAL_BODY_BUDGET = 64L * 1024 * 1024;
    private static final long QUEUE_BUDGET = 2L * 1024 * 1024;
    private static final int MAX_STREAMS = 32;
    private static final int MAX_SOCKETS = 4;
    private static final long VERIFY_TIMEOUT_MS = 600;

    /** Android installs elapsedRealtime so that deep sleep counts towards a suspension. */
    static volatile LongSupplier uptime = () -> System.nanoTime() / 1_000_000L;

    private final String endpoint;
    private final Map<String, String> hostKey;
    private final Object lock = new Object();
    private final Object sendLock = new Object();

    private RuntimeBridgeWebSocket socket;
    private RelayTunnelCrypto crypto;
    private Thread keepalive;
    private long generation;
    private java.net.Socket dialingSocket;
    private boolean ready;
    private boolean closed;
    private boolean connecting;
    private RelayTunnelFailure terminalError;
    private long nextStream = 1;

    private final Map<UUID, Pending> pending = new LinkedHashMap<>();
    private final Map<Integer, UUID> streams = new LinkedHashMap<>();
    private final Map<Integer, Inbox> sockets = new LinkedHashMap<>();
    private long inputBytes;
    private long responseBytes;
    private long lastReceived;
    private long lastSent;
    private Long probeStarted;
    private long suspendedAt = -1;
    private long suspensions;
    private boolean verifying;
    private long maxSuspendedMs;
    /** The Host answers pings in wire order, so the Nth pong proves the wire carried the Nth ping. */
    private long pingsSent;
    private long pongsSeen;
    private long verifyPing;

    private static final class Pending {
        final UUID token;
        final byte[] requestBody;
        final boolean acceptsGzip;
        Integer streamID;
        long generation;
        int headStatus = -1;
        Map<String, String> headHeaders;
        final ByteArrayOutputStream responseBody = new ByteArrayOutputStream();
        boolean gzip;
        boolean done;
        private volatile boolean cancellationRequested;
        volatile boolean retired;
        RelayTunnelFailure failure;
        Response response;
        OnData onData;
        OnResponse onResponse;

        Pending(UUID token, byte[] requestBody, boolean acceptsGzip) {
            this.token = token;
            this.requestBody = requestBody;
            this.acceptsGzip = acceptsGzip;
        }

        synchronized void requestCancellation() {
            if (done) return;
            cancellationRequested = true;
            notifyAll();
        }

        void checkCancellation() throws RelayTunnelFailure {
            if (cancellationRequested || Thread.currentThread().isInterrupted()) {
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
            }
        }
    }

    public RelayTunnel(String relayUrl, String serverId, Map<String, String> hostEncPubJwk) throws RelayTunnelFailure {
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(relayUrl);
        if (parts == null || parts.scheme == null || parts.host == null || !parts.authority
                || parts.hasCredentials() || parts.query != null || parts.fragment != null) {
            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_CONFIGURATION);
        }
        String scheme = parts.scheme.toLowerCase(Locale.ROOT);
        if (!"ws".equals(scheme) && !"wss".equals(scheme)) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_CONFIGURATION);
        if (!ConnectionEditorRelay.validServerId(serverId)) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_CONFIGURATION);
        hostKey = new LinkedHashMap<>(hostEncPubJwk);
        // Only public routing metadata is placed in the carrier URL; no client credential.
        StringBuilder url = new StringBuilder();
        url.append(scheme).append("://").append(parts.host);
        if (parts.port != null) url.append(':').append(parts.port);
        url.append(parts.path);
        url.append("?v=1&role=client&serverId=").append(percentEncode(serverId));
        endpoint = url.toString();
    }

    public String scope() { return endpoint; }

    public Response request(String path, String method, Map<String, String> headers, byte[] body, long timeoutSeconds)
            throws RelayTunnelFailure {
        return perform(path, method, headers, body, timeoutSeconds, null, null, null);
    }

    /** Callbacks run on the carrier reader thread in wire order, giving natural backpressure. */
    public Response stream(String path, String method, Map<String, String> headers, byte[] body, long timeoutSeconds,
                           OnResponse onResponse, OnData onData) throws RelayTunnelFailure {
        return stream(path, method, headers, body, timeoutSeconds, onResponse, onData, null);
    }

    /** The cancellation hook wakes the request thread, which sends StreamAbort in wire order. */
    Response stream(String path, String method, Map<String, String> headers, byte[] body, long timeoutSeconds,
                    OnResponse onResponse, OnData onData, Consumer<Runnable> register) throws RelayTunnelFailure {
        Map<String, String> streamHeaders = new LinkedHashMap<>(headers == null ? new LinkedHashMap<>() : headers);
        boolean hasAccept = false;
        for (String key : streamHeaders.keySet()) if ("accept".equalsIgnoreCase(key)) hasAccept = true;
        if (!hasAccept) streamHeaders.put("Accept", "text/event-stream");
        return perform(path, method, streamHeaders, body, timeoutSeconds, onResponse, onData, register);
    }

    public static boolean allowsWebSocketPath(String path) {
        return "/api/remote-desktop/ws".equals(path) || "/api/dictation/ws".equals(path)
                || "/api/terminal/ws".equals(path) || "/api/gui-network/ws".equals(path);
    }

    public WebSocket openWebSocket(String path, String urlToken, long timeoutSeconds) throws RelayTunnelFailure {
        return openSocket(path, urlToken, timeoutSeconds, false, null, 0, null);
    }

    WebSocket openRemotePreviewNetwork(String path, String urlToken, String instance, String generation)
            throws RelayTunnelFailure {
        if (!path.matches("/api/hosts/[A-Za-z0-9_.:-]{1,512}/api/gui-network/ws")
                || !instance.matches("[ -~]{1,512}") || !generation.matches("[!-~]{1,512}")) {
            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
        }
        return openSocket(path, urlToken, 20, false, null, 0,
                Map.of("x-yuri-target-instance", instance, "x-yuri-target-scope-generation", generation));
    }

    public WebSocket openSessionWebSocket(String lastEventID, String urlToken, long validUntilUptime, long timeoutSeconds)
            throws RelayTunnelFailure {
        return openSessionWebSocket(lastEventID, urlToken, validUntilUptime, timeoutSeconds, false);
    }

    public WebSocket openSessionWebSocket(String lastEventID, String urlToken, long validUntilUptime, long timeoutSeconds,
                                          boolean omitReasoning) throws RelayTunnelFailure {
        if (!SessionMessageStream.validCursor(lastEventID) || validUntilUptime <= 0
                || System.nanoTime() / 1_000_000L >= validUntilUptime) {
            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
        }
        return openSocket("/api/global/event/ws", urlToken, timeoutSeconds, true, lastEventID, omitReasoning, validUntilUptime, null);
    }

    private WebSocket openSocket(String path, final String urlToken, long timeoutSeconds, boolean sessionStream,
                                 String lastEventID, long tokenDeadline, Map<String, String> remoteScope) throws RelayTunnelFailure {
        return openSocket(path, urlToken, timeoutSeconds, sessionStream, lastEventID, false, tokenDeadline, remoteScope);
    }

    private WebSocket openSocket(String path, final String urlToken, long timeoutSeconds, boolean sessionStream,
                                 String lastEventID, boolean omitReasoning, long tokenDeadline, Map<String, String> remoteScope)
            throws RelayTunnelFailure {
        synchronized (lock) {
            if (closed) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
            if (terminalError != null) throw terminalError;
        }
        boolean pathAllowed = sessionStream ? "/api/global/event/ws".equals(path) : remoteScope != null || allowsWebSocketPath(path);
        if (!pathAllowed || urlToken == null || urlToken.isEmpty() || RuntimeHostText.utf8Length(urlToken) > 8192
                || !RuntimeHostText.printableAscii(urlToken) || timeoutSeconds <= 0 || timeoutSeconds > 600) {
            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
        }
        final boolean guiNetwork = remoteScope != null || "/api/gui-network/ws".equals(path);
        final Inbox inbox;
        if (sessionStream) inbox = Inbox.sessionStream();
        else if (guiNetwork) inbox = Inbox.remotePreview();
        else if ("/api/remote-desktop/ws".equals(path)) inbox = Inbox.remoteDesktop();
        else inbox = new Inbox("/api/terminal/ws".equals(path) ? 1024 * 1024 : 512 * 1024);
        final long epoch = suspensionCount();
        int stream;
        while (true) {
            ensureConnection(timeoutSeconds * 1000, epoch);
            synchronized (lock) {
                if (epoch != suspensions) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                if (held()) continue;
                if (sockets.size() >= MAX_SOCKETS || pending.size() + sockets.size() >= MAX_STREAMS || nextStream > 0xffffffffL) {
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
                }
                stream = (int) nextStream;
                nextStream += 2;
                sockets.put(stream, inbox);
                break;
            }
        }
        final int id = stream;
        StringBuilder query = new StringBuilder();
        query.append("yuri_url_token=").append(percentEncode(urlToken));
        if (lastEventID != null && !lastEventID.isEmpty()) query.append("&lastEventId=").append(percentEncode(lastEventID));
        if (sessionStream && omitReasoning) query.append("&includeReasoning=false");
        long deadline = System.currentTimeMillis() + timeoutSeconds * 1000;
        try {
            if (tokenDeadline > 0 && System.nanoTime() / 1_000_000L >= tokenDeadline) {
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.AUTHENTICATION);
            }
            Map<String, Object> head = new LinkedHashMap<>();
            head.put("path", path);
            head.put("query", query.toString());
            if (remoteScope != null) head.put("headers", remoteScope);
            byte[] payload = RuntimeBridgeJson.stringify(head).getBytes(StandardCharsets.UTF_8);
            send(6, id, payload, -1, () -> sockets.get(id) == inbox);
            long remaining = Math.max(1, deadline - System.currentTimeMillis());
            inbox.waitUntilOpen(remaining);
        } catch (RelayTunnelFailure failure) {
            closeSocket(id, failure);
            throw failure;
        } catch (RuntimeBridgeFailure failure) {
            RelayTunnelFailure reported = new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
            closeSocket(id, reported);
            throw reported;
        }
        final boolean terminalPath = "/api/terminal/ws".equals(path);
        final boolean dictationPath = "/api/dictation/ws".equals(path);
        return new WebSocket(
            () -> inbox.receive(Long.MAX_VALUE / 2),
            value -> {
                if (value.length > (terminalPath ? 1024 * 1024 : 96 * 1024)) {
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
                }
                sendSocket(id, inbox, value, 8);
            },
            value -> {
                if (!terminalPath && !dictationPath && !guiNetwork) {
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
                }
                int maxBinary = terminalPath ? 1024 * 1024 : (dictationPath ? 64 * 1024 : 16 * 1024 + 4);
                if (value.length > maxBinary) {
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
                }
                sendSocket(id, inbox, value, 9);
            },
            () -> closeSocket(id, new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED)));
    }

    private void sendSocket(int id, Inbox inbox, byte[] bytes, int type) throws RelayTunnelFailure {
        synchronized (lock) {
            if (sockets.get(id) != inbox) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
        }
        int offset = 0;
        do {
            int end = Math.min(offset + MAX_PAYLOAD, bytes.length);
            byte[] chunk = new byte[end - offset];
            System.arraycopy(bytes, offset, chunk, 0, chunk.length);
            send(end < bytes.length ? (type | 0x80) : type, id, chunk, -1, () -> sockets.get(id) == inbox);
            offset = end;
        } while (offset < bytes.length);
    }

    private void closeSocket(int id, RelayTunnelFailure error) {
        Inbox inbox;
        synchronized (lock) {
            inbox = sockets.remove(id);
            if (inbox == null) return;
            // Bytes already handed to the carrier cannot be unsent; settle the caller now.
        }
        inbox.fail(error);
        if (!isReady()) return;
        try {
            send(10, id, "{\"code\":1000,\"reason\":\"\"}".getBytes(StandardCharsets.UTF_8));
        } catch (RelayTunnelFailure failure) {
            failConnection(failure);
        }
    }

    private Response perform(String path, String method, Map<String, String> headers, byte[] body, long timeoutSeconds,
                             OnResponse onResponse, OnData onData, Consumer<Runnable> register) throws RelayTunnelFailure {
        synchronized (lock) {
            if (closed) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
            if (terminalError != null) throw terminalError;
        }
        if (timeoutSeconds < 0 || timeoutSeconds > 7L * 24 * 3600) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(path);
        if (parts == null || parts.scheme != null || parts.authority || parts.host != null
                || parts.fragment != null || !path.startsWith("/") || path.startsWith("//") || path.indexOf('\\') >= 0) {
            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
        }
        if (method == null || method.isEmpty() || method.length() > 32) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
        for (int i = 0; i < method.length(); i++) {
            char c = method.charAt(i);
            if (c < 'A' || c > 'Z') throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
        }
        if (headers != null) {
            if (headers.size() > 128) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
            for (Map.Entry<String, String> header : headers.entrySet()) {
                if (header.getKey() == null || header.getKey().isEmpty() || header.getValue() == null
                        || header.getKey().indexOf('\r') >= 0 || header.getKey().indexOf('\n') >= 0
                        || header.getValue().indexOf('\r') >= 0 || header.getValue().indexOf('\n') >= 0) {
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
                }
            }
        }
        int bodyLength = body == null ? 0 : body.length;
        synchronized (lock) {
            if (pending.size() + sockets.size() >= MAX_STREAMS
                    || bodyLength > MAX_BODY || inputBytes + bodyLength > TOTAL_BODY_BUDGET) {
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
            }
        }
        Map<String, Object> head = new LinkedHashMap<>();
        head.put("method", method);
        head.put("path", parts.path);
        head.put("query", parts.query == null ? "" : parts.query);
        head.put("headers", headers == null ? new LinkedHashMap<String, Object>() : new LinkedHashMap<String, Object>(headers));
        boolean acceptsGzip = "GET".equals(method) && onData == null;
        if (acceptsGzip) head.put("acceptEncoding", "gzip");
        byte[] headBytes;
        try {
            headBytes = RuntimeBridgeJson.stringify(head).getBytes(StandardCharsets.UTF_8);
        } catch (RuntimeBridgeFailure failure) {
            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
        }
        if (headBytes.length > MAX_PAYLOAD) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);

        Pending item = new Pending(UUID.randomUUID(), body, acceptsGzip);
        item.onResponse = onResponse;
        item.onData = onData;
        if (register != null) register.accept(item::requestCancellation);
        item.checkCancellation();
        final long epoch = suspensionCount();
        final boolean hasDeadline = timeoutSeconds > 0;

        int stream;
        while (true) {
            ensureConnection(hasDeadline ? timeoutSeconds * 1000 : 15_000, epoch);
            synchronized (lock) {
                item.checkCancellation();
                if (epoch != suspensions) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                if (held()) continue;
                if (!ready || closed) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                if (nextStream > 0xffffffffL || pending.size() + sockets.size() >= MAX_STREAMS
                        || inputBytes + bodyLength > TOTAL_BODY_BUDGET) {
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
                }
                stream = (int) nextStream;
                nextStream += 2;
                item.streamID = stream;
                item.generation = generation;
                streams.put(stream, item.token);
                pending.put(item.token, item);
                inputBytes += bodyLength;
                break;
            }
        }
        final int id = stream;
        final BooleanSupplier live = () -> !item.retired;
        long deadline = hasDeadline ? System.currentTimeMillis() + timeoutSeconds * 1000 : 0;
        try {
            send(1, id, headBytes, item.generation, live);
            if (bodyLength > 0) {
                int offset = 0;
                while (offset < bodyLength) {
                    item.checkCancellation();
                    int end = Math.min(offset + MAX_PAYLOAD, bodyLength);
                    byte[] chunk = new byte[end - offset];
                    System.arraycopy(body, offset, chunk, 0, chunk.length);
                    send(2, id, chunk, item.generation, live);
                    offset = end;
                }
            }
            send(4, id, new byte[0], item.generation, live);
            synchronized (item) {
                while (!item.done) {
                    item.checkCancellation();
                    long remaining = hasDeadline ? deadline - System.currentTimeMillis() : 0;
                    if (hasDeadline && remaining <= 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT);
                    try { item.wait(remaining); } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                    }
                }
            }
            if (item.failure != null) throw item.failure;
            return item.response;
        } catch (RelayTunnelFailure failure) {
            cancelRequest(item.token, failure);
            throw failure;
        }
    }

    private boolean isReady() {
        synchronized (lock) { return ready; }
    }

    /** Proactively starts the singleflight Relay handshake in the background. */
    void warmup() {
        final long epoch = suspensionCount();
        resumeSuspended(epoch);
        synchronized (lock) {
            if (closed || ready || connecting || terminalError != null) return;
        }
        Thread thread = new Thread(() -> {
            try {
                ensureConnection(15_000, epoch);
            } catch (RelayTunnelFailure ignored) {
                // Warmup is best-effort; foreground calls surface connection errors explicitly.
            }
        }, "yuri-nsh-relay-warmup");
        thread.setDaemon(true);
        thread.start();
    }

    /** A live carrier that is suspended or not yet verified takes no new work. */
    private boolean held() {
        return ready && (suspendedAt >= 0 || verifying);
    }

    private long suspensionCount() {
        synchronized (lock) { return suspensions; }
    }

    /**
     * Keeps the carrier for a short background. In-flight requests and sockets are retired
     * as on close and the Host is told off the calling thread. The next use, or
     * {@link #resume()}, reuses it only within {@code limitMs}.
     */
    void suspend(long limitMs) {
        List<Pending> retired;
        List<Inbox> retiredSockets;
        List<Integer> socketIDs;
        long current;
        boolean unverified;
        synchronized (lock) {
            if (closed) return;
            suspensions += 1;
            maxSuspendedMs = limitMs;
            unverified = verifying;
            verifying = false;
            if (suspendedAt < 0) suspendedAt = uptime.getAsLong();
            probeStarted = null;
            current = generation;
            retired = new ArrayList<>(pending.values());
            for (Pending item : retired) item.retired = true;
            socketIDs = new ArrayList<>(sockets.keySet());
            retiredSockets = new ArrayList<>(sockets.values());
            sockets.clear();
            lock.notifyAll();
        }
        // Backgrounded again before the carrier proved itself: do not keep it.
        if (unverified) failConnection(new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED), current);
        for (Pending item : retired) finish(item.token, null, new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED));
        for (Inbox inbox : retiredSockets) inbox.fail(new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED));
        if (unverified || (retired.isEmpty() && socketIDs.isEmpty())) return;
        startThread("yuri-nsh-relay-suspend", () -> {
            try {
                for (Pending item : retired) {
                    send(5, item.streamID, "{\"reason\":\"cancelled\"}".getBytes(StandardCharsets.UTF_8), current, null);
                }
                for (int id : socketIDs) {
                    send(10, id, "{\"code\":1000,\"reason\":\"\"}".getBytes(StandardCharsets.UTF_8), current, null);
                }
            } catch (RelayTunnelFailure ignored) {
                // A dead carrier has already dropped these streams.
            }
        });
    }

    /** Starts the check early on foreground; any later use would start it too. */
    void resume() {
        resumeSuspended(suspensionCount());
    }

    /**
     * Reuses a suspended carrier only after the Host answers one ping on it. Work admitted
     * before the latest suspension must not end that suspension.
     */
    private void resumeSuspended(long epoch) {
        long current;
        boolean expired;
        synchronized (lock) {
            if (suspendedAt < 0 || epoch != suspensions) return;
            expired = uptime.getAsLong() - suspendedAt > maxSuspendedMs;
            suspendedAt = -1;
            lock.notifyAll();
            if (!ready) return;
            verifying = true;
            verifyPing = Long.MAX_VALUE;
            current = generation;
        }
        if (expired) {
            failConnection(new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED), current);
            return;
        }
        startThread("yuri-nsh-relay-verify-deadline", () -> awaitVerification(current));
        startThread("yuri-nsh-relay-verify-ping", () -> {
            try {
                send(11, 0, new byte[0], current, () -> {
                    verifyPing = pingsSent + 1;
                    return true;
                });
            } catch (RelayTunnelFailure failure) {
                failConnection(failure, current);
            }
        });
    }

    private void awaitVerification(long atGeneration) {
        long deadline = System.nanoTime() + VERIFY_TIMEOUT_MS * 1_000_000L;
        synchronized (lock) {
            while (verifying && generation == atGeneration) {
                long remaining = (deadline - System.nanoTime()) / 1_000_000L;
                if (remaining <= 0) break;
                try { lock.wait(remaining); } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            if (!verifying || generation != atGeneration) return;
        }
        failConnection(new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT), atGeneration);
    }

    private static void startThread(String name, Runnable work) {
        Thread thread = new Thread(work, name);
        thread.setDaemon(true);
        thread.start();
    }

    private void ensureConnection(long timeoutMs, long epoch) throws RelayTunnelFailure {
        resumeSuspended(epoch);
        boolean owner = false;
        long gateDeadline = System.currentTimeMillis() + timeoutMs;
        synchronized (lock) {
            while (held() && !closed && terminalError == null) {
                if (epoch != suspensions) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                long remaining = gateDeadline - System.currentTimeMillis();
                if (remaining <= 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT);
                try { lock.wait(Math.min(remaining, 200)); } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                }
            }
            if (closed) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
            if (terminalError != null) throw terminalError;
            if (ready) return;
            if (!connecting) { connecting = true; owner = true; }
        }
        if (owner) {
            try {
                establish(timeoutMs);
            } catch (RelayTunnelFailure failure) {
                synchronized (lock) { connecting = false; lock.notifyAll(); }
                throw failure;
            }
            synchronized (lock) {
                connecting = false;
                lock.notifyAll();
                if (!ready) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
            }
            return;
        }
        long deadline = System.currentTimeMillis() + timeoutMs;
        synchronized (lock) {
            while (!ready && connecting && terminalError == null && !closed) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT);
                try { lock.wait(Math.min(remaining, 200)); } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                }
            }
            if (terminalError != null) throw terminalError;
            if (!ready) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
        }
    }

    private void establish(long timeoutMs) throws RelayTunnelFailure {
        RelayTunnelCrypto channel;
        try {
            channel = new RelayTunnelCrypto(RelayTunnelCrypto.importKey(hostKey));
        } catch (RelayTunnelFailure failure) {
            throw failure;
        }
        final Object readyLock = new Object();
        final boolean[] opened = new boolean[1];
        final RelayTunnelFailure[] openedFailure = new RelayTunnelFailure[1];
        final long current;
        synchronized (lock) {
            generation += 1;
            current = generation;
            // Register the new generation before dialing so a close during the handshake
            // fails this connection only and never a newer one.
        }
        RuntimeBridgeWebSocket.Listener listener = new RuntimeBridgeWebSocket.Listener() {
            @Override public void onOpen() { /* ready arrives as a text frame */ }

            @Override public void onText(String text) {
                if (!isReadyText(text)) return;
                synchronized (readyLock) {
                    opened[0] = true;
                    readyLock.notifyAll();
                }
            }

            @Override public void onBinary(byte[] data) {
                long atGeneration;
                synchronized (lock) {
                    if (!ready || generation != current) return;
                    atGeneration = generation;
                }
                handleEncrypted(data, atGeneration);
            }

            @Override public void onClosed(int code, String reason, Throwable failure) {
                synchronized (readyLock) {
                    if (!opened[0]) {
                        openedFailure[0] = code == 4010
                            ? new RelayTunnelFailure(RelayTunnelFailure.Kind.AUTHENTICATION)
                            : new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                        readyLock.notifyAll();
                    }
                }
                if (opened[0]) {
                    failConnection(code == 4010
                        ? new RelayTunnelFailure(RelayTunnelFailure.Kind.AUTHENTICATION)
                        : new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED), current);
                }
            }
        };
        RuntimeBridgeWebSocket wire;
        try {
            int dialTimeout = (int) Math.min(20000L, Math.max(1000L, timeoutMs <= 0 ? 20000L : timeoutMs));
            wire = RuntimeBridgeWebSocket.connect(endpoint, null, dialTimeout, MAX_PLAINTEXT + 29, listener, false, raw -> {
                synchronized (lock) {
                    if (generation == current && !closed) { dialingSocket = raw; return; }
                }
                closeDial(raw);
            });
        } catch (RuntimeBridgeWebSocket.HandshakeException failure) {
            throw new RelayTunnelFailure(failure.status == 401 || failure.status == 403
                ? RelayTunnelFailure.Kind.AUTHENTICATION
                : RelayTunnelFailure.Kind.DISCONNECTED);
        } catch (Exception failure) {
            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
        } finally {
            synchronized (lock) { if (generation == current) dialingSocket = null; }
        }
        synchronized (lock) {
            if (generation != current || closed) {
                wire.abort();
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
            }
            socket = wire;
            crypto = channel;
        }
        try {
            try {
                wire.sendText(channel.hello);
            } catch (Exception failure) {
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
            }
            long deadline = System.currentTimeMillis() + Math.min(timeoutMs <= 0 ? 30000 : timeoutMs, 30000);
            long nextHello = System.currentTimeMillis() + 1000;
            boolean received;
            synchronized (readyLock) {
                while (!opened[0] && openedFailure[0] == null) {
                    long remaining = deadline - System.currentTimeMillis();
                    if (remaining <= 0) {
                        openedFailure[0] = new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT);
                        break;
                    }
                    try { readyLock.wait(Math.min(remaining, 250)); } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        openedFailure[0] = new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                        break;
                    }
                    if (!opened[0] && openedFailure[0] == null && System.currentTimeMillis() >= nextHello) {
                        nextHello = System.currentTimeMillis() + 1000;
                        try { wire.sendText(channel.hello); } catch (Exception ignored) { /* close reported */ }
                    }
                }
                received = opened[0];
            }
            if (!received) throw openedFailure[0] != null ? openedFailure[0]
                : new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT);
            synchronized (lock) {
                if (generation != current) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                ready = true;
                terminalError = null;
                pingsSent = 0;
                pongsSeen = 0;
                lastReceived = System.currentTimeMillis();
                lastSent = lastReceived;
                keepalive = new Thread(() -> keepaliveLoop(current), "yuri-nsh-relay-keepalive");
                keepalive.setDaemon(true);
            }
            keepalive.start();
        } catch (RelayTunnelFailure failure) {
            wire.abort();
            synchronized (lock) {
                if (generation == current) {
                    socket = null;
                    crypto = null;
                    ready = false;
                }
            }
            throw failure;
        }
    }

    private static boolean isReadyText(String text) {
        if (text == null || RuntimeHostText.utf8Length(text) > MAX_PLAINTEXT) return false;
        try {
            Map<String, Object> value = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(text));
            if (value == null) return false;
            Double version = RuntimeBridgeJson.number(value.get("v"));
            return version != null && version == 1 && "ready".equals(value.get("t"));
        } catch (RuntimeBridgeFailure failure) {
            return false;
        }
    }

    private void handleEncrypted(byte[] data, long atGeneration) {
        RelayTunnelCrypto channel;
        synchronized (lock) {
            if (generation != atGeneration) return;
            channel = crypto;
        }
        if (channel == null) return;
        byte[] frame;
        try {
            frame = channel.decrypt(data);
        } catch (RelayTunnelFailure failure) {
            failConnection(failure, atGeneration);
            return;
        }
        handleFrame(frame, atGeneration);
    }

    private void handleFrame(byte[] frame, long atGeneration) {
        RelayTunnelFrame.Frame decoded;
        try {
            decoded = RelayTunnelFrame.decode(frame);
        } catch (RelayTunnelFailure failure) {
            failConnection(failure, atGeneration);
            return;
        }
        int type = decoded.type;
        boolean more = decoded.more;
        int id = decoded.streamId;
        byte[] payload = decoded.payload;
        synchronized (lock) {
            lastReceived = System.currentTimeMillis();
            probeStarted = null;
            if (type == 12 && generation == atGeneration) {
                pongsSeen += 1;
                if (verifying && pongsSeen >= verifyPing) {
                    verifying = false;
                    lock.notifyAll();
                }
            }
        }
        if (type == 11) {
            try { send(12, id, new byte[0]); } catch (RelayTunnelFailure failure) { failConnection(failure, atGeneration); }
            return;
        }
        if (type == 12) return;
        Inbox inbox;
        synchronized (lock) { inbox = sockets.get(id); }
        if (inbox != null) {
            try {
                if (type == 7) {
                    Map<String, Object> head = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(payload, StandardCharsets.UTF_8)));
                    if (head == null) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                    Object protocol = head.get("protocol");
                    if (protocol != null && !"".equals(protocol)) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                    inbox.didOpen();
                } else if (type == 8 || type == 9) {
                    inbox.consume(type, payload, more);
                } else if (type == 10) {
                    Map<String, Object> close = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(payload, StandardCharsets.UTF_8)));
                    Integer code = close == null ? null : RuntimeBridgeJson.integer(close.get("code"));
                    Object reason = close == null ? null : close.get("reason");
                    if (code == null || code < 1000 || code > 4999 || !(reason instanceof String)
                            || RuntimeHostText.utf8Length((String) reason) > 123) {
                        throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                    }
                    synchronized (lock) { sockets.remove(id); }
                    inbox.end(code);
                } else if (type == 5) {
                    Map<String, Object> abort = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(payload, StandardCharsets.UTF_8)));
                    Object reason = abort == null ? null : abort.get("reason");
                    if (!(reason instanceof String)) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                    throw webSocketRejection((String) reason);
                } else {
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                }
            } catch (RelayTunnelFailure failure) {
                closeSocket(id, failure);
            } catch (RuntimeBridgeFailure failure) {
                closeSocket(id, new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME));
            }
            return;
        }
        Pending item;
        synchronized (lock) {
            UUID token = streams.get(id);
            item = token == null ? null : pending.get(token);
        }
        if (item == null) return;
        try {
            if (type == 3) {
                Map<String, Object> head = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(payload, StandardCharsets.UTF_8)));
                if (head == null || item.headStatus >= 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                Integer status = RuntimeBridgeJson.integer(head.get("status"));
                Map<String, Object> rawHeaders = RuntimeBridgeJson.object(head.get("headers"));
                if (status == null || status < 200 || status > 599 || rawHeaders == null) {
                    throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                }
                Map<String, String> headerValues = new LinkedHashMap<>();
                for (Map.Entry<String, Object> entry : rawHeaders.entrySet()) {
                    if (!(entry.getValue() instanceof String)) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                    headerValues.put(entry.getKey(), (String) entry.getValue());
                }
                if (head.containsKey("encoding")) {
                    String mime = "";
                    for (var entry : headerValues.entrySet()) {
                        if (entry.getKey().equalsIgnoreCase("content-type")) {
                            mime = entry.getValue().split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
                            break;
                        }
                    }
                    boolean json = mime.equals("application/json") || (mime.startsWith("application/") && mime.endsWith("+json"));
                    if (!item.acceptsGzip || !"gzip".equals(head.get("encoding")) || !json || status == 204 || status == 205 || status == 304) {
                        throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                    }
                    item.gzip = true;
                }
                item.headStatus = status;
                item.headHeaders = headerValues;
                if (item.onResponse != null) item.onResponse.onResponse(status, headerValues);
            } else if (type == 2) {
                if (item.headStatus < 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                if (item.onData != null) {
                    item.onData.onData(payload);
                } else {
                    synchronized (lock) {
                        if (pending.get(item.token) != item) return;
                        if (item.responseBody.size() + payload.length > MAX_BODY
                                || responseBytes + payload.length > TOTAL_BODY_BUDGET) {
                            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
                        }
                        item.responseBody.write(payload, 0, payload.length);
                        responseBytes += payload.length;
                    }
                }
            } else if (type == 4) {
                if (item.headStatus < 0 || payload.length != 0) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                byte[] body = item.responseBody.toByteArray();
                if (item.gzip) {
                    int limit;
                    synchronized (lock) { limit = (int) Math.min(MAX_BODY, TOTAL_BODY_BUDGET - responseBytes); }
                    body = gunzip(body, limit);
                }
                finish(item.token, new Response(item.headStatus, item.headHeaders, body), null);
            } else if (type == 5) {
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.HOST_ABORTED);
            } else {
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
            }
        } catch (RelayTunnelFailure failure) {
            if (!stillCurrent(atGeneration)) return;
            cancelRequest(item.token, failure);
        } catch (RuntimeBridgeFailure failure) {
            if (!stillCurrent(atGeneration)) return;
            cancelRequest(item.token, new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME));
        } catch (Exception failure) {
            if (!stillCurrent(atGeneration)) return;
            cancelRequest(item.token, new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME));
        }
    }

    private static byte[] gunzip(byte[] compressed, int limit) throws RelayTunnelFailure {
        byte[] chunk = new byte[32 * 1024];
        try (var input = new GZIPInputStream(new ByteArrayInputStream(compressed), chunk.length)) {
            var output = new ByteArrayOutputStream();
            for (int count; (count = input.read(chunk)) != -1;) {
                if (count > limit - output.size()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
                output.write(chunk, 0, count);
            }
            return output.toByteArray();
        } catch (IOException error) {
            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
        }
    }

    private boolean stillCurrent(long atGeneration) {
        synchronized (lock) { return generation == atGeneration; }
    }

    private static RelayTunnelFailure webSocketRejection(String reason) {
        if ("Relay pairing authorization required".equals(reason)) {
            return new RelayTunnelFailure(RelayTunnelFailure.Kind.AUTHENTICATION);
        }
        for (int status : new int[] {401, 403, 409, 501}) {
            if (("Unexpected server response: " + status).equals(reason)) {
                return new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_REJECTED, status);
            }
        }
        return new RelayTunnelFailure(RelayTunnelFailure.Kind.HOST_ABORTED);
    }

    private void keepaliveLoop(long atGeneration) {
        while (true) {
            try { Thread.sleep(15000); } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                return;
            }
            synchronized (lock) {
                if (atGeneration != generation || !ready) return;
                if (suspendedAt >= 0 || verifying) continue;
                long now = System.currentTimeMillis();
                if (probeStarted != null) {
                    if (now - probeStarted >= 15000) {
                        failConnection(new RelayTunnelFailure(RelayTunnelFailure.Kind.TIMEOUT), atGeneration);
                        return;
                    }
                    continue;
                }
                if (now - lastReceived < 30000 && now - lastSent < 30000) continue;
                probeStarted = now;
            }
            try {
                send(11, 0, new byte[0]);
            } catch (RelayTunnelFailure failure) {
                failConnection(failure, atGeneration);
                return;
            }
        }
    }

    private void send(int type, int streamID, byte[] payload) throws RelayTunnelFailure {
        send(type, streamID, payload, -1, null);
    }

    /** {@code wanted} runs under {@code lock} in wire order, so a retired stream never launches late. */
    private void send(int type, int streamID, byte[] payload, long expectedGeneration, BooleanSupplier wanted)
            throws RelayTunnelFailure {
        if (payload.length > MAX_PAYLOAD) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
        if (payload.length + 5 > QUEUE_BUDGET) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT);
        RuntimeBridgeWebSocket wire;
        RelayTunnelCrypto channel;
        long atGeneration;
        synchronized (lock) {
            if (expectedGeneration >= 0 && expectedGeneration != generation) {
                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
            }
            if (!ready || socket == null || crypto == null) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
            wire = socket;
            channel = crypto;
            atGeneration = generation;
        }
        byte[] frame = RelayTunnelFrame.encode(type, streamID, payload);
        while (true) {
            // An unverified carrier takes only the ping, and the pong the reader thread owes the
            // Host: holding that one would stop the reader before it reaches our own pong.
            synchronized (lock) {
                while (type != 11 && type != 12 && verifying && generation == atGeneration) {
                    try { lock.wait(); } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                    }
                }
            }
            synchronized (sendLock) {
                synchronized (lock) {
                    if (atGeneration != generation || (wanted != null && !wanted.getAsBoolean())) {
                        throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                    }
                    if (type != 11 && type != 12 && verifying) continue;
                    if (type == 11) pingsSent += 1;
                }
                byte[] encrypted = channel.encrypt(frame);
                try {
                    wire.sendBinary(encrypted);
                } catch (Exception failure) {
                    RelayTunnelFailure reported = new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                    failConnection(reported, atGeneration);
                    throw reported;
                }
                synchronized (lock) { if (atGeneration == generation) lastSent = System.currentTimeMillis(); }
                return;
            }
        }
    }

    private Pending finish(UUID token, Response response, RelayTunnelFailure failure) {
        Pending item;
        synchronized (lock) {
            item = pending.remove(token);
            if (item == null) return null;
            if (item.streamID != null) streams.remove(item.streamID);
            inputBytes -= item.requestBody == null ? 0 : item.requestBody.length;
            responseBytes -= item.responseBody.size();
        }
        item.response = response;
        item.failure = failure;
        synchronized (item) {
            item.done = true;
            item.notifyAll();
        }
        return item;
    }

    private void cancelRequest(UUID token, RelayTunnelFailure error) {
        Pending item = finish(token, null, error);
        if (item == null || item.streamID == null) return;
        try {
            send(5, item.streamID, "{\"reason\":\"cancelled\"}".getBytes(StandardCharsets.UTF_8), item.generation, null);
        } catch (RelayTunnelFailure failure) { /* Carrier send handles its own generation. */ }
    }

    /** Permanently closes this instance: handshake, pending requests, SSE and sockets. */
    public void close() {
        synchronized (lock) {
            if (closed) return;
            closed = true;
        }
        failConnection(new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED));
    }

    /** Cancels current work but keeps the instance usable for a later call. */
    public void cancel() {
        failConnection(new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED));
    }

    private void failConnection(RelayTunnelFailure error) {
        long current;
        synchronized (lock) { current = generation; }
        failConnection(error, current);
    }

    private void failConnection(RelayTunnelFailure error, long atGeneration) {
        List<Pending> failed;
        List<Inbox> failedSockets;
        RuntimeBridgeWebSocket wire;
        java.net.Socket dial;
        boolean reconnect;
        synchronized (lock) {
            if (atGeneration != generation) return;
            reconnect = verifying && !closed;
            verifying = false;
            suspendedAt = -1;
            generation += 1;
            if (error.kind == RelayTunnelFailure.Kind.AUTHENTICATION) terminalError = error;
            ready = false;
            connecting = false;
            wire = socket;
            dial = dialingSocket;
            dialingSocket = null;
            socket = null;
            crypto = null;
            probeStarted = null;
            pingsSent = 0;
            pongsSeen = 0;
            failed = new ArrayList<>(pending.values());
            failedSockets = new ArrayList<>(sockets.values());
            pending.clear();
            streams.clear();
            sockets.clear();
            inputBytes = 0;
            responseBytes = 0;
            lock.notifyAll();
        }
        closeDial(dial);
        if (wire != null) wire.abort();
        for (Pending item : failed) {
            item.failure = error;
            synchronized (item) { item.done = true; item.notifyAll(); }
        }
        for (Inbox inbox : failedSockets) inbox.fail(error);
        // Verification failed: queued callers move to a fresh carrier with fresh keys.
        if (reconnect) warmup();
    }

    private static void closeDial(java.net.Socket socket) {
        if (socket != null) try { socket.close(); } catch (IOException ignored) { /* closed */ }
    }

    private static String percentEncode(String value) {
        StringBuilder out = new StringBuilder();
        for (byte raw : value.getBytes(StandardCharsets.UTF_8)) {
            int octet = raw & 0xff;
            boolean unreserved = (octet >= 'A' && octet <= 'Z') || (octet >= 'a' && octet <= 'z')
                || (octet >= '0' && octet <= '9') || octet == '-' || octet == '_' || octet == '.' || octet == '~';
            if (unreserved) out.append((char) octet);
            else out.append('%').append(String.format("%02X", octet));
        }
        return out.toString();
    }
}
