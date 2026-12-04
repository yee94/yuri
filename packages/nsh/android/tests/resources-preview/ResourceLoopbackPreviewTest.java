package com.yee94.yuri.nsh;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.Socket;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

public final class ResourceLoopbackPreviewTest {
    public static void main(String[] args) throws Exception {
        Fixture fixture = new Fixture();
        ResourceWebPreviewScope.Loopback target = ResourceWebPreviewScope.loopback("http://localhost:4321/nested/");
        try (ResourceLoopbackPreview first = new ResourceLoopbackPreview(target, () -> true, () -> {});
                ResourceLoopbackPreview second = new ResourceLoopbackPreview(target, () -> true, () -> {})) {
            first.start(fixture, Map.of());
            String host = URI.create(first.origin()).getRawAuthority();
            String cookie = first.cookie().split(";", 2)[0];
            check(exchange(first, "GET / HTTP/1.1\r\nHost: " + host).startsWith("HTTP/1.1 403"), "anonymous client");
            String headers = "\r\nHost: " + host + "\r\nCookie: " + cookie;
            check(exchange(first, "GET / HTTP/1.1\r\nHost: localhost\r\nCookie: " + cookie).startsWith("HTTP/1.1 403"), "wrong Host");
            check(exchange(first, "GET / HTTP/1.1" + headers + "\r\nOrigin: http://elsewhere.invalid").startsWith("HTTP/1.1 403"), "wrong Origin");
            check(exchange(first, "GET / HTTP/1.1" + headers + "\r\nSec-Fetch-Site: cross-site").startsWith("HTTP/1.1 403"), "cross-site GET");
            check(exchange(first, "POST / HTTP/1.1" + headers).startsWith("HTTP/1.1 403"), "POST needs Origin");
            check(exchange(first, "GET /echo HTTP/1.1" + headers + "\r\nUpgrade: websocket").startsWith("HTTP/1.1 403"), "WS needs Origin");
            check(exchange(first, "GET http://localhost/ HTTP/1.1" + headers).startsWith("HTTP/1.1 403"), "absolute-form target");
            check(exchange(first, "GET /?yuri_url_token=untrusted HTTP/1.1" + headers).startsWith("HTTP/1.1 403"), "credential in query");
            check(exchange(first, "POST / HTTP/1.1" + headers + "\r\nOrigin: " + first.origin()
                    + "\r\nTransfer-Encoding: chunked\r\nContent-Length: 1").startsWith("HTTP/1.1 400"), "ambiguous message framing");
            check(fixture.opens.get() == 0, "rejected requests never reach target");

            String response = exchange(first, "GET /assets/main.js HTTP/1.1" + headers
                    + "\r\nAuthorization: dummy\r\nX-Yuri-Target-Instance: forged");
            check(response.startsWith("HTTP/1.1 200") && response.endsWith("fixture"), "admitted response");
            check(!response.toLowerCase(java.util.Locale.ROOT).contains("set-cookie"), "upstream cookies excluded");
            check(response.contains("worker-src 'none'") && response.contains("Cache-Control: no-store"), "browser policy");
            check(!fixture.request.contains(cookie) && !fixture.request.contains("dummy") && !fixture.request.contains("forged"), "private headers excluded");
            check(fixture.request.startsWith("GET /assets/main.js HTTP/1.1\r\nHost: localhost:4321\r\n"), "fixed upstream Host and port");
            check(!first.origin().equals(second.origin()) && !first.cookie().equals(second.cookie()), "independent origin and admission");
            second.start(new Fixture(), Map.of());
            String newHost = URI.create(second.origin()).getRawAuthority();
            check(exchange(second, "GET / HTTP/1.1\r\nHost: " + newHost + "\r\nCookie: " + cookie).startsWith("HTTP/1.1 403"), "retired origin credential cannot cross into a new preview");
            first.close();
            try {
                exchange(first, "GET / HTTP/1.1" + headers);
                throw new AssertionError("retired listener accepted connection");
            } catch (IOException expected) { }
            check(fixture.closes.get() == 1, "retired channel exactly once");
        }
        System.out.println("Remote loopback admission and retirement passed");
    }

    private static String exchange(ResourceLoopbackPreview preview, String request) throws IOException {
        try (Socket client = new Socket("127.0.0.1", URI.create(preview.origin()).getPort())) {
            client.setSoTimeout(3000);
            client.getOutputStream().write((request + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            return new String(client.getInputStream().readAllBytes(), StandardCharsets.US_ASCII);
        }
    }

    private static void check(boolean ok, String name) { if (!ok) throw new AssertionError(name); }

    private static final class Fixture implements HostLease {
        final AtomicInteger opens = new AtomicInteger(), closes = new AtomicInteger();
        volatile String request;

        @Override public Socket openRemotePreviewNetwork(Object target, SocketListener listener, Consumer<Runnable> cancel) {
            cancel.accept(closes::incrementAndGet);
            listener.onText("{\"type\":\"ready\",\"version\":1,\"httpOrigin\":\"http://localhost:4000\"}");
            return new Socket() {
                final ByteArrayOutputStream bytes = new ByteArrayOutputStream();

                @Override public CompletableFuture<Void> sendText(String text) {
                    Map<String, Object> control = ResourceJson.object(ResourceJson.parse(text));
                    if ("open".equals(control.get("type"))) {
                        opens.incrementAndGet();
                        check(Long.valueOf(4321).equals(ResourceJson.integer(control.get("port"), 1, 65535))
                                && "127.0.0.1".equals(control.get("hostname")), "remote socket pinned to selected loopback");
                        listener.onText("{\"type\":\"opened\",\"id\":" + control.get("id") + ",\"credit\":131072}");
                    }
                    return CompletableFuture.completedFuture(null);
                }

                @Override public CompletableFuture<Void> sendBinary(byte[] data) {
                    bytes.write(data, 4, data.length - 4);
                    request = bytes.toString(StandardCharsets.US_ASCII);
                    if (request.endsWith("\r\n\r\n")) {
                        byte[] response = ("HTTP/1.1 200 OK\r\nContent-Length: 7\r\nContent-Type: text/plain\r\n"
                                + "Set-Cookie: upstream=value\r\nSet-Cookie: unrelated=value\r\n\r\nfixture").getBytes(StandardCharsets.US_ASCII);
                        int id = ByteBuffer.wrap(data).getInt();
                        listener.onBinary(ByteBuffer.allocate(response.length + 4).putInt(id).put(response).array());
                        listener.onText("{\"type\":\"fin\",\"id\":" + id + "}");
                    }
                    return CompletableFuture.completedFuture(null);
                }

                @Override public void close() { }
            };
        }

        @Override public Scope scope() { throw new UnsupportedOperationException(); }
        @Override public boolean isCurrent() { return true; }
        @Override public void onRetire(Runnable cleanup) { }
        @Override public CompletableFuture<JsonResponse> json(String path, String method, Map<String, ?> body) { throw new UnsupportedOperationException(); }
        @Override public CompletableFuture<RawResponse> read(String path, int limit) { throw new UnsupportedOperationException(); }
        @Override public CompletableFuture<Socket> openWebSocket(String path, SocketListener listener) { throw new UnsupportedOperationException(); }
    }
}
