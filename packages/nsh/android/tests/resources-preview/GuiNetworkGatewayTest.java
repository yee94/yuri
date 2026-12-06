package com.yee94.yuri.nsh;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

/**
 * JVM contract test for {@link GuiNetworkGateway} and {@link GuiNetworkLeases}:
 * SOCKS5 handshake, gui-network v1 streaming with credit window (> 128 KiB),
 * half-close, short-response close ordering, connect rejection, direct bypass,
 * idle channel shutdown, channel recovery, and process-global proxy lease lifecycle.
 */
public final class GuiNetworkGatewayTest {
    public static void main(String[] args) throws Exception {
        socksStreamingAndCredit();
        shortResponseCloseOrdering();
        connectRejection();
        directTargetBypass();
        idleChannelShutdownAndReopen();
        leasesLifecycle();
        System.out.println("GuiNetworkGateway and GuiNetworkLeases tests passed");
    }

    private static void socksStreamingAndCredit() throws Exception {
        FakeChannelFixture fixture = new FakeChannelFixture();
        try (GuiNetworkGateway gateway = new GuiNetworkGateway(Set.of(), fixture::open, () -> {})) {
            int port = gateway.start();
            try (Socket client = socksConnectDomain(port, "intranet.example.test", 3456)) {
                check("open target hostname/port", "intranet.example.test:3456".equals(fixture.lastTarget));
                // Send > 128 KiB window to verify credit replenishment across multiple chunks.
                byte[] payload = new byte[200 * 1024];
                for (int i = 0; i < payload.length; i++) payload[i] = (byte) ((i * 31) & 0xff);
                Thread writer = new Thread(() -> {
                    try {
                        client.getOutputStream().write(payload);
                        client.getOutputStream().flush();
                        client.shutdownOutput();
                    } catch (IOException ignored) { }
                });
                writer.start();
                byte[] echoed = client.getInputStream().readAllBytes();
                writer.join(5000);
                check("echoed payload matches byte-for-byte (" + echoed.length + ")", Arrays.equals(payload, echoed));
                check("single gui-network channel opened", fixture.opens.get() == 1);
            }
        }
    }

    private static void shortResponseCloseOrdering() throws Exception {
        byte[] replyBody = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello".getBytes(StandardCharsets.US_ASCII);
        GuiNetworkGateway.Opener opener = (listener, cancel) -> {
            listener.onText("{\"type\":\"ready\",\"version\":1}");
            return new HostLease.Socket() {
                @Override public CompletableFuture<Void> sendText(String text) {
                    Map<String, Object> msg = ResourceJson.object(ResourceJson.parse(text));
                    if ("open".equals(msg.get("type"))) {
                        int id = ((Number) msg.get("id")).intValue();
                        // Emit opened + binary + fin + close back-to-back before client activates drain.
                        listener.onText("{\"type\":\"opened\",\"id\":" + id + ",\"credit\":131072}");
                        listener.onBinary(ByteBuffer.allocate(replyBody.length + 4).putInt(id).put(replyBody).array());
                        listener.onText("{\"type\":\"fin\",\"id\":" + id + "}");
                        listener.onText("{\"type\":\"close\",\"id\":" + id + "}");
                    }
                    return CompletableFuture.completedFuture(null);
                }
                @Override public CompletableFuture<Void> sendBinary(byte[] data) { return CompletableFuture.completedFuture(null); }
                @Override public void close() { }
            };
        };
        try (GuiNetworkGateway gateway = new GuiNetworkGateway(Set.of(), opener, () -> {})) {
            int port = gateway.start();
            try (Socket client = socksConnectDomain(port, "fast.example.test", 80)) {
                byte[] received = client.getInputStream().readAllBytes();
                check("short response preserved before close", Arrays.equals(replyBody, received));
            }
        }
    }

