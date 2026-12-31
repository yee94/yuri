package com.yee94.yuri.nsh;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

/** Unit tests for SwarmRemoteDesktopTransport target parsing, yrd-v1 binary decoding, error mapping, and route ordering. */
public final class SwarmRemoteDesktopTransportTest {
    public static void main(String[] args) throws Exception {
        parsesTargetsStrictly();
        decodesFragmentedYrdV1JsonAndBinaryFrames();
        rejectsMalformedYrdV1Frames();
        mapsSwarmErrorsAndOrdersRoutesLanBeforeRelay();
        System.out.println("SwarmRemoteDesktopTransportTest OK");
    }

    private static void parsesTargetsStrictly() {
        SwarmRemoteDesktopTransport.TargetSpec valid = SwarmRemoteDesktopTransport.parseTarget(Map.of(
                "deviceId", "dev-mac-1",
                "instanceId", "inst-mac-1",
                "offerId", "off-1",
                "revision", "rev-3",
                "generation", 2,
                "name", "Mac Studio",
                "endpoints", List.of(
                        Map.of("path", "lan", "address", "192.168.1.20:41234"),
                        Map.of("path", "relay", "address", "wss://relay.example/v1/relay/service-v1")
                )
        ));
        Check.isTrue(valid != null, "valid target");
        Check.equal("dev-mac-1", valid.deviceId, "deviceId");
        Check.equal("inst-mac-1", valid.instanceId, "instanceId");
        Check.equal("off-1", valid.offerId, "offerId");
        Check.equal(2, valid.generation, "generation");
        Check.equal(2, valid.endpoints.size(), "endpoints count");

        Check.isTrue(SwarmRemoteDesktopTransport.parseTarget(Map.of("deviceId", "dev/bad", "instanceId", "inst")) == null, "reject slash");
        Check.isTrue(SwarmRemoteDesktopTransport.parseTarget(Map.of("deviceId", "dev", "instanceId", "inst?q=1")) == null, "reject query");
        Check.isTrue(SwarmRemoteDesktopTransport.parseTarget(Map.of("deviceId", "", "instanceId", "inst")) == null, "reject empty");
    }

    private static void decodesFragmentedYrdV1JsonAndBinaryFrames() throws Exception {
        SwarmRemoteDesktopTransport.YrdFrameDecoder decoder = new SwarmRemoteDesktopTransport.YrdFrameDecoder();
        byte[] jsonBytes = "{\"type\":\"ready\",\"protocolVersion\":2}".getBytes(StandardCharsets.UTF_8);
        byte[] yrFrame = new byte[]{0x59, 0x52, 0x01, 0x01, 0x00, 0x01, 0x00, 0x00, 0x07, (byte) 0x80};

        byte[] combined = new byte[5 + jsonBytes.length + 5 + yrFrame.length];
        int off = 0;
        combined[off++] = SwarmRemoteDesktopTransport.YRD_FRAME_JSON;
        writeU32BE(combined, off, jsonBytes.length); off += 4;
        System.arraycopy(jsonBytes, 0, combined, off, jsonBytes.length); off += jsonBytes.length;

        combined[off++] = SwarmRemoteDesktopTransport.YRD_FRAME_BINARY;
        writeU32BE(combined, off, yrFrame.length); off += 4;
        System.arraycopy(yrFrame, 0, combined, off, yrFrame.length);

        // Push in arbitrary small fragments (3 bytes at a time)
        List<Object> received = new java.util.ArrayList<>();
        for (int i = 0; i < combined.length; i += 3) {
            int len = Math.min(3, combined.length - i);
            received.addAll(decoder.push(combined, i, len));
        }

        Check.equal(2, received.size(), "decoded 2 frames");
        Check.equal("{\"type\":\"ready\",\"protocolVersion\":2}", received.get(0), "json frame");
        Check.isTrue(received.get(1) instanceof byte[], "binary frame type");
        Check.isTrue(Arrays.equals(yrFrame, (byte[]) received.get(1)), "YR binary payload preserved");
    }

    private static void rejectsMalformedYrdV1Frames() throws Exception {
        SwarmRemoteDesktopTransport.YrdFrameDecoder badKind = new SwarmRemoteDesktopTransport.YrdFrameDecoder();
        Check.failure("invalid_message", () -> badKind.push(new byte[]{0x09, 0, 0, 0, 1, 0x41}, 0, 6), "unknown kind");

        SwarmRemoteDesktopTransport.YrdFrameDecoder emptyBin = new SwarmRemoteDesktopTransport.YrdFrameDecoder();
        Check.failure("invalid_message", () -> emptyBin.push(new byte[]{0x02, 0, 0, 0, 0}, 0, 5), "empty binary");
    }

    private static void mapsSwarmErrorsAndOrdersRoutesLanBeforeRelay() {
        Check.equal("permission_denied", SwarmRemoteDesktopTransport.mapSwarmErrorCode(403, Map.of("code", "forbidden")), "403 forbidden");
        Check.equal("permission_denied", SwarmRemoteDesktopTransport.mapSwarmErrorCode(403, Map.of("code", "self_control_denied")), "self control");
        Check.equal("occupied", SwarmRemoteDesktopTransport.mapSwarmErrorCode(409, Map.of("code", "occupied")), "occupied");
        Check.equal("disabled", SwarmRemoteDesktopTransport.mapSwarmErrorCode(403, Map.of("code", "disabled")), "disabled");

        SwarmRemoteDesktopTransport.TargetSpec target = new SwarmRemoteDesktopTransport.TargetSpec(
                "dev-1", "inst-1", "off-1", "1", 1, "Mac",
                List.of(
                        new SwarmRemoteDesktopTransport.Endpoint("relay", "wss://relay.example/v1/relay/service-v1"),
                        new SwarmRemoteDesktopTransport.Endpoint("lan", "192.168.1.9:42000")
                ));
        SwarmStreamTransport.Principal caller = new SwarmStreamTransport.Principal("iss", "acc", "net", "yuri", "phone", "inst-p");
        SwarmRemoteDesktopTransport.Credential cred = new SwarmRemoteDesktopTransport.Credential(
                caller, new byte[32], "grant", "wss://relay.example/v1/relay/service-v1", true, true);
        List<SwarmRemoteDesktopTransport.Endpoint> ordered = SwarmRemoteDesktopTransport.orderedRoutes(target, cred, null);
        Check.equal(2, ordered.size(), "both routes");
        Check.equal("lan", ordered.get(0).path, "lan first");
        Check.equal("relay", ordered.get(1).path, "relay fallback");

        SwarmRemoteDesktopTransport.Credential relayOnly = new SwarmRemoteDesktopTransport.Credential(
                caller, new byte[32], "grant", "wss://relay.example/v1/relay/service-v1", false, true);
        List<SwarmRemoteDesktopTransport.Endpoint> onlyRelay = SwarmRemoteDesktopTransport.orderedRoutes(target, relayOnly, null);
        Check.equal(1, onlyRelay.size(), "relay only");
        Check.equal("relay", onlyRelay.get(0).path, "relay selected");
    }

    private static void writeU32BE(byte[] out, int off, int value) {
        out[off] = (byte) ((value >>> 24) & 0xff);
        out[off + 1] = (byte) ((value >>> 16) & 0xff);
        out[off + 2] = (byte) ((value >>> 8) & 0xff);
        out[off + 3] = (byte) (value & 0xff);
    }
}
