package com.yee94.yuri.nsh;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;

/** Suspend / verify-on-resume against the loopback JS Host fixture, through a proxy that can go silent. */
public final class RelayTunnelResumeTest {
    private static final Map<String, String> HEADERS = Map.of("Authorization", "Bearer native-relay-test-only");

    public static void main(String[] args) throws Exception {
        Map<String, Object> config;
        try (var input = URI.create(args[0]).toURL().openStream()) {
            config = json(input.readAllBytes());
        }
        Map<String, String> key = new LinkedHashMap<>();
        RuntimeBridgeJson.object(config.get("hostEncPubJwk")).forEach((name, value) -> key.put(name, (String) value));
        AtomicLong clock = new AtomicLong();
        RelayTunnel.uptime = clock::get;
        URI relay = URI.create((String) config.get("relayUrl"));
        try (Proxy proxy = new Proxy(relay.getPort())) {
            RelayTunnel tunnel = new RelayTunnel("ws://127.0.0.1:" + proxy.port() + relay.getPath(),
                (String) config.get("serverId"), key);
            try {
                shortSuspensionReusesCarrier(tunnel, clock);
                longSuspensionReconnects(tunnel, clock);
                deadCarrierMovesQueuedRequest(tunnel, clock, proxy);
                suspendRetiresLiveStream(tunnel, proxy);
                staleFrameDoesNotVerify(tunnel, proxy);
                olderPongDoesNotVerify(tunnel, proxy);
                useWhileSuspendedVerifies(tunnel, clock);
            } finally {
                tunnel.close();
            }
        }
        System.out.println("RelayTunnelResumeTest: 7 passed");
    }

    private static void shortSuspensionReusesCarrier(RelayTunnel tunnel, AtomicLong clock) throws Exception {
        int before = connection(tunnel);
        tunnel.suspend(25_000);
        clock.addAndGet(25_000);
        tunnel.resume();
        check(connection(tunnel) == before, "short suspension replaced the carrier");
    }

    private static void longSuspensionReconnects(RelayTunnel tunnel, AtomicLong clock) throws Exception {
        int before = connection(tunnel);
        tunnel.suspend(25_000);
        clock.addAndGet(25_001);
        tunnel.resume();
        check(connection(tunnel) > before, "stale carrier was reused");
    }

    private static void deadCarrierMovesQueuedRequest(RelayTunnel tunnel, AtomicLong clock, Proxy proxy) throws Exception {
        int before = connection(tunnel);
        tunnel.suspend(25_000);
        proxy.silenceExisting();
        long started = System.nanoTime();
        tunnel.resume();
        Call queued = Call.stats(tunnel);
        check(connectionOf(queued) > before, "queued request did not move to a fresh carrier");
        long elapsed = (System.nanoTime() - started) / 1_000_000L;
        check(elapsed >= 550 && elapsed < 4_000, "verification deadline took " + elapsed + " ms");
    }

    private static void suspendRetiresLiveStream(RelayTunnel tunnel, Proxy proxy) throws Exception {
        Map<String, Object> before = stats(tunnel);
        CountDownLatch chunk = new CountDownLatch(1);
        AtomicReference<Throwable> result = new AtomicReference<>();
        Thread waiter = new Thread(() -> {
            try {
                tunnel.stream("/api/live", "GET", HEADERS, null, 3600, null, data -> chunk.countDown());
            } catch (Exception error) {
                result.set(error);
            }
        });
        waiter.setDaemon(true);
        waiter.start();
        check(chunk.await(4, TimeUnit.SECONDS), "SSE did not receive data");
        Link link = proxy.latest();
        int sent = link.sent.get();
        tunnel.suspend(25_000);
        waiter.join(2_000);
        check(result.get() instanceof RelayTunnelFailure failure && failure.kind == RelayTunnelFailure.Kind.CLOSED,
            "suspension did not retire the live stream");
        link.awaitSent(sent + 1); // StreamAbort.
        tunnel.resume();
        Map<String, Object> after = stats(tunnel);
        check(after.get("connectionID").equals(before.get("connectionID")), "suspension reset the carrier");
        check(((Number) after.get("aborts")).intValue() == ((Number) before.get("aborts")).intValue() + 1,
            "Host did not receive the StreamAbort");
        check(((Number) after.get("liveStreams")).intValue() == 0, "retired stream leaked on Host");
    }