    private static void connectRejection() throws Exception {
        GuiNetworkGateway.Opener opener = (listener, cancel) -> {
            listener.onText("{\"type\":\"ready\",\"version\":1}");
            return new HostLease.Socket() {
                @Override public CompletableFuture<Void> sendText(String text) {
                    Map<String, Object> msg = ResourceJson.object(ResourceJson.parse(text));
                    if ("open".equals(msg.get("type"))) {
                        int id = ((Number) msg.get("id")).intValue();
                        listener.onText("{\"type\":\"close\",\"id\":" + id + "}");
                    }
                    return CompletableFuture.completedFuture(null);
                }
                @Override public CompletableFuture<Void> sendBinary(byte[] data) { return CompletableFuture.completedFuture(null); }
                @Override public void close() { }
            };
        };
        try (GuiNetworkGateway gateway = new GuiNetworkGateway(Set.of(), opener, () -> {})) {
            int port = gateway.start();
            try (Socket client = new Socket("127.0.0.1", port)) {
                client.setSoTimeout(5000);
                OutputStream out = client.getOutputStream();
                DataInputStream in = new DataInputStream(client.getInputStream());
                out.write(new byte[] {5, 1, 0});
                byte[] greet = new byte[2];
                in.readFully(greet);
                check("socks greeting accepted", greet[0] == 5 && greet[1] == 0);
                byte[] host = "closed.example.test".getBytes(StandardCharsets.UTF_8);
                out.write(new byte[] {5, 1, 0, 3, (byte) host.length});
                out.write(host);
                out.write(new byte[] {0, 80});
                byte[] rep = new byte[10];
                in.readFully(rep);
                check("rejected stream returns SOCKS failure", rep[0] == 5 && rep[1] != 0);
            }
        }
    }

    private static void directTargetBypass() throws Exception {
        AtomicInteger channelOpens = new AtomicInteger();
        try (ServerSocket directServer = new ServerSocket(0, 4, InetAddress.getByAddress(new byte[] {127, 0, 0, 1}))) {
            int directPort = directServer.getLocalPort();
            Thread echo = new Thread(() -> {
                try (Socket s = directServer.accept()) {
                    byte[] in = s.getInputStream().readAllBytes();
                    s.getOutputStream().write(in);
                    s.getOutputStream().flush();
                } catch (IOException ignored) { }
            });
            echo.setDaemon(true);
            echo.start();
            Set<String> direct = Set.of(GuiNetworkGateway.targetKey("127.0.0.1", directPort));
            try (GuiNetworkGateway gateway = new GuiNetworkGateway(direct, (l, c) -> {
                channelOpens.incrementAndGet();
                throw new IOException("should not open remote channel for direct target");
            }, () -> {})) {
                int port = gateway.start();
                try (Socket client = socksConnectIpv4(port, new byte[] {127, 0, 0, 1}, directPort)) {
                    byte[] msg = "direct-ok".getBytes(StandardCharsets.UTF_8);
                    client.getOutputStream().write(msg);
                    client.shutdownOutput();
                    byte[] got = client.getInputStream().readAllBytes();
                    check("direct target echoes directly", Arrays.equals(msg, got));
                    check("direct target never opened gui-network channel", channelOpens.get() == 0);
                }
            }
        }
    }

    private static void idleChannelShutdownAndReopen() throws Exception {
        FakeChannelFixture fixture = new FakeChannelFixture();
        try (GuiNetworkGateway gateway = new GuiNetworkGateway(Set.of(), fixture::open, () -> {}, 1)) {
            int port = gateway.start();
            try (Socket client = socksConnectDomain(port, "idle1.example.test", 80)) {
                client.getOutputStream().write("one".getBytes(StandardCharsets.US_ASCII));
                client.shutdownOutput();
                check("first idle echo", "one".equals(new String(client.getInputStream().readAllBytes(), StandardCharsets.US_ASCII)));
            }
            check("idle channel closed after 1s", fixture.awaitClose(1, 4000));
            try (Socket client = socksConnectDomain(port, "idle2.example.test", 80)) {
                client.getOutputStream().write("two".getBytes(StandardCharsets.US_ASCII));
                client.shutdownOutput();
                check("reopened channel echo", "two".equals(new String(client.getInputStream().readAllBytes(), StandardCharsets.US_ASCII)));
            }
            check("channel reopened on demand", fixture.opens.get() == 2);
        }
    }

