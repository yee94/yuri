package com.yee94.yuri.nsh;

import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Remote desktop transport over one captured {@link HostLease}, mirroring RemoteDesktopTransport in
 * ios/RemoteDesktopBridge.swift. The lease keeps the origin/redirect policy and the authorized
 * encrypted Relay multiplexing; this class never builds a URL, mints a token or falls back to a
 * direct connection.
 */
public final class RemoteDesktopTransport {
    public static final int INCOMING_LIMIT = 1024 * 1024;
    private static final java.util.Set<String> KNOWN = java.util.Set.of(
            "authentication_required", "unsupported", "disabled", "permission_denied", "permission_required",
            "helper_unavailable", "invalid_message", "occupied", "rate_limited", "runtime_changed", "local_disconnected",
            "connection_failed", "decode_failed");

    public static final class Response {
        public final int status;
        public final Map<String, Object> body;

        public Response(int status, Map<String, Object> body) {
            this.status = status;
            this.body = body;
        }
    }

    public interface SocketBackend {
        Object receive(long timeoutMillis) throws RemoteDesktopFailure, InterruptedException;

        void send(String text) throws RemoteDesktopFailure;

        void close();
    }

    public interface Backend {
        boolean isCurrent();

        HostLease.Scope scope();

        Response capability() throws RemoteDesktopFailure;

        Socket open() throws RemoteDesktopFailure;
    }

    public static final class Socket {
        final HostLease.Socket raw;
        final RemoteDesktopInbox inbox;
        final SocketBackend custom;

        Socket(HostLease.Socket raw, RemoteDesktopInbox inbox) {
            this.raw = raw;
            this.inbox = inbox;
            this.custom = null;
        }

        public Socket(SocketBackend custom) {
            this.raw = null;
            this.inbox = null;
            this.custom = custom;
        }

        public Object receive(long timeoutMillis) throws RemoteDesktopFailure, InterruptedException {
            if (custom != null) return custom.receive(timeoutMillis);
            return inbox.receive(timeoutMillis);
        }

        public void send(String text) throws RemoteDesktopFailure {
            if (custom != null) {
                custom.send(text);
                return;
            }
            RemoteDesktopTransport.await(raw.sendText(text), 10);
        }

        public void close() {
            if (custom != null) {
                custom.close();
                return;
            }
            inbox.close();
            try {
                raw.close();
            } catch (RuntimeException ignored) {
                // The inbox already fails every pending read.
            }
        }
    }

    private final HostLease lease;
    private final Backend backend;

    RemoteDesktopTransport(HostLease lease) {
        this.lease = lease;
        this.backend = null;
    }

    RemoteDesktopTransport(Backend backend) {
        this.lease = null;
        this.backend = backend;
    }

    public static RemoteDesktopTransport of(HostLease lease) {
        return new RemoteDesktopTransport(lease);
    }

    public static RemoteDesktopTransport ofBackend(Backend backend) {
        return new RemoteDesktopTransport(backend);
    }

    public boolean isCurrent() {
        return backend != null ? backend.isCurrent() : lease.isCurrent();
    }

    public HostLease.Scope scope() {
        return backend != null ? backend.scope() : lease.scope();
    }

    /** Exact GET /api/remote-desktop through the authenticated JSON transport. */
    public Response capability() throws RemoteDesktopFailure {
        if (backend != null) return backend.capability();
        HostLease.JsonResponse response = await(lease.json("/api/remote-desktop", "GET", null), 10);
        return new Response(response.status, TerminalTransport.map(response.body));
    }

    /** Exact /api/remote-desktop/ws; incoming frames stay bounded by the lease and this inbox. */
    public Socket open() throws RemoteDesktopFailure {
        if (backend != null) return backend.open();
        RemoteDesktopInbox inbox = new RemoteDesktopInbox();
        HostLease.Socket socket = await(lease.openWebSocket("/api/remote-desktop/ws", new HostLease.SocketListener() {
            @Override public void onText(String text) {
                if (text != null && text.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > INCOMING_LIMIT) {
                    inbox.fail(RemoteDesktopFailure.of("invalid_message"));
                    return;
                }
                inbox.pushText(text);
            }

            @Override public void onBinary(byte[] data) {
                if (data != null && data.length > INCOMING_LIMIT) {
                    inbox.fail(RemoteDesktopFailure.of("invalid_message"));
                    return;
                }
                inbox.pushBinary(data);
            }

            @Override public void onClosed(Throwable failure) {
                String code = failure != null && "authentication_required".equals(failure.getMessage())
                        ? "authentication_required" : "connection_failed";
                inbox.fail(RemoteDesktopFailure.of(code));
            }
        }), 60);
        return new Socket(socket, inbox);
    }

    static <T> T await(CompletableFuture<T> future, long seconds) throws RemoteDesktopFailure {
        if (future == null) throw RemoteDesktopFailure.of("connection_failed");
        try {
            return future.get(seconds, TimeUnit.SECONDS);
        } catch (TimeoutException error) {
            future.cancel(true);
            throw RemoteDesktopFailure.of("connection_failed");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            future.cancel(true);
            throw RemoteDesktopFailure.of("connection_failed");
        } catch (CancellationException error) {
            throw RemoteDesktopFailure.of("connection_failed");
        } catch (ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof RemoteDesktopFailure) throw (RemoteDesktopFailure) cause;
            if (cause instanceof CancellationException) throw RemoteDesktopFailure.of("connection_failed");
            if (cause instanceof RelayTunnelFailure) throw mapRelayFailure((RelayTunnelFailure) cause);
            String message = cause == null ? null : cause.getMessage();
            // Only codes this bridge already understands; a transport description never leaks.
            if (message == null || !KNOWN.contains(message)) throw RemoteDesktopFailure.of("connection_failed");
            throw RemoteDesktopFailure.of(message);
        }
    }

    private static RemoteDesktopFailure mapRelayFailure(RelayTunnelFailure failure) {
        if (failure.kind == RelayTunnelFailure.Kind.AUTHENTICATION) {
            return RemoteDesktopFailure.of("authentication_required");
        }
        if (failure.kind == RelayTunnelFailure.Kind.WEB_SOCKET_CLOSED && failure.status == 4001) {
            return RemoteDesktopFailure.of("authentication_required");
        }
        if (failure.kind == RelayTunnelFailure.Kind.WEB_SOCKET_REJECTED) {
            if (failure.status == 401) return RemoteDesktopFailure.of("authentication_required");
            if (failure.status == 403) return RemoteDesktopFailure.of("disabled");
            if (failure.status == 409) return RemoteDesktopFailure.of("occupied");
            if (failure.status == 501) return RemoteDesktopFailure.of("unsupported");
        }
        return RemoteDesktopFailure.of("connection_failed");
    }
}
