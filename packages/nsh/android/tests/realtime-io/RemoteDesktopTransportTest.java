package com.yee94.yuri.nsh;

import java.util.Map;
import java.util.concurrent.CompletableFuture;

/** Regression tests for RemoteDesktopTransport and RemoteDesktopInbox error projection. */
public final class RemoteDesktopTransportTest {
    public static void main(String[] args) throws Exception {
        relayFailureMapping();
        inboxPreservesKnownFailure();
        socketClosePreservesAuthFailure();
        System.out.println("RemoteDesktopTransportTest OK");
    }

    private static void relayFailureMapping() throws Exception {
        Check.failure("authentication_required", () -> RemoteDesktopTransport.await(
                failed(new RelayTunnelFailure(RelayTunnelFailure.Kind.AUTHENTICATION)), 1), "relay auth");
        Check.failure("authentication_required", () -> RemoteDesktopTransport.await(
                failed(new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_CLOSED, 4001)), 1), "ws 4001");
        Check.failure("authentication_required", () -> RemoteDesktopTransport.await(
                failed(new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_REJECTED, 401)), 1), "ws 401");
        Check.failure("disabled", () -> RemoteDesktopTransport.await(
                failed(new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_REJECTED, 403)), 1), "ws 403");
        Check.failure("occupied", () -> RemoteDesktopTransport.await(
                failed(new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_REJECTED, 409)), 1), "ws 409");
        Check.failure("unsupported", () -> RemoteDesktopTransport.await(
                failed(new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_REJECTED, 501)), 1), "ws 501");
        Check.failure("connection_failed", () -> RemoteDesktopTransport.await(
                failed(new RelayTunnelFailure(RelayTunnelFailure.Kind.LIMIT)), 1), "relay limit");
    }

    private static void inboxPreservesKnownFailure() throws Exception {
        RemoteDesktopInbox inbox = new RemoteDesktopInbox();
        inbox.fail(RemoteDesktopFailure.of("authentication_required"));
        Check.failure("authentication_required", () -> inbox.receive(50), "preserve auth failure");

        RemoteDesktopInbox invalid = new RemoteDesktopInbox();
        invalid.fail(RemoteDesktopFailure.of("invalid_message"));
        Check.failure("invalid_message", () -> invalid.receive(50), "preserve invalid_message");

        RemoteDesktopInbox generic = new RemoteDesktopInbox();
        generic.fail(new RuntimeException("raw internal detail"));
        Check.failure("connection_failed", () -> generic.receive(50), "hide untrusted failure");
    }

    private static void socketClosePreservesAuthFailure() throws Exception {
        final HostLease.SocketListener[] captured = new HostLease.SocketListener[1];
        HostLease lease = new HostLease() {
            @Override public Scope scope() { return new Scope("host-a", "lease-1"); }
            @Override public boolean isCurrent() { return true; }
            @Override public void onRetire(Runnable cleanup) {}
            @Override public CompletableFuture<JsonResponse> json(String path, String method, Map<String, ?> body) {
                return CompletableFuture.completedFuture(new JsonResponse(200, Map.of("supported", true, "enabled", true)));
            }
            @Override public CompletableFuture<RawResponse> read(String path, int limit) {
                return CompletableFuture.failedFuture(new UnsupportedOperationException());
            }
            @Override public CompletableFuture<Socket> openWebSocket(String path, SocketListener listener) {
                captured[0] = listener;
                return CompletableFuture.completedFuture(new Socket() {
                    @Override public CompletableFuture<Void> sendText(String text) { return CompletableFuture.completedFuture(null); }
                    @Override public CompletableFuture<Void> sendBinary(byte[] data) { return CompletableFuture.completedFuture(null); }
                    @Override public void close() {}
                });
            }
        };
        RemoteDesktopTransport.Socket socket = RemoteDesktopTransport.of(lease).open();
        captured[0].onClosed(new RuntimeException("authentication_required"));
        Check.failure("authentication_required", () -> socket.receive(50), "close 4001 auth code");
        socket.close();
    }

    private static CompletableFuture<Object> failed(Throwable error) {
        CompletableFuture<Object> future = new CompletableFuture<>();
        future.completeExceptionally(error);
        return future;
    }
}