    private static void leasesLifecycle() throws Exception {
        List<String> events = new ArrayList<>();
        AtomicBoolean supported = new AtomicBoolean(true);
        AtomicBoolean applyGate = new AtomicBoolean(false);
        CountDownLatch applyStarted = new CountDownLatch(1);
        CountDownLatch releaseApply = new CountDownLatch(1);
        GuiNetworkLeases.ProxyHook hook = new GuiNetworkLeases.ProxyHook() {
            @Override public boolean isSupported() { return supported.get(); }
            @Override public void apply(int port, Runnable onApplied, Consumer<Throwable> onFailed) {
                synchronized (events) { events.add("apply:" + port); }
                if (applyGate.get()) {
                    applyStarted.countDown();
                    new Thread(() -> {
                        try { releaseApply.await(5, TimeUnit.SECONDS); } catch (InterruptedException ignored) { }
                        onApplied.run();
                    }).start();
                } else {
                    onApplied.run();
                }
            }
            @Override public void clear(Runnable onCleared) {
                synchronized (events) { events.add("clear"); }
                onCleared.run();
            }
        };

        // 1. Unsupported proxy throws UnsupportedException
        supported.set(false);
        GuiNetworkLeases unsupportedLeases = new GuiNetworkLeases(hook);
        boolean threwUnsupported = false;
        try {
            unsupportedLeases.acquire("local:1", Set.of(), () -> true, new FakeChannelFixture()::open);
        } catch (GuiNetworkLeases.UnsupportedException expected) {
            threwUnsupported = true;
        }
        check("unsupported proxy throws UnsupportedException", threwUnsupported);
        supported.set(true);

        // 2. acquire waits for ProxyHook.apply completion before returning
        GuiNetworkLeases leases = new GuiNetworkLeases(hook);
        FakeChannelFixture fixture = new FakeChannelFixture();
        applyGate.set(true);
        CompletableFuture<GuiNetworkLeases.Lease> pending = CompletableFuture.supplyAsync(() -> {
            try { return leases.acquire("local:1", Set.of(), () -> true, fixture::open); }
            catch (Exception failure) { throw new RuntimeException(failure); }
        });
        check("proxy apply invoked during acquire", applyStarted.await(3, TimeUnit.SECONDS));
        Thread.sleep(50);
        check("acquire blocks until proxy apply completes", !pending.isDone());
        releaseApply.countDown();
        GuiNetworkLeases.Lease first = pending.get(5, TimeUnit.SECONDS);
        applyGate.set(false);
        check("first lease active with valid port", first.isActive() && first.port() > 0);

        // 3. Second acquire for same key reuses gateway without re-applying proxy
        int appliesBefore = events.size();
        GuiNetworkLeases.Lease second = leases.acquire("local:1", Set.of(), () -> true, fixture::open);
        check("second lease reuses port", second.port() == first.port());
        check("same key does not re-apply proxy", events.size() == appliesBefore);

        // Releasing first keeps gateway & proxy active
        first.release();
        check("releasing one of two leases does not clear proxy", !events.contains("clear"));

        // Switching key revokes second lease and applies new port
        AtomicBoolean secondLost = new AtomicBoolean();
        second.onLost(() -> secondLost.set(true));
        GuiNetworkLeases.Lease remote = leases.acquire("remote:host-b", Set.of(), () -> true, fixture::open);
        check("switching key notifies previous lease lost", secondLost.get() && !second.isActive());
        check("remote lease bound fresh port", remote.isActive() && remote.port() != first.port());

        // Releasing last lease clears proxy
        remote.release();
        check("releasing last lease clears proxy", events.get(events.size() - 1).equals("clear"));

        // 4. revoke() clears active lease and notifies listener
        GuiNetworkLeases.Lease third = leases.acquire("local:2", Set.of(), () -> true, fixture::open);
        AtomicBoolean thirdLost = new AtomicBoolean();
        third.onLost(() -> thirdLost.set(true));
        leases.revoke();
        check("revoke notifies active lease and clears proxy", thirdLost.get() && !third.isActive()
                && events.get(events.size() - 1).equals("clear"));
    }

    private static Socket socksConnectDomain(int port, String host, int targetPort) throws IOException {
        Socket client = new Socket("127.0.0.1", port);
        client.setSoTimeout(5000);
        OutputStream out = client.getOutputStream();
        DataInputStream in = new DataInputStream(client.getInputStream());
        out.write(new byte[] {5, 1, 0});
        byte[] greet = new byte[2];
        in.readFully(greet);
        check("socks5 greeting ok", greet[0] == 5 && greet[1] == 0);
        byte[] hostBytes = host.getBytes(StandardCharsets.UTF_8);
        out.write(new byte[] {5, 1, 0, 3, (byte) hostBytes.length});
        out.write(hostBytes);
        out.write(new byte[] {(byte) (targetPort >> 8), (byte) targetPort});
        byte[] rep = new byte[10];
        in.readFully(rep);
        check("socks5 connect succeeded", rep[0] == 5 && rep[1] == 0);
        return client;
    }

    private static Socket socksConnectIpv4(int port, byte[] ip, int targetPort) throws IOException {
        Socket client = new Socket("127.0.0.1", port);
        client.setSoTimeout(5000);
        OutputStream out = client.getOutputStream();
        DataInputStream in = new DataInputStream(client.getInputStream());
        out.write(new byte[] {5, 1, 0});
        byte[] greet = new byte[2];
        in.readFully(greet);
        check("socks5 ipv4 greeting ok", greet[0] == 5 && greet[1] == 0);
        out.write(new byte[] {5, 1, 0, 1});
        out.write(ip);
        out.write(new byte[] {(byte) (targetPort >> 8), (byte) targetPort});
        byte[] rep = new byte[10];
        in.readFully(rep);
        check("socks5 ipv4 connect succeeded", rep[0] == 5 && rep[1] == 0);
        return client;
    }

