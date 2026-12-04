package com.yee94.yuri.nsh;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Uses the existing loopback JS Host fixture and production Android mux. */
public final class RelayStreamCancellationTest {
    private static final Map<String, String> HEADERS = Map.of("Authorization", "Bearer native-relay-test-only");

    public static void main(String[] args) throws Exception {
        previewInbox();
        Map<String, Object> config;
        try (var input = URI.create(args[0]).toURL().openStream()) {
            config = json(input.readAllBytes());
        }
        Map<String, String> key = new LinkedHashMap<>();
        RuntimeBridgeJson.object(config.get("hostEncPubJwk")).forEach((name, value) -> key.put(name, (String) value));
        RelayTunnel tunnel = new RelayTunnel((String) config.get("relayUrl"), (String) config.get("serverId"), key);
        try {
            var before = stats(tunnel);
            CountDownLatch chunkReceived = new CountDownLatch(1);
            AtomicReference<Runnable> cancel = new AtomicReference<>();
            AtomicReference<Throwable> result = new AtomicReference<>();
            Thread waiter = new Thread(() -> {
                try {
                    tunnel.stream("/api/live", "GET", HEADERS, null, 3600,
                        (status, headers) -> check(status == 200, "wrong SSE response status"),
                        data -> chunkReceived.countDown(), cancel::set);
                    result.set(new AssertionError("live SSE returned a successful EOF"));
                } catch (Exception error) {
                    result.set(error);
                }
            });
            waiter.setDaemon(true);
            waiter.start();
            check(chunkReceived.await(4, TimeUnit.SECONDS), "SSE did not receive data");
            cancel.get().run();
            waiter.join(2000);
            check(!waiter.isAlive(), "cancelled Relay response is still waiting");
            check(result.get() instanceof RelayTunnelFailure failure && failure.kind == RelayTunnelFailure.Kind.CLOSED,
                "Relay waiter did not report cancellation");
            var after = stats(tunnel);
            check(after.get("connectionID").equals(before.get("connectionID")), "cancel reset the shared carrier");
            check(((Number) after.get("aborts")).intValue() == ((Number) before.get("aborts")).intValue() + 1,
                "Host did not receive exactly one StreamAbort");
            check(((Number) after.get("liveStreams")).intValue() == 0, "retired SSE substream leaked on Host");
        } finally {
            tunnel.close();
        }
        System.out.println("RelayStreamCancellationTest: 1 passed");
    }

    private static void previewInbox() throws Exception {
        RelayTunnel.Inbox inbox = RelayTunnel.Inbox.remotePreview();
        inbox.didOpen();
        int frames = 6 * 8;
        for (int index = 0; index < frames; index++) {
            byte[] data = new byte[16 * 1024 + 4];
            data[0] = (byte) index;
            inbox.consume(9, data, false);
        }
        for (int index = 0; index < frames; index++) {
            check(inbox.receive(100).binary[0] == index, "preview burst data must stay ordered");
        }
        try {
            inbox.consume(9, new byte[16 * 1024 + 5], false);
            throw new AssertionError("oversized preview frame was admitted");
        } catch (RelayTunnelFailure failure) {
            check(failure.kind == RelayTunnelFailure.Kind.LIMIT, "oversized frame must hit limit");
        }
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
}
