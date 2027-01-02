package com.yee94.yuri.nsh;

import dev.yee94.tandem.TandemTransit;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;


/**
 * Real Tandem `tandem.network/1` in-app transport for Android (Y1 / Y3 / T1-T6 / TN09 / TN10).
 * Implements:
 * - Authoritative Tandem directory HTTP RPC (`/v1/issuer`, `/v1/directory/op`)
 * - Encrypted `service-v1` stream open handshake (Ed25519 caller/target signatures + X25519 ephemeral kx)
 * - TDL1/TDP2 XChaCha20-Poly1305 authenticated frame transport over Direct TCP (4-byte LE) or Tandem TCP relay
 * - Yuri HTTP-over-Stream binary framing (`packages/gateway/src/domains/swarm/network/framing.ts`)
 * Strictly zero VPN / zero TUN / zero system proxy configuration.
 */
public final class SwarmStreamTransport {
    public static final Set<String> ALLOWED_SERVICES = Set.of(
        "catalog", "session", "workspace", "fleet", "config", "plugin",
        "provider", "usage", "worker", "folio", "desktop", "clipboard",
        "knowledge", "remote-desktop",
        "swarm.automation.source", "swarm.automation.worker"
    );
    public static final Set<String> ALLOWED_METHODS = Set.of("GET", "POST", "PUT", "DELETE", "PATCH", "HEAD");
    public static final Set<String> FORBIDDEN_HEADERS = Set.of(
        "authorization", "host", "connection", "keep-alive", "proxy-authenticate",
        "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade",
        "content-length", "x-tandem-principal", "x-yuri-caller-principal",
        "x-yuri-principal", "x-yuri-verified-principal", "x-yuri-identity"
    );
    public static final int MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
    public static final int MAX_FRAME_PAYLOAD_BYTES = 4 * 1024 * 1024;
    public static final int MAX_CHUNK_BYTES = 60_000;
    private static final int CONNECT_TIMEOUT_MS = 5000;

    private static final int HTTP_FRAME_VERSION = 1;
    private static final int HTTP_REQ_HEAD = 1;
    private static final int HTTP_REQ_BODY = 2;
    private static final int HTTP_REQ_END = 3;
    private static final int HTTP_RES_HEAD = 4;
    private static final int HTTP_RES_BODY = 5;
    private static final int HTTP_RES_END = 6;
    private static final int HTTP_ERR = 7;

    private SwarmStreamTransport() {}

    public static final class SwarmException extends Exception {
        public final String code;

        public SwarmException(String code, String message) {
            super(code + ": " + message);
            this.code = code;
        }
    }

    public static final class Principal {
        public final String issuerId;
        public final String accountId;
        public final String networkId;
        public final String appId;
        public final String deviceId;
        public final String instanceId;

        public Principal(String issuerId, String accountId, String networkId, String appId, String deviceId, String instanceId) {
            this.issuerId = issuerId;
            this.accountId = accountId;
            this.networkId = networkId;
            this.appId = appId;
            this.deviceId = deviceId;
            this.instanceId = instanceId;
        }

