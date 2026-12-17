package com.yee94.yuri.nsh;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

public final class AndroidRunner {
    private static final Map<String, String> HEADERS = Map.of("Authorization", "Bearer native-relay-test-only");

    public static void main(String[] args) throws Exception {
        Map<String, Object> config;
        try (var stream = URI.create(args[0]).toURL().openStream()) {
            config = json(stream.readAllBytes());
        }
        Map<String, String> key = new LinkedHashMap<>();
        RuntimeBridgeJson.object(config.get("hostEncPubJwk")).forEach((name, value) -> key.put(name, (String) value));
        RelayTunnel tunnel = new RelayTunnel((String) config.get("relayUrl"), (String) config.get("serverId"), key);
        try {
            String base = "/api/yuri/assistants/" + config.get("assistantID");
            var auth = Map.of("Authorization", "Bearer " + config.get("clientToken"), "Accept", "application/json", "Content-Type", "application/json");
            require(tunnel.request(base + "/weixin", "GET", Map.of(), null, 5).status == 403, "missing pairing must be rejected");
            var capability = json(tunnel.request("/api/yuri/assistants/capability", "GET", auth, null, 5).body);
            require(Boolean.TRUE.equals(capability.get("supported")) && Boolean.TRUE.equals(capability.get("enabled")), "mutation admission failed");
            for (String provider : new String[]{"weixin", "wecom", "feishu", "dingtalk"}) {
                String path = base + (provider.equals("weixin") ? "/weixin" : "/channels/" + provider);
                var channel = tunnel.request(path, "GET", auth, null, 5);
                require(channel.status == 200, "channel failed: " + provider + " " + channel.status);
                require(channel.header("content-type").startsWith("application/json"), "invalid response type");
                var state = json(channel.body);
                require("disconnected".equals(state.get("status")), "wrong initial channel status");
                if (!provider.equals("weixin")) {
                    require(provider.equals(state.get("provider")) && Boolean.FALSE.equals(state.get("configured")), "invalid channel form");
                    var rejected = tunnel.request(path, "PUT", auth, "{\"clientID\":\"fixture\"}".getBytes(StandardCharsets.UTF_8), 5);
                    require(rejected.status == 400 && "owner_required".equals(json(rejected.body).get("code")), "save missed the channel validator");
                }
            }
            require(tunnel.request(base + "/weixin/login", "DELETE", auth, null, 5).status == 200, "login cancellation failed");
            var response = tunnel.request("/api/gzip", "GET", HEADERS, null, 5);
            require(response.status == 200 && "历史内容 ".repeat(40_000).equals(json(response.body).get("text")), "gzip bytes changed");
            Object connection = connectionID(tunnel);
            reject(tunnel, "gzip-truncated", RelayTunnelFailure.Kind.INVALID_FRAME);
            reject(tunnel, "gzip-unknown", RelayTunnelFailure.Kind.INVALID_FRAME);
            reject(tunnel, "gzip-limit", RelayTunnelFailure.Kind.LIMIT);
            require(connection.equals(connectionID(tunnel)), "invalid response reset an unrelated tunnel");
            var bytes = new java.io.ByteArrayOutputStream();
            tunnel.stream("/api/sse", "GET", HEADERS, null, 5, (status, headers) -> require(status == 200, "SSE response failed"),
                chunk -> bytes.write(chunk));
            require(bytes.toString(StandardCharsets.UTF_8).equals("data: 你好\n\ndata: second\n\n"), "SSE bytes changed");
            bytes.reset();
            var rangedHeaders = new LinkedHashMap<>(HEADERS);
            rangedHeaders.put("Range", "bytes=1048576-2097151");
            rangedHeaders.put("Accept", "*/*");
            tunnel.stream("/api/fs/raw?path=%2Ffixture%2Fclip%20%2B%20test.mp4", "GET", rangedHeaders, null, 5,
                (status, headers) -> require(status == 206 && "bytes 1048576-2097151/31457280".equals(headers.get("content-range"))
                        && "fixture".equals(headers.get("etag")), "media range metadata missing"), bytes::write);
            byte[] expected = new byte[1024 * 1024];
            java.util.Arrays.fill(expected, (byte) 7);
            require(java.util.Arrays.equals(bytes.toByteArray(), expected), "media range bytes corrupted");
        } finally {
            tunnel.close();
        }
        System.out.println("PASS gzip and media");
    }

    private static Map<String, Object> json(byte[] bytes) throws RuntimeBridgeFailure {
        return RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(bytes, StandardCharsets.UTF_8)));
    }

    private static Object connectionID(RelayTunnel tunnel) throws Exception {
        return json(tunnel.request("/api/stats", "GET", HEADERS, null, 5).body).get("connectionID");
    }

    private static void reject(RelayTunnel tunnel, String route, RelayTunnelFailure.Kind expected) throws Exception {
        try {
            tunnel.request("/api/" + route, "GET", HEADERS, null, 5);
            throw new AssertionError("accepted invalid " + route);
        } catch (RelayTunnelFailure failure) {
            require(failure.kind == expected, "unexpected failure for " + route + ": " + failure.kind);
        }
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