    private static void staleFrameDoesNotVerify(RelayTunnel tunnel, Proxy proxy) throws Exception {
        int before = connection(tunnel);
        Link link = proxy.latest();
        int sent = link.sent.get();
        link.hold();
        Call stale = Call.stats(tunnel);
        link.awaitSent(sent + 2);
        link.awaitHeld(3); // Response head, body and end.
        tunnel.suspend(25_000);
        link.awaitSent(sent + 3); // StreamAbort.
        check(stale.done.await(2, TimeUnit.SECONDS) && stale.failure.get() != null, "in-flight request survived");
        tunnel.resume();
        Call queued = Call.stats(tunnel);
        link.awaitSent(sent + 4); // Verify ping.
        link.awaitHeld(4);
        link.release(3);
        // The fixture Host never pings and rejects a pong, so the reply stops at the proxy.
        link.swallowNext.set(true);
        // A Host ping must be answered at once, or the reader never reaches our pong.
        Thread reader = new Thread(() -> deliverHostPing(tunnel));
        reader.setDaemon(true);
        reader.start();
        reader.join(150);
        check(!reader.isAlive(), "reader blocked answering a Host ping during verification");
        Thread.sleep(100);
        check(link.sent.get() == sent + 5, "a stale frame passed verification");
        check(!queued.done.await(0, TimeUnit.MILLISECONDS), "queued request settled before the pong");
        link.pass();
        check(connectionOf(queued) == before, "verified request left the carrier");
    }

    private static void olderPongDoesNotVerify(RelayTunnel tunnel, Proxy proxy) throws Exception {
        int before = connection(tunnel);
        Link link = proxy.latest();
        int sent = link.sent.get();
        link.hold();
        keepalivePing(tunnel);
        link.awaitHeld(1);
        tunnel.suspend(25_000);
        tunnel.resume();
        Call queued = Call.stats(tunnel);
        link.awaitSent(sent + 2); // Keepalive probe, then verify ping.
        link.awaitHeld(2);
        link.release(1);
        Thread.sleep(150);
        check(link.sent.get() == sent + 2, "an older pong passed verification");
        link.pass();
        check(connectionOf(queued) == before, "verified request left the carrier");
    }

    private static void useWhileSuspendedVerifies(RelayTunnel tunnel, AtomicLong clock) throws Exception {
        int before = connection(tunnel);
        tunnel.suspend(25_000);
        clock.addAndGet(25_000);
        check(connectionOf(Call.stats(tunnel)) == before, "use did not verify the suspended carrier");
        tunnel.suspend(25_000);
        clock.addAndGet(25_001);
        check(connectionOf(Call.stats(tunnel)) > before, "use reused an expired carrier");
    }

    /** The exact call the keepalive probe makes, without waiting out its idle interval. */
    private static void keepalivePing(RelayTunnel tunnel) throws Exception {
        var send = RelayTunnel.class.getDeclaredMethod("send", int.class, int.class, byte[].class);
        send.setAccessible(true);
        send.invoke(tunnel, 11, 0, new byte[0]);
    }

    private static void deliverHostPing(RelayTunnel tunnel) {
        try {
            var generation = RelayTunnel.class.getDeclaredField("generation");
            generation.setAccessible(true);
            var handle = RelayTunnel.class.getDeclaredMethod("handleFrame", byte[].class, long.class);
            handle.setAccessible(true);
            handle.invoke(tunnel, RelayTunnelFrame.encode(11, 0, new byte[0]), generation.getLong(tunnel));
        } catch (Exception error) {
            throw new AssertionError(error);
        }
    }

    private static final class Call {
        final CountDownLatch done = new CountDownLatch(1);
        final AtomicReference<RelayTunnel.Response> response = new AtomicReference<>();
        final AtomicReference<Throwable> failure = new AtomicReference<>();

        static Call stats(RelayTunnel tunnel) {
            Call call = new Call();
            Thread thread = new Thread(() -> {
                try {
                    call.response.set(tunnel.request("/api/stats", "GET", HEADERS, null, 10));
                } catch (Exception error) {
                    call.failure.set(error);
                }
                call.done.countDown();
            });
            thread.setDaemon(true);
            thread.start();
            return call;
        }
    }

    private static int connectionOf(Call call) throws Exception {
        check(call.done.await(8, TimeUnit.SECONDS), "queued request never completed");
        if (call.failure.get() != null) throw new AssertionError("queued request failed", call.failure.get());
        return ((Number) json(call.response.get().body).get("connectionID")).intValue();
    }

    private static int connection(RelayTunnel tunnel) throws Exception {
        return ((Number) stats(tunnel).get("connectionID")).intValue();
    }