        public Map<String, Object> toMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("issuerId", issuerId);
            m.put("accountId", accountId);
            m.put("networkId", networkId);
            m.put("appId", appId);
            m.put("deviceId", deviceId);
            m.put("instanceId", instanceId);
            return m;
        }
    }

    public static final class OfferKey {
        public final String issuerId;
        public final String accountId;
        public final String networkId;
        public final String appId;
        public final String deviceId;
        public final String instanceId;
        public final String service;
        public final String offerId;

        public OfferKey(String issuerId, String accountId, String networkId, String appId,
                        String deviceId, String instanceId, String service, String offerId) {
            this.issuerId = issuerId;
            this.accountId = accountId;
            this.networkId = networkId;
            this.appId = appId;
            this.deviceId = deviceId;
            this.instanceId = instanceId;
            this.service = service;
            this.offerId = offerId;
        }

        public String canonical() {
            return issuerId + "|" + accountId + "|" + networkId + "|" + appId + "|"
                + deviceId + "|" + instanceId + "|" + service + "|" + offerId;
        }

        public Map<String, Object> toMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("issuerId", issuerId);
            m.put("accountId", accountId);
            m.put("networkId", networkId);
            m.put("appId", appId);
            m.put("deviceId", deviceId);
            m.put("instanceId", instanceId);
            m.put("service", service);
            m.put("offerId", offerId);
            return m;
        }
    }

    static final class Traffic {
        final String epoch = java.util.UUID.randomUUID().toString();
        final java.util.concurrent.atomic.AtomicLong sent = new java.util.concurrent.atomic.AtomicLong();
        final java.util.concurrent.atomic.AtomicLong received = new java.util.concurrent.atomic.AtomicLong();
    }

    public static final class ServiceRequestSpec {
        TandemTransit.Route transit;
        Traffic traffic;
        public final Principal caller;
        public final byte[] deviceSeed;
        public final String callerGrant;
        public final OfferKey offerKey;
        public final int generation;
        public final String revision;
        public final String routePath;
        public final String endpoint;
        public final String method;
        public final String requestPath;
        public final Map<String, String> headers;
        public final byte[] body;

        public ServiceRequestSpec(Principal caller, byte[] deviceSeed, String callerGrant,
                                  OfferKey offerKey, int generation, String revision,
                                  String routePath, String endpoint, String method, String requestPath,
                                  Map<String, String> headers, byte[] body) {
            this.caller = caller;
            this.deviceSeed = deviceSeed;
            this.callerGrant = callerGrant;
            this.offerKey = offerKey;
            this.generation = generation;
            this.revision = revision;
            this.routePath = routePath;
            this.endpoint = endpoint;
            this.method = method;
            this.requestPath = requestPath;
            this.headers = headers;
            this.body = body;
        }
    }

    public static final class ResponseValue {
        public final int status;
        public final Map<String, String> headers;
        public final byte[] bodyData;
        public final int handshakeMs;
        public final int appBytesTx;
        public final int appBytesRx;
        public final int wireBytesTx;
        public final int wireBytesRx;

        public ResponseValue(int status, Map<String, String> headers, byte[] bodyData,
                             int handshakeMs, int appBytesTx, int appBytesRx, int wireBytesTx, int wireBytesRx) {
            this.status = status;
            this.headers = headers;
            this.bodyData = bodyData;
            this.handshakeMs = handshakeMs;
            this.appBytesTx = appBytesTx;
            this.appBytesRx = appBytesRx;
            this.wireBytesTx = wireBytesTx;
            this.wireBytesRx = wireBytesRx;
        }
    }

    public interface SseListener {
        void onReady();
        void onEvent(String eventType, Map<String, Object> data);
    }

    // ---- Validation ----

    private static boolean hasControl(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < 0x20 || c == 0x7f) return true;
        }
        return false;
    }

    public static void validateServiceRequest(ServiceRequestSpec spec) throws SwarmException {
        if (spec.offerKey == null || !ALLOWED_SERVICES.contains(spec.offerKey.service)) {
            throw new SwarmException("denied", "Service not allowed");
        }
        if (spec.method == null || !ALLOWED_METHODS.contains(spec.method)) {
            throw new SwarmException("denied", "Method not allowed: " + spec.method);
        }
        String p = spec.requestPath;
        if (p == null || !p.startsWith("/") || p.startsWith("//") || p.contains("\\") || hasControl(p)) {
            throw new SwarmException("denied", "Invalid request path");
        }
        String lower = p.toLowerCase(Locale.ROOT);
        if (lower.contains("/../") || lower.endsWith("/..") || lower.contains("%2e%2e") || lower.contains("%252e")) {
            throw new SwarmException("denied", "Path traversal rejected");
        }
        for (Map.Entry<String, String> entry : spec.headers.entrySet()) {
            String k = entry.getKey();
            String v = entry.getValue();
            if (k == null || v == null || FORBIDDEN_HEADERS.contains(k.toLowerCase(Locale.ROOT)) || hasControl(k) || hasControl(v)) {
                throw new SwarmException("denied", "Header not allowed: " + k);
            }
        }
        if (spec.callerGrant == null || spec.callerGrant.isEmpty()) {
            throw new SwarmException("denied", "Missing Tandem app grant");
        }
        if (!spec.offerKey.issuerId.equals(spec.caller.issuerId)
            || !spec.offerKey.accountId.equals(spec.caller.accountId)
            || !spec.offerKey.networkId.equals(spec.caller.networkId)
            || !spec.offerKey.appId.equals(spec.caller.appId)) {
            throw new SwarmException("denied", "Cross-tenant or cross-app target rejected");
        }
    }

    // ---- Tandem Directory HTTP API ----

    public static String deriveRelayUrl(String directoryUrl) {
        String trimmed = directoryUrl.endsWith("/") ? directoryUrl.substring(0, directoryUrl.length() - 1) : directoryUrl;
        if (trimmed.startsWith("https://")) return "wss://" + trimmed.substring(8) + "/v1/relay/service-v1";
        if (trimmed.startsWith("http://")) return "ws://" + trimmed.substring(7) + "/v1/relay/service-v1";
        return trimmed + "/v1/relay/service-v1";
    }

    public static String deriveEventsUrl(String directoryUrl) {
        if (directoryUrl == null || directoryUrl.isEmpty()) return "";
        String trimmed = directoryUrl.endsWith("/") ? directoryUrl.substring(0, directoryUrl.length() - 1) : directoryUrl;
        if (trimmed.startsWith("https://")) return "wss://" + trimmed.substring(8) + "/v1/events";
        if (trimmed.startsWith("http://")) return "ws://" + trimmed.substring(7) + "/v1/events";
        return trimmed + "/v1/events";
    }

    public static Map<String, Object> fetchIssuerInfo(String directoryUrl) throws SwarmException {
        String base = directoryUrl.endsWith("/") ? directoryUrl.substring(0, directoryUrl.length() - 1) : directoryUrl;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) URI.create(base + "/v1/issuer").toURL().openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(10_000);
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                throw new SwarmException("unavailable", "Directory issuer HTTP " + status);
            }
            byte[] body = readAll(conn.getInputStream(), 1024 * 1024);
            Object parsed = RuntimeBridgeJson.parse(new String(body, StandardCharsets.UTF_8));
            Map<String, Object> obj = RuntimeBridgeJson.object(parsed);
            if (obj == null) throw new SwarmException("unavailable", "Invalid issuer JSON");
            return obj;
        } catch (SwarmException e) {
            throw e;
        } catch (Exception e) {
            throw new SwarmException("unavailable", "Directory unreachable: " + e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static byte[] buildWsAuthFrame(
        String role,
        Principal principal,
        byte[] deviceSeed,
        String appGrant,
        String sessionId,
        String targetDeviceId,
        String targetInstanceId
    ) {
        long ts = System.currentTimeMillis();
        String nonce = TandemCrypto.randomHex(16);
        String sid = sessionId == null ? "" : sessionId;
        String tDev = targetDeviceId == null ? "" : targetDeviceId;
        String tInst = targetInstanceId == null ? "" : targetInstanceId;
        String canonical = "Tandem/ws-auth/v1|" + role + "|" + principal.issuerId + "|" + principal.accountId + "|"
            + principal.networkId + "|" + principal.appId + "|" + principal.deviceId + "|" + principal.instanceId + "|"
            + sid + "|" + tDev + "|" + tInst + "|" + ts + "|" + nonce;
        String sigHex = TandemCrypto.signHex(deviceSeed, canonical);
        Map<String, Object> frame = new LinkedHashMap<>();
        frame.put("type", "auth");
        frame.put("v", 1);
        frame.put("role", role);
        frame.put("issuerId", principal.issuerId);
        frame.put("accountId", principal.accountId);
        frame.put("networkId", principal.networkId);
        frame.put("appId", principal.appId);
        frame.put("deviceId", principal.deviceId);
        frame.put("instanceId", principal.instanceId);
        frame.put("appGrant", appGrant);
        frame.put("sessionId", sid);
        frame.put("targetDeviceId", tDev);
        frame.put("targetInstanceId", tInst);
        frame.put("timestamp", ts);
        frame.put("nonce", nonce);
        frame.put("sigHex", sigHex);
        try {
            return RuntimeBridgeJson.stringify(frame).getBytes(StandardCharsets.UTF_8);
        } catch (RuntimeBridgeFailure e) {
            throw new IllegalStateException(e);
        }
    }

    public static Map<String, Object> postDirectoryOp(
        String directoryUrl,
        String issuerId,
        String deviceId,
        byte[] deviceSeed,
        Map<String, Object> payload
    ) throws SwarmException {
        String base = directoryUrl.endsWith("/") ? directoryUrl.substring(0, directoryUrl.length() - 1) : directoryUrl;
        HttpURLConnection conn = null;
        try {
            byte[] reqBytes = RuntimeBridgeJson.stringify(payload).getBytes(StandardCharsets.UTF_8);
            String ts = String.valueOf(System.currentTimeMillis());
            String nonce = TandemCrypto.randomHex(16);
            String bodyHash = TandemCrypto.sha256Hex(reqBytes);
            String canonical = "Tandem/http-auth/v1|POST|/v1/directory/op|" + issuerId + "|" + deviceId + "|" + ts + "|" + nonce + "|" + bodyHash;
            String sigHex = TandemCrypto.signHex(deviceSeed, canonical);

            conn = (HttpURLConnection) URI.create(base + "/v1/directory/op").toURL().openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(15_000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("X-Tandem-Auth-Version", "1");
            conn.setRequestProperty("X-Tandem-Device-Id", deviceId);
            conn.setRequestProperty("X-Tandem-Timestamp", ts);
            conn.setRequestProperty("X-Tandem-Nonce", nonce);
            conn.setRequestProperty("X-Tandem-Signature", sigHex);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(reqBytes);
            }
            int status = conn.getResponseCode();
            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            byte[] body = stream != null ? readAll(stream, 4 * 1024 * 1024) : new byte[0];
            if (status == 409 && body.length > 0) {
                try {
                    Map<String, Object> conflict = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(body, StandardCharsets.UTF_8)));
                    if (conflict != null && RuntimeBridgeJson.string(conflict.get("error")) != null) {
                        return conflict;
                    }
                } catch (Exception ignored) {}
            }
            if (status == 401 || status == 403) {
                throw new SwarmException("denied", "Directory auth HTTP " + status);
            }
            if (status < 200 || status >= 300) {
                throw new SwarmException("unavailable", "Directory HTTP " + status);
            }
            Object parsed = RuntimeBridgeJson.parse(new String(body, StandardCharsets.UTF_8));
            Map<String, Object> obj = RuntimeBridgeJson.object(parsed);
            if (obj == null) throw new SwarmException("unavailable", "Malformed directory response");
            return obj;
        } catch (SwarmException e) {
            throw e;
        } catch (Exception e) {
            throw new SwarmException("unavailable", "Directory request failed: " + e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // ---- Framed Leg Abstraction (Tandem TCP) ----

    private interface FramedLeg extends AutoCloseable {
        void sendFrame(byte[] frame) throws IOException;
        byte[] receiveFrame() throws IOException;
        @Override void close();
    }

    private static final class TcpFramedLeg implements FramedLeg {
        private TandemTransit.Admission admission;
        private final Socket socket;
        private final InputStream in;
        private final OutputStream out;
        private final TandemCrypto.RecordDecoder decoder = new TandemCrypto.RecordDecoder(false);
        private final byte[] incoming = new byte[65536];
        private int offset, limit;

        TcpFramedLeg(Socket socket) throws IOException {
            this.socket = socket;
            this.in = socket.getInputStream();
            this.out = socket.getOutputStream();
        }

        @Override
        public synchronized void sendFrame(byte[] frame) throws IOException {
            out.write(TandemCrypto.encodeRecord(false, 0, 0, frame));
            out.flush();
        }

        @Override
        public byte[] receiveFrame() throws IOException {
            while (true) {
                if (offset == limit) {
                    limit = in.read(incoming);
                    offset = 0;
                    if (limit < 0) { decoder.finish(); return null; }
                    if (limit == 0) continue;
                }
                byte[] record = decoder.next(incoming, offset, limit - offset);
                offset += decoder.consumed();
                if (record != null) return record;
            }
        }

        @Override
        public void close() {
            try { socket.close(); } catch (Exception ignored) {}
        }
    }

    private static Socket connectSocket(String host, int port) throws SwarmException {
        Socket socket = new Socket();
        try {
            socket.connect(new InetSocketAddress(host, port), CONNECT_TIMEOUT_MS);
            socket.setTcpNoDelay(true);
            return socket;
        } catch (IOException e) {
            try { socket.close(); } catch (IOException ignored) {}
            throw new SwarmException("transportFailedBeforeDispatch", e.getMessage() == null ? "connect failed" : e.getMessage());
        }
    }

    private static String[] parseHostPort(String endpoint) throws SwarmException {
        String addr = endpoint == null ? "" : endpoint.trim();
        if (addr.startsWith("http://") || addr.startsWith("https://") || addr.startsWith("tcp://")) {
            URI u = URI.create(addr);
            if (u.getHost() != null && u.getPort() > 0) {
                return new String[]{u.getHost(), String.valueOf(u.getPort())};
            }
        }
        if (addr.startsWith("[")) {
            int close = addr.indexOf(']');
            if (close > 1 && close + 2 < addr.length() && addr.charAt(close + 1) == ':') {
                return new String[]{addr.substring(1, close), addr.substring(close + 2)};
            }
        }
        int colon = addr.lastIndexOf(':');
        if (colon > 0 && colon + 1 < addr.length()) {
            return new String[]{addr.substring(0, colon), addr.substring(colon + 1)};
        }
        throw new SwarmException("transportFailedBeforeDispatch", "Invalid direct endpoint: " + endpoint);
    }

    private static void attachSocket(Socket[] slot, Socket socket, AtomicBoolean cancelled) throws SwarmException {
        if (slot == null) return;
        synchronized (slot) {
            if (cancelled != null && cancelled.get()) {
                try { socket.close(); } catch (IOException ignored) {}
                throw new SwarmException("cancelled", "Swarm stream retired");
            }
            slot[0] = socket;
        }
    }

    private static FramedLeg dialLeg(ServiceRequestSpec spec, Socket[] socketSlot, AtomicBoolean cancelled) throws SwarmException {
        if (cancelled != null && cancelled.get()) throw new SwarmException("cancelled", "Swarm stream retired");
        if ("relay".equals(spec.routePath)) {
            Map<String, Object> payload = spec.caller.toMap();
            payload.put("op", "open_link");
            payload.put("appGrant", spec.callerGrant);
            payload.put("targetDeviceId", spec.offerKey.deviceId);
            payload.put("targetInstanceId", spec.offerKey.instanceId);
            if (spec.transit != null) {
                try {
                    return spec.transit.open(candidate -> dialTransit(spec, candidate, payload, socketSlot, cancelled));
                } catch (Exception error) {
                    if (error instanceof SwarmException e) throw e;
                    throw new SwarmException(error instanceof TandemTransit.Unavailable ? "transportFailedBeforeDispatch" : "denied", "Tandem admission failed");
                }
            }
            Map<String, Object> match = postDirectoryOp(spec.endpoint, spec.caller.issuerId, spec.caller.deviceId, spec.deviceSeed, payload);
            if (!Boolean.TRUE.equals(match.get("ok")) || !(match.get("port") instanceof Number port) || port.intValue() <= 0 || port.intValue() > 65535) {
                throw new SwarmException("denied".equals(match.get("error")) ? "denied" : "unavailable", "Link unavailable");
            }
            if (cancelled != null && cancelled.get()) throw new SwarmException("cancelled", "Swarm stream retired");
            Socket socket = connectSocket(URI.create(spec.endpoint).getHost(), port.intValue());
            attachSocket(socketSlot, socket, cancelled);
            try {
                socket.setSoTimeout(CONNECT_TIMEOUT_MS);
                TcpFramedLeg leg = new TcpFramedLeg(socket);
                byte[] challenge = new byte[32];
                readFully(leg.in, challenge, 0, challenge.length);
                leg.sendFrame(TandemCrypto.serviceJoin(spec.deviceSeed, spec.offerKey.deviceId, challenge, match));
                if (leg.in.read() != '2') throw new IOException("Link match rejected");
                socket.setSoTimeout(0);
                return leg;
            } catch (Exception error) {
                try { socket.close(); } catch (IOException ignored) {}
                throw new SwarmException("transportFailedBeforeDispatch", "Link admission failed");
            }
        }

        // Direct TCP (local / lan / ipv6): ordinary app socket, ZERO VPN / ZERO TUN
        String[] hp = parseHostPort(spec.endpoint);
        int port;
        try {
            port = Integer.parseInt(hp[1]);
        } catch (NumberFormatException e) {
            throw new SwarmException("transportFailedBeforeDispatch", "Invalid direct port");
        }
        Socket socket = connectSocket(hp[0], port);
        attachSocket(socketSlot, socket, cancelled);
        try {
            return new TcpFramedLeg(socket);
        } catch (IOException e) {
            try { socket.close(); } catch (Exception ignored) {}
            throw new SwarmException("transportFailedBeforeDispatch", "Direct stream init failed: " + e.getMessage());
        }
    }

    private static TcpFramedLeg dialTransit(ServiceRequestSpec spec, TandemTransit.Route candidate,
            Map<String,Object> payload, Socket[] socketSlot, AtomicBoolean cancelled) throws Exception {
        if (cancelled != null && cancelled.get()) throw new SwarmException("cancelled", "Swarm stream retired");
        candidate.prepareOpen(payload);
        var response = postDirectoryOp(spec.endpoint, spec.caller.issuerId, spec.caller.deviceId, spec.deviceSeed, payload);
        var admission = candidate.admit(response);
        if (cancelled != null && cancelled.get()) throw new SwarmException("cancelled", "Swarm stream retired");
        Socket socket = null;
        boolean ready = false;
        try {
            socket = connectSocket(admission.host, admission.port);
            attachSocket(socketSlot, socket, cancelled);
            socket.setSoTimeout(admission.timeout(CONNECT_TIMEOUT_MS));
            TcpFramedLeg leg = new TcpFramedLeg(socket);
            leg.sendFrame(admission.attach);
            admission.accept(leg.receiveFrame());
            admission.check();
            if (cancelled != null && cancelled.get()) throw new SwarmException("cancelled", "Swarm stream retired");
            leg.admission = admission;
            ready = true;
            return leg;
        } catch (SwarmException error) {
            if ("transportFailedBeforeDispatch".equals(error.code)) throw new TandemTransit.Unavailable();
            throw error;
        } catch (IOException error) {
            if (cancelled != null && cancelled.get()) throw new SwarmException("cancelled", "Swarm stream retired");
            throw new TandemTransit.Unavailable();
        } finally {
            if (!ready && socket != null) try { socket.close(); } catch (IOException ignored) {}
        }
    }

    // ---- Handshake (`service-v1`) ----

    private static final class EstablishedStream {
        final FramedLeg leg;
        final String streamId;
        final byte[] rxKey;
        final byte[] txKey;
        final int handshakeMs;

        EstablishedStream(FramedLeg leg, String streamId, byte[] rxKey, byte[] txKey, int handshakeMs) {
            this.leg = leg;
            this.streamId = streamId;
            this.rxKey = rxKey;
            this.txKey = txKey;
            this.handshakeMs = handshakeMs;
        }
    }

    private static EstablishedStream establishEncryptedStream(ServiceRequestSpec spec, Socket[] socketSlot) throws SwarmException {
        return establishEncryptedStream(spec, socketSlot, null);
    }

    private static EstablishedStream establishEncryptedStream(ServiceRequestSpec spec, Socket[] socketSlot, AtomicBoolean cancelled) throws SwarmException {
        long start = System.currentTimeMillis();
        String openId = "open-" + start + "-" + TandemCrypto.randomHex(4);
        String streamId = "str-" + openId;
        FramedLeg leg = dialLeg(spec, socketSlot, cancelled);
        try {
            TandemCrypto.EphemeralPair eph = TandemCrypto.generateEphemeral();
            String purpose = "yuri." + spec.offerKey.service;
            String canonical = spec.offerKey.canonical();
            String signBody = "Tandem/service-v1|" + openId + "|" + streamId + "|" + canonical
                + "|" + spec.generation + "|" + spec.revision + "|" + purpose + "|" + eph.pkHex();
            String sigHex = TandemCrypto.signHex(spec.deviceSeed, signBody);

            // Send `open` handshake with ZERO business payload!
            Map<String, Object> hello = new LinkedHashMap<>();
            hello.put("v", 1);
            hello.put("scope", "service-v1");
            hello.put("mode", "open");
            hello.put("openId", openId);
            hello.put("streamId", streamId);
            hello.put("offerKey", spec.offerKey.toMap());
            hello.put("generation", spec.generation);
            hello.put("revision", spec.revision);
            hello.put("purpose", purpose);
            hello.put("callerGrant", spec.callerGrant);
            hello.put("caller", spec.caller.toMap());
            hello.put("ephPkHex", eph.pkHex());
            hello.put("sigHex", sigHex);
            String encoded = RuntimeBridgeJson.stringify(hello);
            var admission = leg instanceof TcpFramedLeg tcp ? tcp.admission : null;
            byte[] helloBytes = admission == null ? encoded.getBytes(StandardCharsets.UTF_8) : admission.sealHello(encoded);
            try {
                leg.sendFrame(helloBytes);
            } catch (IOException e) {
                throw new SwarmException("transportFailedBeforeDispatch", "Handshake send failed: " + e.getMessage());
            }

            byte[] replyBytes;
            try {
                replyBytes = leg.receiveFrame();
            } catch (IOException e) {
                throw new SwarmException("transportFailedBeforeDispatch", "Closed before ready: " + e.getMessage());
            }
            if (replyBytes == null) {
                throw new SwarmException("transportFailedBeforeDispatch", "Closed before ready");
            }
            Map<String, Object> reply = RuntimeBridgeJson.object(
                RuntimeBridgeJson.parse(new String(replyBytes, StandardCharsets.UTF_8))
            );
            if (reply == null) {
                throw new SwarmException("transportFailedBeforeDispatch", "Malformed handshake reply");
            }
            if (!Boolean.TRUE.equals(reply.get("ok"))) {
                String code = RuntimeBridgeJson.string(reply.get("code"));
                String reason = RuntimeBridgeJson.string(reply.get("reason"));
                throw new SwarmException(code != null ? code : "denied", "Target rejected open: " + (reason != null ? reason : code));
            }
            String peerEphPkHex = RuntimeBridgeJson.string(reply.get("ephPkHex"));
            String peerSigHex = RuntimeBridgeJson.string(reply.get("sigHex"));
            if (peerEphPkHex == null || peerSigHex == null) {
                throw new SwarmException("denied", "Missing peer ephemeral key or signature");
            }
            String replyBody = "Tandem/service-v1/ready|" + openId + "|" + streamId + "|" + canonical
                + "|" + spec.generation + "|" + spec.revision + "|" + eph.pkHex() + "|" + peerEphPkHex;
            if (!TandemCrypto.verifyHex(spec.offerKey.deviceId, replyBody, peerSigHex)) {
                throw new SwarmException("denied", "Target ready signature verification failed");
            }
            TandemCrypto.SessionKeys kx = TandemCrypto.deriveClientSessionKeys(eph, peerEphPkHex);
            if (admission != null) {
                admission.check();
                ((TcpFramedLeg) leg).socket.setSoTimeout(0);
            }
            int ms = (int) Math.max(0L, System.currentTimeMillis() - start);
            return new EstablishedStream(leg, streamId, kx.rxKey, kx.txKey, ms);
        } catch (SwarmException e) {
            leg.close();
            throw e;
        } catch (Exception e) {
            leg.close();
            throw new SwarmException("transportFailedBeforeDispatch", e.getMessage() == null ? "handshake failed" : e.getMessage());
        }
    }

    // ---- Yuri HTTP-over-Stream Framing (framing.ts) ----

    private static byte[] encodeHttpFrame(int type, int seq, byte[] payload) {
        byte[] body = payload == null ? new byte[0] : payload;
        return TandemCrypto.encodeRecord(true, type, seq, payload);
    }

    static final class DecodedHttpFrame {
        final int type;
        final byte[] payload;

        DecodedHttpFrame(int type, byte[] payload) {
            this.type = type;
            this.payload = payload;
        }
    }

    static final class EncryptedHttpStreamReader {
        private final FramedLeg leg;
        private final byte[] rxKey;
        private byte[] stash = new byte[0];
        private int stashPos = 0;
        private boolean remoteFin = false;
        private final TandemCrypto.RecordDecoder decoder = new TandemCrypto.RecordDecoder(true);
        private long expectedWireSeq = 1;
        int wireBytesRx = 0;
        int appBytesRx = 0;

        private final Traffic traffic;
        EncryptedHttpStreamReader(FramedLeg leg, byte[] rxKey, Traffic traffic) {
            this.traffic = traffic;
            this.leg = leg;
            this.rxKey = rxKey;
        }

        private int available() { return stash.length - stashPos; }

        private boolean pullChunk() throws SwarmException {
            while (!remoteFin) {
                byte[] wire;
                try {
                    wire = leg.receiveFrame();
                } catch (IOException e) {
                    throw new SwarmException("delivery_unknown", "Read failed: " + e.getMessage());
                }
                if (wire == null) {
                    remoteFin = true;
                    return false;
                }
                wireBytesRx += wire.length;
                TandemCrypto.DecryptedFrame fr = TandemCrypto.openTdl1Frame(rxKey, wire);
                if (fr.streamId != 1 || fr.seq != expectedWireSeq++) {
                    throw new SwarmException("delivery_unknown", "Invalid stream sequence");
                }
                if (fr.kind == TandemCrypto.TDP2_DATA) {
                    if (fr.payload.length > 0) {
                        appBytesRx += fr.payload.length;
                        if (traffic != null) traffic.received.addAndGet(fr.payload.length);
                        stash = fr.payload;
                        stashPos = 0;
                        return true;
                    }
                } else if (fr.kind == TandemCrypto.TDP2_FIN) {
                    remoteFin = true;
                    return false;
                } else if (fr.kind == TandemCrypto.TDP2_RESET) {
                    remoteFin = true;
                    String reason = new String(fr.payload, StandardCharsets.UTF_8);
                    if ("revoked".equals(reason)) {
                        throw new SwarmException("revoked", "Stream reset: revoked");
                    }
                    throw new SwarmException("delivery_unknown", "Stream reset: " + reason);
                }
            }
            return false;
        }

        void close() { leg.close(); }

        DecodedHttpFrame nextFrame() throws SwarmException {
            try {
                while (true) {
                    if (available() == 0 && !pullChunk()) { decoder.finish(); return null; }
                    byte[] payload = decoder.next(stash, stashPos, available());
                    stashPos += decoder.consumed();
                    if (payload != null) return new DecodedHttpFrame(decoder.kind(), payload);
                }
            } catch (IOException error) {
                throw new SwarmException("delivery_unknown", error.getMessage());
            }
        }
    }

    static EncryptedHttpStreamReader openResponseStream(ServiceRequestSpec spec, Socket[] socketSlot) throws SwarmException {
        validateServiceRequest(spec);
        EstablishedStream stream = establishEncryptedStream(spec, socketSlot);
        try {
            dispatchHttpRequest(stream, spec);
            return new EncryptedHttpStreamReader(stream.leg, stream.rxKey, spec.traffic);
        } catch (SwarmException | RuntimeException error) { stream.leg.close(); throw error; }
    }

    private static int[] dispatchHttpRequest(EstablishedStream stream, ServiceRequestSpec spec) throws SwarmException {
        List<List<String>> headerTuples = new ArrayList<>();
        boolean hasContentType = false;
        for (Map.Entry<String, String> e : spec.headers.entrySet()) {
            if ("content-type".equalsIgnoreCase(e.getKey())) hasContentType = true;
            headerTuples.add(List.of(e.getKey(), e.getValue()));
        }
        if (spec.body != null && !hasContentType) {
            headerTuples.add(List.of("content-type", "application/json"));
        }
        Map<String, Object> reqHead = new LinkedHashMap<>();
        reqHead.put("method", spec.method);
        reqHead.put("path", spec.requestPath);
        reqHead.put("headers", headerTuples);
        byte[] headPayload;
        try {
            headPayload = RuntimeBridgeJson.stringify(reqHead).getBytes(StandardCharsets.UTF_8);
        } catch (RuntimeBridgeFailure e) {
            throw new SwarmException("internal", "Failed to serialize REQ_HEAD: " + e.getMessage());
        }

        long[] txSeq = new long[]{1L};
        int[] stats = new int[]{0, 0}; // [appBytesTx, wireBytesTx]
        int httpSeq = 0;

        try {
            sendEncryptedBytes(stream.leg, stream.txKey, txSeq, encodeHttpFrame(HTTP_REQ_HEAD, httpSeq++, headPayload), stats, spec.traffic);
            if (spec.body != null && spec.body.length > 0) {
                int off = 0;
                while (off < spec.body.length) {
                    int end = Math.min(off + MAX_CHUNK_BYTES, spec.body.length);
                    byte[] chunk = Arrays.copyOfRange(spec.body, off, end);
                    sendEncryptedBytes(stream.leg, stream.txKey, txSeq, encodeHttpFrame(HTTP_REQ_BODY, httpSeq++, chunk), stats, spec.traffic);
                    off = end;
                }
            }
            sendEncryptedBytes(stream.leg, stream.txKey, txSeq, encodeHttpFrame(HTTP_REQ_END, httpSeq, new byte[0]), stats, spec.traffic);
            byte[] finWire = TandemCrypto.sealTdl1Frame(stream.txKey, TandemCrypto.TDP2_FIN, 1, txSeq[0]++, new byte[0]);
            stats[1] += finWire.length;
            stream.leg.sendFrame(finWire);
            return stats;
        } catch (IOException e) {
            throw new SwarmException("delivery_unknown", "Encrypted write failed: " + e.getMessage());
        }
    }

    private static void sendEncryptedBytes(FramedLeg leg, byte[] txKey, long[] txSeq, byte[] data, int[] stats, Traffic traffic) throws SwarmException, IOException {
        int off = 0;
        while (off < data.length) {
            int end = Math.min(off + MAX_CHUNK_BYTES, data.length);
            byte[] slice = Arrays.copyOfRange(data, off, end);
            byte[] wire = TandemCrypto.sealTdl1Frame(txKey, TandemCrypto.TDP2_DATA, 1, txSeq[0]++, slice);
            stats[0] += slice.length;
            stats[1] += wire.length;
            leg.sendFrame(wire);
            if (traffic != null) traffic.sent.addAndGet(slice.length);
            off = end;
        }
    }

    private static Map<String, String> parseResponseHeaders(Map<String, Object> headObj) {
        Map<String, String> out = new LinkedHashMap<>();
        Object raw = headObj.get("headers");
        if (raw instanceof List<?> list) {
            for (Object item : list) {
                if (item instanceof List<?> pair && pair.size() >= 2) {
                    String k = RuntimeBridgeJson.string(pair.get(0));
                    String v = RuntimeBridgeJson.string(pair.get(1));
                    if (k != null && v != null) out.put(k.toLowerCase(Locale.ROOT), v);
                }
            }
        }
        return out;
    }

    private static SwarmException parseErrorFrame(byte[] payload) {
        try {
            Map<String, Object> obj = RuntimeBridgeJson.object(
                RuntimeBridgeJson.parse(new String(payload, StandardCharsets.UTF_8))
            );
            if (obj != null) {
                String code = RuntimeBridgeJson.string(obj.get("code"));
                String msg = RuntimeBridgeJson.string(obj.get("message"));
                return new SwarmException(code != null ? code : "delivery_unknown", msg != null ? msg : "Remote stream error");
            }
        } catch (Exception ignored) {}
        return new SwarmException("delivery_unknown", "Remote stream error");
    }

    // ---- Public Encrypted Service Request & Streaming SSE ----

    public static ResponseValue performServiceRequest(ServiceRequestSpec spec) throws SwarmException {
        validateServiceRequest(spec);
        EstablishedStream stream = establishEncryptedStream(spec, null);
        try {
            int[] txStats = dispatchHttpRequest(stream, spec);
            EncryptedHttpStreamReader reader = new EncryptedHttpStreamReader(stream.leg, stream.rxKey, spec.traffic);
            DecodedHttpFrame first = reader.nextFrame();
            if (first == null) {
                throw new SwarmException("delivery_unknown", "Stream closed before response headers");
            }
            if (first.type == HTTP_ERR) throw parseErrorFrame(first.payload);
            if (first.type != HTTP_RES_HEAD) {
                throw new SwarmException("delivery_unknown", "Expected RES_HEAD frame");
            }
            Map<String, Object> headObj = RuntimeBridgeJson.object(
                RuntimeBridgeJson.parse(new String(first.payload, StandardCharsets.UTF_8))
            );
            if (headObj == null) throw new SwarmException("delivery_unknown", "Malformed RES_HEAD");
            int status = headObj.get("status") instanceof Number n ? n.intValue() : 500;
            Map<String, String> headers = parseResponseHeaders(headObj);
            ByteArrayOutputStream bodyOut = new ByteArrayOutputStream();
            if (status != 204 && status != 304) {
                DecodedHttpFrame fr;
                while ((fr = reader.nextFrame()) != null) {
                    if (fr.type == HTTP_RES_BODY) {
                        if (bodyOut.size() + fr.payload.length > MAX_RESPONSE_BYTES) {
                            throw new SwarmException("delivery_unknown", "Response exceeded size limit");
                        }
                        bodyOut.write(fr.payload);
                    } else if (fr.type == HTTP_RES_END) {
                        break;
                    } else if (fr.type == HTTP_ERR) {
                        throw parseErrorFrame(fr.payload);
                    }
                }
            }
            return new ResponseValue(
                status, headers, bodyOut.toByteArray(),
                stream.handshakeMs, txStats[0], reader.appBytesRx, txStats[1], reader.wireBytesRx
            );
        } catch (SwarmException e) {
            throw e;
        } catch (Exception e) {
            throw new SwarmException("delivery_unknown", e.getMessage() == null ? "stream failed" : e.getMessage());
        } finally {
            stream.leg.close();
        }
    }

    public static void openServiceStream(ServiceRequestSpec spec, AtomicBoolean cancelled, Socket[] socketSlot, SseListener listener) throws SwarmException {
        validateServiceRequest(spec);
        EstablishedStream stream = establishEncryptedStream(spec, socketSlot, cancelled);
        try {
            if (cancelled.get()) throw new SwarmException("cancelled", "Swarm stream retired");
            dispatchHttpRequest(stream, spec);
            EncryptedHttpStreamReader reader = new EncryptedHttpStreamReader(stream.leg, stream.rxKey, spec.traffic);
            DecodedHttpFrame first = reader.nextFrame();
            if (first == null) throw new SwarmException("delivery_unknown", "Stream closed before SSE headers");
            if (first.type == HTTP_ERR) throw parseErrorFrame(first.payload);
            if (first.type != HTTP_RES_HEAD) throw new SwarmException("delivery_unknown", "Expected RES_HEAD for SSE");
            Map<String, Object> headObj = RuntimeBridgeJson.object(
                RuntimeBridgeJson.parse(new String(first.payload, StandardCharsets.UTF_8))
            );
            int status = headObj != null && headObj.get("status") instanceof Number n ? n.intValue() : 500;
            if (status == 401 || status == 403) throw new SwarmException("denied", "SSE HTTP " + status);
            if (status == 410) throw new SwarmException("revoked", "SSE HTTP 410");
            if (status < 200 || status >= 300) throw new SwarmException("unavailable", "SSE HTTP " + status);

            listener.onReady();

            StringBuilder sseBuf = new StringBuilder();
            String currentEvent = "message";
            String currentEventId = null;
            List<String> dataLines = new ArrayList<>();
            DecodedHttpFrame fr;
            while (!cancelled.get() && (fr = reader.nextFrame()) != null) {
                if (fr.type == HTTP_RES_BODY) {
                    sseBuf.append(new String(fr.payload, StandardCharsets.UTF_8));
                    int nl;
                    while ((nl = sseBuf.indexOf("\n")) >= 0) {
                        String line = sseBuf.substring(0, nl);
                        sseBuf.delete(0, nl + 1);
                        if (line.endsWith("\r")) line = line.substring(0, line.length() - 1);
                        if (line.isEmpty()) {
                            flushSseEvent(currentEvent, currentEventId, dataLines, listener);
                            currentEvent = "message";
                            currentEventId = null;
                            dataLines.clear();
                        } else if (line.startsWith("event:")) {
                            currentEvent = line.substring(6).trim();
                        } else if (line.startsWith("id:")) {
                            currentEventId = line.substring(3).trim();
                        } else if (line.startsWith("data:")) {
                            dataLines.add(line.substring(5).trim());
                        }
                    }
                } else if (fr.type == HTTP_RES_END) {
                    flushSseEvent(currentEvent, currentEventId, dataLines, listener);
                    break;
                } else if (fr.type == HTTP_ERR) {
                    throw parseErrorFrame(fr.payload);
                }
            }
        } catch (SwarmException e) {
            throw e;
        } catch (Exception e) {
            if (!cancelled.get()) {
                throw new SwarmException("delivery_unknown", e.getMessage() == null ? "stream failed" : e.getMessage());
            }
        } finally {
            stream.leg.close();
        }
    }

    private static void flushSseEvent(String eventType, String eventId, List<String> dataLines, SseListener listener) {
        if (dataLines.isEmpty()) return;
        String joined = String.join("\n", dataLines);
        Map<String, Object> parsed = null;
        try {
            parsed = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(joined));
        } catch (Exception ignored) {}
        if (parsed == null) {
            parsed = new LinkedHashMap<>();
            parsed.put("raw", joined);
        } else {
            parsed = new LinkedHashMap<>(parsed);
        }
        if (eventId != null && !eventId.isEmpty() && !parsed.containsKey("_sseId")) {
            parsed.put("_sseId", eventId);
        }
        listener.onEvent(eventType, parsed);
    }

    // ---- Low-level I/O helpers ----

    private static byte[] readAll(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (out.size() + n > maxBytes) throw new IOException("Response exceeded limit");
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private static void readFully(InputStream in, byte[] dst, int off, int len) throws IOException {
        int pos = 0;
        while (pos < len) {
            int n = in.read(dst, off + pos, len - pos);
            if (n < 0) throw new EOFException("Unexpected EOF");
            pos += n;
        }
    }
}