    private static void check(String name, boolean ok) {
        if (!ok) throw new AssertionError("FAILED: " + name);
    }

    /** In-memory gui-network v1 echo server implementing credit flow control and half-close. */
    private static final class FakeChannelFixture {
        final AtomicInteger opens = new AtomicInteger();
        final AtomicInteger closes = new AtomicInteger();
        volatile String lastTarget;

        boolean awaitClose(int expected, long timeoutMs) throws InterruptedException {
            long deadline = System.currentTimeMillis() + timeoutMs;
            while (System.currentTimeMillis() < deadline) {
                if (closes.get() >= expected) return true;
                Thread.sleep(25);
            }
            return closes.get() >= expected;
        }

        HostLease.Socket open(HostLease.SocketListener listener, Consumer<Runnable> cancel) {
            opens.incrementAndGet();
            Map<Integer, EchoStream> streams = new ConcurrentHashMap<>();
            AtomicBoolean closed = new AtomicBoolean();
            Runnable closeOnce = () -> {
                if (closed.compareAndSet(false, true)) closes.incrementAndGet();
            };
            cancel.accept(closeOnce);
            listener.onText("{\"type\":\"ready\",\"version\":1,\"chunk\":16384,\"window\":131072,\"streams\":32}");
            return new HostLease.Socket() {
                @Override public CompletableFuture<Void> sendText(String text) {
                    Map<String, Object> msg = ResourceJson.object(ResourceJson.parse(text));
                    String type = ResourceJson.text(msg.get("type"));
                    if ("ping".equals(type)) {
                        listener.onText("{\"type\":\"pong\"}");
                        return CompletableFuture.completedFuture(null);
                    }
                    int id = ((Number) msg.get("id")).intValue();
                    switch (type) {
                        case "open": {
                            lastTarget = msg.get("hostname") + ":" + ((Number) msg.get("port")).intValue();
                            EchoStream s = new EchoStream(id, listener);
                            streams.put(id, s);
                            listener.onText("{\"type\":\"opened\",\"id\":" + id + ",\"credit\":131072}");
                            break;
                        }
                        case "credit": {
                            EchoStream s = streams.get(id);
                            if (s != null) s.addCredit(((Number) msg.get("bytes")).intValue());
                            break;
                        }
                        case "fin": {
                            EchoStream s = streams.get(id);
                            if (s != null) s.fin();
                            break;
                        }
                        case "close": {
                            streams.remove(id);
                            break;
                        }
                    }
                    return CompletableFuture.completedFuture(null);
                }

                @Override public CompletableFuture<Void> sendBinary(byte[] data) {
                    int id = ByteBuffer.wrap(data).getInt(0);
                    EchoStream s = streams.get(id);
                    if (s != null) {
                        byte[] body = Arrays.copyOfRange(data, 4, data.length);
                        s.enqueue(body);
                        listener.onText("{\"type\":\"credit\",\"id\":" + id + ",\"bytes\":" + body.length + "}");
                    }
                    return CompletableFuture.completedFuture(null);
                }

                @Override public void close() { closeOnce.run(); }
            };
        }

        private static final class EchoStream {
            final int id;
            final HostLease.SocketListener listener;
            final ByteArrayOutputStream pending = new ByteArrayOutputStream();
            int credit = 128 * 1024;
            boolean inputEnded;
            boolean sentFin;

            EchoStream(int id, HostLease.SocketListener listener) { this.id = id; this.listener = listener; }

            synchronized void enqueue(byte[] bytes) {
                pending.write(bytes, 0, bytes.length);
                flush();
            }

            synchronized void addCredit(int bytes) {
                credit += bytes;
                flush();
            }

            synchronized void fin() {
                inputEnded = true;
                flush();
            }

            private void flush() {
                byte[] all = pending.toByteArray();
                int offset = 0;
                while (offset < all.length && credit > 0) {
                    int count = Math.min(Math.min(16 * 1024, credit), all.length - offset);
                    credit -= count;
                    byte[] frame = ByteBuffer.allocate(count + 4).putInt(id).put(all, offset, count).array();
                    listener.onBinary(frame);
                    offset += count;
                }
                pending.reset();
                if (offset < all.length) pending.write(all, offset, all.length - offset);
                if (inputEnded && pending.size() == 0 && !sentFin) {
                    sentFin = true;
                    listener.onText("{\"type\":\"fin\",\"id\":" + id + "}");
                }
            }
        }
    }
}