    private static Map<String, Object> stats(RelayTunnel tunnel) throws Exception {
        return json(tunnel.request("/api/stats", "GET", HEADERS, null, 5).body);
    }

    private static Map<String, Object> json(byte[] bytes) throws Exception {
        return RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(bytes, StandardCharsets.UTF_8)));
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    /** One proxied carrier, split into WebSocket messages so the test can release Host frames singly. */
    private static final class Link {
        final AtomicBoolean silent = new AtomicBoolean();
        final AtomicBoolean swallowNext = new AtomicBoolean();
        final AtomicInteger sent = new AtomicInteger();
        private final List<byte[]> held = new ArrayList<>();
        private OutputStream client;
        private boolean holding;

        synchronized void hold() { holding = true; }

        synchronized void release(int count) throws IOException {
            for (int index = 0; index < count; index++) client.write(held.remove(0));
            client.flush();
        }

        synchronized void pass() throws IOException {
            release(held.size());
            holding = false;
        }

        synchronized void deliver(OutputStream output, byte[] frame) throws IOException {
            client = output;
            if (silent.get()) return;
            if (holding) held.add(frame);
            else output.write(frame);
        }

        void awaitHeld(int count) throws InterruptedException {
            await(() -> { synchronized (this) { return held.size() >= count; } }, "Host frames did not arrive");
        }

        void awaitSent(int count) throws InterruptedException {
            await(() -> sent.get() >= count, "client frames did not arrive");
        }

        private static void await(BooleanSupplier condition, String message) throws InterruptedException {
            long deadline = System.nanoTime() + 2_000_000_000L;
            while (!condition.getAsBoolean()) {
                check(System.nanoTime() < deadline, message);
                Thread.sleep(5);
            }
        }
    }

    private static final class Proxy implements AutoCloseable {
        private final ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        private final List<Link> links = new CopyOnWriteArrayList<>();
        private final List<Socket> sockets = new CopyOnWriteArrayList<>();

        Proxy(int target) throws IOException {
            spawn(() -> {
                try {
                    while (true) {
                        Socket client = server.accept();
                        Socket upstream = new Socket("127.0.0.1", target);
                        sockets.add(client);
                        sockets.add(upstream);
                        Link link = new Link();
                        links.add(link);
                        spawn(() -> pump(client, upstream, link, true));
                        spawn(() -> pump(upstream, client, link, false));
                    }
                } catch (IOException ignored) {
                    // Closed.
                }
            });
        }

        int port() { return server.getLocalPort(); }

        Link latest() { return links.get(links.size() - 1); }

        void silenceExisting() { links.forEach(link -> link.silent.set(true)); }

        private static void spawn(Runnable work) {
            Thread thread = new Thread(work);
            thread.setDaemon(true);
            thread.start();
        }

        private static void pump(Socket from, Socket to, Link link, boolean upstream) {
            try (InputStream input = from.getInputStream(); OutputStream output = to.getOutputStream()) {
                // The HTTP upgrade passes through byte for byte.
                for (int tail = 0; tail != 0x0d0a0d0a;) {
                    int value = input.read();
                    if (value < 0) return;
                    output.write(value);
                    tail = (tail << 8) | value;
                }
                while (true) {
                    byte[] frame = frame(input);
                    if (upstream) {
                        if (!link.silent.get() && !link.swallowNext.getAndSet(false)) output.write(frame);
                        if ((frame[0] & 0x0f) == 2) link.sent.incrementAndGet();
                    } else {
                        link.deliver(output, frame);
                    }
                }
            } catch (IOException ignored) {
                // Either side closed.
            }
        }

        private static byte[] frame(InputStream input) throws IOException {
            ByteArrayOutputStream raw = new ByteArrayOutputStream();
            byte[] head = exactly(input, 2);
            raw.write(head);
            long length = head[1] & 0x7f;
            if (length >= 126) {
                byte[] extended = exactly(input, length == 126 ? 2 : 8);
                raw.write(extended);
                length = 0;
                for (byte value : extended) length = (length << 8) | (value & 0xff);
            }
            raw.write(exactly(input, (int) length + ((head[1] & 0x80) != 0 ? 4 : 0)));
            return raw.toByteArray();
        }

        private static byte[] exactly(InputStream input, int count) throws IOException {
            byte[] value = input.readNBytes(count);
            if (value.length != count) throw new EOFException();
            return value;
        }

        @Override public void close() throws IOException {
            server.close();
            for (Socket socket : sockets) socket.close();
        }
    }
}
