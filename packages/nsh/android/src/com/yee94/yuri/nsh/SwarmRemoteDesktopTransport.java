package com.yee94.yuri.nsh;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;

import javax.net.ssl.SSLSocketFactory;

/**
 * Standalone Android Swarm remote desktop transport over Tandem `service-v1` + `yrd-v1` binary framing.
 * Reuses {@link SwarmStreamTransport#performServiceRequest} for control RPCs (`capability`, `sessions`,
 * `input`, `DELETE`) and {@link TandemCrypto} for encrypted Direct TCP / Relay binary `yrd-v1` streaming,
 * plugging directly into {@link RemoteDesktopBridge} via {@link RemoteDesktopTransport#ofBackend}.
 * Strictly zero VPN / zero TUN / zero legacy pairing.
 */
public final class SwarmRemoteDesktopTransport {
    public static final int YRD_FRAME_JSON = 0x01;
    public static final int YRD_FRAME_BINARY = 0x02;
    public static final int MAX_SIGNAL_BYTES = 96 * 1024;
    public static final int MAX_FRAME_BYTES = 1024 * 1024;

    private static final int HTTP_FRAME_VERSION = 1;
    private static final int HTTP_REQ_HEAD = 1;
    private static final int HTTP_REQ_END = 3;
    private static final int HTTP_RES_HEAD = 4;
    private static final int HTTP_RES_BODY = 5;
    private static final int HTTP_RES_END = 6;
    private static final int HTTP_ERR = 7;
    private static final int CONNECT_TIMEOUT_MS = 5000;
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final ExecutorService CLEANUP_IO = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "yuri-swarm-desktop-io");
        t.setDaemon(true);
        return t;
    });

    private SwarmRemoteDesktopTransport() {}

    public static final class Credential {
        public final SwarmStreamTransport.Principal caller;
        public final byte[] deviceSeed;
        public final String callerGrant;
        public final String relayUrl;
        public final boolean allowLan;
        public final boolean allowRelay;

        public Credential(
                SwarmStreamTransport.Principal caller,
                byte[] deviceSeed,
                String callerGrant,
                String relayUrl,
                boolean allowLan,
                boolean allowRelay
        ) {
            this.caller = caller;
            this.deviceSeed = deviceSeed;
            this.callerGrant = callerGrant;
            this.relayUrl = relayUrl == null ? "" : relayUrl;
            this.allowLan = allowLan;
            this.allowRelay = allowRelay;
        }
    }

    public static final class Endpoint {
        public final String path;
        public final String address;

        public Endpoint(String path, String address) {
            this.path = path;
            this.address = address;
        }
    }

    public static final class TargetSpec {
        public final String deviceId;
        public final String instanceId;
        public final String offerId;
        public final String revision;
        public final int generation;
        public final String name;
        public final List<Endpoint> endpoints;

        public TargetSpec(
                String deviceId,
                String instanceId,
                String offerId,
                String revision,
                int generation,
                String name,
                List<Endpoint> endpoints
        ) {
            this.deviceId = deviceId;
            this.instanceId = instanceId;
            this.offerId = offerId;
            this.revision = revision;
            this.generation = generation;
            this.name = name;
            this.endpoints = endpoints == null ? Collections.emptyList() : List.copyOf(endpoints);
        }
    }

    public static boolean isValidIdPart(String value) {
        if (value == null || value.isEmpty() || value.length() > 512 || !value.equals(value.trim())) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c <= 0x20 || c == 0x7f || c == '/' || c == '\\' || c == '?' || c == '#') {
                return false;
            }
        }
        return true;
    }

    public static TargetSpec parseTarget(Object raw) {
        if (!(raw instanceof Map)) return null;
        Map<?, ?> map = (Map<?, ?>) raw;
        Object rawDev = map.get("deviceId");
        Object rawInst = map.get("instanceId");
        if (!(rawDev instanceof String) || !(rawInst instanceof String)) return null;
        String deviceId = (String) rawDev;
        String instanceId = (String) rawInst;
        if (!isValidIdPart(deviceId) || !isValidIdPart(instanceId)) return null;
        String offerId = map.get("offerId") instanceof String ? ((String) map.get("offerId")).trim() : "";
        String revision = map.get("revision") instanceof String ? ((String) map.get("revision")).trim() : "1";
        if (revision.isEmpty()) revision = "1";
        int generation = map.get("generation") instanceof Number ? ((Number) map.get("generation")).intValue() : 1;
        String name = map.get("name") instanceof String && !((String) map.get("name")).isBlank()
                ? ((String) map.get("name")).trim() : deviceId;
        List<Endpoint> endpoints = new ArrayList<>();
        Object rawEndpoints = map.get("endpoints");
        if (rawEndpoints instanceof List) {
            for (Object item : (List<?>) rawEndpoints) {
                if (!(item instanceof Map)) continue;
                Map<?, ?> ep = (Map<?, ?>) item;
                Object p = ep.get("path");
                Object a = ep.get("address");
                if (p instanceof String && a instanceof String && !((String) p).isBlank() && !((String) a).isBlank()) {
                    endpoints.add(new Endpoint(((String) p).trim(), ((String) a).trim()));
                }
            }
        }
        return new TargetSpec(deviceId, instanceId, offerId, revision, generation, name, endpoints);
    }

    public static String mapSwarmErrorCode(int status, Map<String, Object> body) {
        Object rawCode = body == null ? null : body.get("code");
        if (rawCode instanceof String) {
            switch ((String) rawCode) {
                case "disabled": return "disabled";
                case "unsupported": return "unsupported";
                case "occupied": return "occupied";
                case "self_control_denied":
                case "forbidden":
                case "access_revoked":
                case "permission_denied":
                case "denied":
                case "revoked":
                    return "permission_denied";
                case "authentication_required":
                case "OWNER_REQUIRED":
                    return "authentication_required";
                default:
                    break;
            }
        }
        if (status == 401) return "authentication_required";
        if (status == 403) return "permission_denied";
        if (status == 409) return "occupied";
        if (status == 501) return "unsupported";
        return "connection_failed";
    }

    public static String mapSwarmExceptionCode(SwarmStreamTransport.SwarmException error) {
        if (error == null || error.code == null) return "connection_failed";
        switch (error.code) {
            case "denied":
            case "revoked":
                return "permission_denied";
            default:
                return "connection_failed";
        }
    }

    /** Incremental `yrd-v1` frame decoder (1-byte kind + uint32 BE length + payload). */
    public static final class YrdFrameDecoder {
        private byte[] buf = new byte[0];

        public List<Object> push(byte[] chunk, int offset, int length) throws RemoteDesktopFailure {
            if (length > 0) {
                byte[] next = new byte[buf.length + length];
                System.arraycopy(buf, 0, next, 0, buf.length);
                System.arraycopy(chunk, offset, next, buf.length, length);
                buf = next;
            }
            List<Object> out = new ArrayList<>();
            int pos = 0;
            while (buf.length - pos >= 5) {
                int kind = buf[pos] & 0xff;
                int frameLen = ((buf[pos + 1] & 0xff) << 24)
                        | ((buf[pos + 2] & 0xff) << 16)
                        | ((buf[pos + 3] & 0xff) << 8)
                        | (buf[pos + 4] & 0xff);
                int maxLen;
                if (kind == YRD_FRAME_JSON) {
                    maxLen = MAX_SIGNAL_BYTES;
                } else if (kind == YRD_FRAME_BINARY) {
                    maxLen = MAX_FRAME_BYTES;
                } else {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                if (frameLen < 0 || (kind == YRD_FRAME_BINARY && frameLen == 0) || frameLen > maxLen) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                int total = 5 + frameLen;
                if (buf.length - pos < total) break;
                byte[] payload = Arrays.copyOfRange(buf, pos + 5, pos + total);
                if (kind == YRD_FRAME_JSON) {
                    out.add(new String(payload, StandardCharsets.UTF_8));
                } else {
                    out.add(payload);
                }
                pos += total;
            }
            if (pos > 0) {
                buf = Arrays.copyOfRange(buf, pos, buf.length);
            }
            return out;
        }
    }

    public static RemoteDesktopTransport createTransport(
            TargetSpec target,
            Supplier<Credential> credentialProvider
    ) throws RemoteDesktopFailure {
        if (target == null) throw RemoteDesktopFailure.of("invalid_message");
        Credential initial = credentialProvider == null ? null : credentialProvider.get();
        if (initial == null || initial.caller == null || initial.callerGrant == null || initial.callerGrant.isEmpty()) {
            throw RemoteDesktopFailure.of("authentication_required");
        }
        String initialAccount = initial.caller.accountId;
        String initialGrant = initial.callerGrant;
        String hostId = "swarm:" + target.deviceId + ":" + target.instanceId;
        HostLease.Scope scope = new HostLease.Scope(hostId, target.offerId.isEmpty() ? target.instanceId : target.offerId);

        return RemoteDesktopTransport.ofBackend(new RemoteDesktopTransport.Backend() {
            private volatile Endpoint activeRoute;

            @Override
            public boolean isCurrent() {
                Credential cur = credentialProvider.get();
                return cur != null && cur.caller != null
                        && initialAccount.equals(cur.caller.accountId)
                        && initialGrant.equals(cur.callerGrant);
            }

            @Override
            public HostLease.Scope scope() {
                return scope;
            }

            @Override
            public RemoteDesktopTransport.Response capability() throws RemoteDesktopFailure {
                Credential cred = requireCredential();
                List<Endpoint> candidates = orderedRoutes(target, cred, activeRoute);
                if (candidates.isEmpty()) throw RemoteDesktopFailure.of("connection_failed");
                RemoteDesktopFailure lastFailure = null;
                for (Endpoint ep : candidates) {
                    try {
                        SwarmStreamTransport.ResponseValue res = SwarmStreamTransport.performServiceRequest(
                                buildSpec(cred, target, ep, "GET", "/capability", Collections.emptyMap(), null));
                        Map<String, Object> body = parseJsonObject(res.bodyData);
                        if (res.status == 200) {
                            activeRoute = ep;
                        }
                        return new RemoteDesktopTransport.Response(res.status, body);
                    } catch (SwarmStreamTransport.SwarmException error) {
                        String mapped = mapSwarmExceptionCode(error);
                        if ("permission_denied".equals(mapped)) {
                            throw RemoteDesktopFailure.of("permission_denied");
                        }
                        lastFailure = RemoteDesktopFailure.of(mapped);
                    }
                }
                throw lastFailure != null ? lastFailure : RemoteDesktopFailure.of("connection_failed");
            }

            @Override
            public RemoteDesktopTransport.Socket open() throws RemoteDesktopFailure {
                Credential cred = requireCredential();
                List<Endpoint> candidates = orderedRoutes(target, cred, activeRoute);
                if (candidates.isEmpty()) throw RemoteDesktopFailure.of("connection_failed");

                byte[] createBody = "{\"clipboard\":true}".getBytes(StandardCharsets.UTF_8);
                Map<String, String> jsonHeaders = Map.of("content-type", "application/json");
                SwarmStreamTransport.ResponseValue created = null;
                Endpoint chosen = null;
                RemoteDesktopFailure lastFailure = null;

                for (Endpoint ep : candidates) {
                    try {
                        SwarmStreamTransport.ResponseValue res = SwarmStreamTransport.performServiceRequest(
                                buildSpec(cred, target, ep, "POST", "/sessions", jsonHeaders, createBody));
                        if (res.status == 201 || res.status == 200) {
                            created = res;
                            chosen = ep;
                            activeRoute = ep;
                            break;
                        }
                        Map<String, Object> errBody = parseJsonObject(res.bodyData);
                        String code = mapSwarmErrorCode(res.status, errBody);
                        throw RemoteDesktopFailure.of(code);
                    } catch (SwarmStreamTransport.SwarmException error) {
                        String mapped = mapSwarmExceptionCode(error);
                        if ("permission_denied".equals(mapped)) {
                            throw RemoteDesktopFailure.of("permission_denied");
                        }
                        lastFailure = RemoteDesktopFailure.of(mapped);
                    }
                }
                if (created == null || chosen == null) {
                    throw lastFailure != null ? lastFailure : RemoteDesktopFailure.of("connection_failed");
                }

                Map<String, Object> createdBody = parseJsonObject(created.bodyData);
                Object rawSid = createdBody.get("sessionId");
                if (!(rawSid instanceof String) || ((String) rawSid).isEmpty()) {
                    throw RemoteDesktopFailure.of("connection_failed");
                }
                String sessionId = (String) rawSid;
                long reattachGraceMs = createdBody.get("reattachGraceMs") instanceof Number
                        ? ((Number) createdBody.get("reattachGraceMs")).longValue() : 5_000L;

                SwarmSessionSocket socketBackend = new SwarmSessionSocket(
                        cred, target, chosen, candidates, sessionId, reattachGraceMs);
                socketBackend.start();
                return new RemoteDesktopTransport.Socket(socketBackend);
            }

            private Credential requireCredential() throws RemoteDesktopFailure {
                Credential cur = credentialProvider.get();
                if (cur == null || cur.caller == null || cur.callerGrant == null || cur.callerGrant.isEmpty()) {
                    throw RemoteDesktopFailure.of("authentication_required");
                }
                return cur;
            }
        });
    }

    static List<Endpoint> orderedRoutes(TargetSpec target, Credential cred, Endpoint preferred) {
        List<Endpoint> lan = new ArrayList<>();
        List<Endpoint> relay = new ArrayList<>();
        for (Endpoint ep : target.endpoints) {
            if ("relay".equals(ep.path)) {
                if (cred.allowRelay) relay.add(ep);
            } else if (cred.allowLan) {
                lan.add(ep);
            }
        }
        if (relay.isEmpty() && cred.allowRelay && cred.relayUrl != null && !cred.relayUrl.isEmpty()) {
            relay.add(new Endpoint("relay", cred.relayUrl));
        }
        List<Endpoint> ordered = new ArrayList<>();
        if (preferred != null) {
            boolean allowed = "relay".equals(preferred.path) ? cred.allowRelay : cred.allowLan;
            if (allowed) ordered.add(preferred);
        }
        for (Endpoint ep : lan) {
            if (!containsEndpoint(ordered, ep)) ordered.add(ep);
        }
        for (Endpoint ep : relay) {
            if (!containsEndpoint(ordered, ep)) ordered.add(ep);
        }
        return ordered;
    }

    private static boolean containsEndpoint(List<Endpoint> list, Endpoint candidate) {
        for (Endpoint ep : list) {
            if (ep.path.equals(candidate.path) && ep.address.equals(candidate.address)) return true;
        }
        return false;
    }

    private static SwarmStreamTransport.ServiceRequestSpec buildSpec(
            Credential cred,
            TargetSpec target,
            Endpoint route,
            String method,
            String requestPath,
            Map<String, String> headers,
            byte[] body
    ) {
        SwarmStreamTransport.OfferKey offerKey = new SwarmStreamTransport.OfferKey(
                cred.caller.issuerId,
                cred.caller.accountId,
                cred.caller.networkId,
                cred.caller.appId,
                target.deviceId,
                target.instanceId,
                "desktop",
                target.offerId
        );
        return new SwarmStreamTransport.ServiceRequestSpec(
                cred.caller,
                cred.deviceSeed,
                cred.callerGrant,
                offerKey,
                Math.max(1, target.generation),
                target.revision,
                route.path,
                route.address,
                method,
                requestPath,
                headers,
                body
        );
    }

    private static Map<String, Object> parseJsonObject(byte[] data) {
        if (data == null || data.length == 0) return Collections.emptyMap();
        try {
            Map<String, Object> parsed = RuntimeBridgeJson.object(
                    RuntimeBridgeJson.parse(new String(data, StandardCharsets.UTF_8)));
            if (parsed != null) return parsed;
        } catch (Exception ignored) {}
        return Collections.emptyMap();
    }

    private static String encodePathSegment(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static final class SwarmSessionSocket implements RemoteDesktopTransport.SocketBackend {
        private final Credential cred;
        private final TargetSpec target;
        private final List<Endpoint> allRoutes;
        private final String sessionId;
        private final long reattachGraceMs;
        private final String encodedSid;
        private final RemoteDesktopInbox inbox = new RemoteDesktopInbox();
        private final AtomicBoolean closed = new AtomicBoolean(false);
        private final AtomicLong seq = new AtomicLong(0);
        private final Socket[] activeSocket = new Socket[1];
        private volatile Endpoint activeRoute;
        private Thread readerThread;

        SwarmSessionSocket(
                Credential cred,
                TargetSpec target,
                Endpoint initialRoute,
                List<Endpoint> allRoutes,
                String sessionId,
                long reattachGraceMs
        ) {
            this.cred = cred;
            this.target = target;
            this.activeRoute = initialRoute;
            this.allRoutes = allRoutes;
            this.sessionId = sessionId;
            this.reattachGraceMs = reattachGraceMs;
            this.encodedSid = encodePathSegment(sessionId);
        }

        void start() {
            readerThread = new Thread(this::pumpStreamLoop, "yuri-swarm-desktop-stream-" + sessionId);
            readerThread.setDaemon(true);
            readerThread.start();
        }

        @Override
        public Object receive(long timeoutMillis) throws RemoteDesktopFailure, InterruptedException {
            return inbox.receive(timeoutMillis);
        }

        @Override
        public void send(String text) throws RemoteDesktopFailure {
            if (closed.get()) throw RemoteDesktopFailure.of("connection_failed");
            Object parsedMsg;
            try {
                parsedMsg = RuntimeBridgeJson.parse(text);
            } catch (Exception error) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            Map<String, Object> envelope = new LinkedHashMap<>();
            envelope.put("seq", seq.incrementAndGet());
            envelope.put("message", parsedMsg);
            byte[] payload;
            try {
                payload = RuntimeBridgeJson.stringify(envelope).getBytes(StandardCharsets.UTF_8);
            } catch (RuntimeBridgeFailure error) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            String inputPath = "/sessions/" + encodedSid + "/input";
            Map<String, String> headers = Map.of("content-type", "application/json");
            try {
                SwarmStreamTransport.ResponseValue res = SwarmStreamTransport.performServiceRequest(
                        buildSpec(cred, target, activeRoute, "POST", inputPath, headers, payload));
                if (res.status == 200) {
                    Map<String, Object> respObj = parseJsonObject(res.bodyData);
                    Object pong = respObj.get("pong");
                    if (pong instanceof Map) {
                        try {
                            inbox.pushText(RuntimeBridgeJson.stringify(pong));
                        } catch (RuntimeBridgeFailure ignored) {}
                    }
                    return;
                }
                Map<String, Object> errObj = parseJsonObject(res.bodyData);
                if (res.status == 403 && "clipboard_denied".equals(errObj.get("code"))) {
                    return;
                }
                if (res.status == 403 || res.status == 410) {
                    String mapped = mapSwarmErrorCode(res.status, errObj);
                    inbox.fail(RemoteDesktopFailure.of(mapped));
                    throw RemoteDesktopFailure.of(mapped);
                }
            } catch (SwarmStreamTransport.SwarmException error) {
                String mapped = mapSwarmExceptionCode(error);
                if ("permission_denied".equals(mapped)) {
                    inbox.fail(RemoteDesktopFailure.of(mapped));
                    throw RemoteDesktopFailure.of(mapped);
                }
            }
        }

        @Override
        public void close() {
            if (!closed.compareAndSet(false, true)) return;
            inbox.close();
            Socket s = activeSocket[0];
            if (s != null) {
                try { s.close(); } catch (Exception ignored) {}
            }
            if (readerThread != null) readerThread.interrupt();
            Endpoint route = activeRoute;
            CLEANUP_IO.execute(() -> {
                try {
                    SwarmStreamTransport.performServiceRequest(
                            buildSpec(cred, target, route, "DELETE", "/sessions/" + encodedSid, Collections.emptyMap(), null));
                } catch (Exception ignored) {}
            });
        }

        private void pumpStreamLoop() {
            String initialPath = "/sessions/" + encodedSid + "/stream";
            String resumePath = "/sessions/" + encodedSid + "/stream?resume=1";
            boolean first = true;
            while (!closed.get() && !Thread.currentThread().isInterrupted()) {
                String reqPath = first ? initialPath : resumePath;
                Endpoint route = activeRoute;
                try {
                    streamBinaryYrd(
                            buildSpec(cred, target, route, "GET", reqPath,
                                    Map.of("accept", "application/vnd.yuri.desktop-stream-v1"), null),
                            closed,
                            activeSocket,
                            inbox);
                    if (closed.get()) return;
                    if (first && reattachGraceMs > 0) {
                        first = false;
                        activeRoute = nextRoute(route);
                        Thread.sleep(80);
                        continue;
                    }
                    inbox.fail(RemoteDesktopFailure.of("connection_failed"));
                    return;
                } catch (RemoteDesktopFailure failure) {
                    if (closed.get()) return;
                    if ("permission_denied".equals(failure.code)
                            || "authentication_required".equals(failure.code)
                            || "disabled".equals(failure.code)
                            || "unsupported".equals(failure.code)) {
                        inbox.fail(failure);
                        return;
                    }
                    if (first && reattachGraceMs > 0) {
                        first = false;
                        activeRoute = nextRoute(route);
                        try { Thread.sleep(80); } catch (InterruptedException ignored) { return; }
                        continue;
                    }
                    inbox.fail(failure);
                    return;
                } catch (InterruptedException ignored) {
                    return;
                }
            }
        }

        private Endpoint nextRoute(Endpoint current) {
            for (Endpoint ep : allRoutes) {
                if (!ep.path.equals(current.path) || !ep.address.equals(current.address)) return ep;
            }
            return current;
        }
    }

    // ---- Real Tandem encrypted binary HTTP-over-Stream reader for `yrd-v1` ----

    private interface FramedLeg {
        void sendFrame(byte[] payload) throws IOException;

        byte[] receiveFrame() throws IOException;

        void close();
    }

    private static void streamBinaryYrd(
            SwarmStreamTransport.ServiceRequestSpec spec,
            AtomicBoolean cancelled,
            Socket[] socketSlot,
            RemoteDesktopInbox inbox
    ) throws RemoteDesktopFailure {
        FramedLeg leg = null;
        try {
            SwarmStreamTransport.validateServiceRequest(spec);
            String openId = "open-" + System.currentTimeMillis() + "-" + TandemCrypto.randomHex(4);
            String streamId = "str-" + openId;
            leg = dialLeg(spec, openId, socketSlot);

            TandemCrypto.EphemeralPair eph = TandemCrypto.generateEphemeral();
            String purpose = "yuri." + spec.offerKey.service;
            String canonical = spec.offerKey.canonical();
            String signBody = "Tandem/service-v1|" + openId + "|" + streamId + "|" + canonical + "|"
                    + spec.generation + "|" + spec.revision + "|" + purpose + "|" + eph.pkHex();
            String sigHex = TandemCrypto.signHex(spec.deviceSeed, signBody);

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
            leg.sendFrame(RuntimeBridgeJson.stringify(hello).getBytes(StandardCharsets.UTF_8));

            byte[] replyRaw = leg.receiveFrame();
            if (replyRaw == null) throw RemoteDesktopFailure.of("connection_failed");
            Map<String, Object> reply = parseJsonObject(replyRaw);
            if (!Boolean.TRUE.equals(reply.get("ok"))) {
                String code = reply.get("code") instanceof String ? (String) reply.get("code") : "denied";
                throw RemoteDesktopFailure.of("denied".equals(code) || "revoked".equals(code) ? "permission_denied" : "connection_failed");
            }
            String peerEphPkHex = reply.get("ephPkHex") instanceof String ? (String) reply.get("ephPkHex") : "";
            String peerSigHex = reply.get("sigHex") instanceof String ? (String) reply.get("sigHex") : "";
            String replyBody = "Tandem/service-v1/ready|" + openId + "|" + streamId + "|" + canonical + "|"
                    + spec.generation + "|" + spec.revision + "|" + eph.pkHex() + "|" + peerEphPkHex;
            if (!TandemCrypto.verifyHex(spec.offerKey.deviceId, replyBody, peerSigHex)) {
                throw RemoteDesktopFailure.of("permission_denied");
            }
            TandemCrypto.SessionKeys kx = TandemCrypto.deriveClientSessionKeys(eph, peerEphPkHex);

            // Dispatch HTTP GET /sessions/:id/stream over Yuri HTTP-over-Stream framing
            List<List<String>> headerTuples = new ArrayList<>();
            for (Map.Entry<String, String> e : spec.headers.entrySet()) {
                headerTuples.add(List.of(e.getKey(), e.getValue()));
            }
            Map<String, Object> reqHead = new LinkedHashMap<>();
            reqHead.put("method", spec.method);
            reqHead.put("path", spec.requestPath);
            reqHead.put("headers", headerTuples);
            byte[] headPayload = RuntimeBridgeJson.stringify(reqHead).getBytes(StandardCharsets.UTF_8);

            long txSeq = 1;
            leg.sendFrame(TandemCrypto.sealTdl1Frame(kx.txKey, TandemCrypto.TDP2_DATA, 1, txSeq++, encodeHttpFrame(HTTP_REQ_HEAD, 0, headPayload)));
            leg.sendFrame(TandemCrypto.sealTdl1Frame(kx.txKey, TandemCrypto.TDP2_DATA, 1, txSeq++, encodeHttpFrame(HTTP_REQ_END, 1, new byte[0])));
            leg.sendFrame(TandemCrypto.sealTdl1Frame(kx.txKey, TandemCrypto.TDP2_FIN, 1, txSeq, new byte[0]));

            // Read HTTP_RES_HEAD + streaming HTTP_RES_BODY containing `yrd-v1` frames
            HttpFrameReader reader = new HttpFrameReader(leg, kx.rxKey);
            HttpFrame first = reader.nextFrame();
            if (first == null) throw RemoteDesktopFailure.of("connection_failed");
            if (first.type == HTTP_ERR) throw mapHttpErrFrame(first.payload);
            if (first.type != HTTP_RES_HEAD) throw RemoteDesktopFailure.of("connection_failed");

            Map<String, Object> headObj = parseJsonObject(first.payload);
            int status = headObj.get("status") instanceof Number ? ((Number) headObj.get("status")).intValue() : 500;
            if (status != 200) {
                ByteArrayOutputStream errBody = new ByteArrayOutputStream();
                HttpFrame f;
                while ((f = reader.nextFrame()) != null) {
                    if (f.type == HTTP_RES_BODY && errBody.size() < 4096) {
                        errBody.write(f.payload, 0, Math.min(f.payload.length, 4096 - errBody.size()));
                    } else if (f.type == HTTP_RES_END || f.type == HTTP_ERR) {
                        break;
                    }
                }
                throw RemoteDesktopFailure.of(mapSwarmErrorCode(status, parseJsonObject(errBody.toByteArray())));
            }

            YrdFrameDecoder yrd = new YrdFrameDecoder();
            HttpFrame frame;
            while (!cancelled.get() && (frame = reader.nextFrame()) != null) {
                if (frame.type == HTTP_RES_BODY) {
                    List<Object> msgs = yrd.push(frame.payload, 0, frame.payload.length);
                    for (Object msg : msgs) {
                        if (msg instanceof String) inbox.pushText((String) msg);
                        else if (msg instanceof byte[]) inbox.pushBinary((byte[]) msg);
                    }
                } else if (frame.type == HTTP_RES_END) {
                    break;
                } else if (frame.type == HTTP_ERR) {
                    throw mapHttpErrFrame(frame.payload);
                }
            }
        } catch (RemoteDesktopFailure failure) {
            throw failure;
        } catch (SwarmStreamTransport.SwarmException error) {
            throw RemoteDesktopFailure.of(mapSwarmExceptionCode(error));
        } catch (Exception error) {
            if (!cancelled.get()) {
                throw RemoteDesktopFailure.of("connection_failed");
            }
        } finally {
            if (leg != null) leg.close();
        }
    }

    private static RemoteDesktopFailure mapHttpErrFrame(byte[] payload) {
        Map<String, Object> obj = parseJsonObject(payload);
        return RemoteDesktopFailure.of(mapSwarmErrorCode(500, obj));
    }

    private static byte[] encodeHttpFrame(int type, int seq, byte[] payload) {
        byte[] frame = new byte[9 + payload.length];
        frame[0] = HTTP_FRAME_VERSION;
        frame[1] = (byte) type;
        frame[2] = 0;
        frame[3] = (byte) ((payload.length >>> 24) & 0xff);
        frame[4] = (byte) ((payload.length >>> 16) & 0xff);
        frame[5] = (byte) ((payload.length >>> 8) & 0xff);
        frame[6] = (byte) (payload.length & 0xff);
        frame[7] = (byte) ((seq >>> 8) & 0xff);
        frame[8] = (byte) (seq & 0xff);
        System.arraycopy(payload, 0, frame, 9, payload.length);
        return frame;
    }

    private static final class HttpFrame {
        final int type;
        final byte[] payload;

        HttpFrame(int type, byte[] payload) {
            this.type = type;
            this.payload = payload;
        }
    }

    private static final class HttpFrameReader {
        private final FramedLeg leg;
        private final byte[] rxKey;
        private byte[] stash = new byte[0];
        private int stashPos = 0;
        private boolean remoteFin = false;
        private int expectedSeq = 0;

        HttpFrameReader(FramedLeg leg, byte[] rxKey) {
            this.leg = leg;
            this.rxKey = rxKey;
        }

        private boolean pullChunk() throws IOException, SwarmStreamTransport.SwarmException {
            while (!remoteFin) {
                byte[] wire = leg.receiveFrame();
                if (wire == null) {
                    remoteFin = true;
                    return false;
                }
                TandemCrypto.DecryptedFrame df = TandemCrypto.openTdl1Frame(rxKey, wire);
                if (df.kind == TandemCrypto.TDP2_DATA) {
                    if (df.payload.length > 0) {
                        int rem = stash.length - stashPos;
                        byte[] next = new byte[rem + df.payload.length];
                        System.arraycopy(stash, stashPos, next, 0, rem);
                        System.arraycopy(df.payload, 0, next, rem, df.payload.length);
                        stash = next;
                        stashPos = 0;
                        return true;
                    }
                } else if (df.kind == TandemCrypto.TDP2_FIN) {
                    remoteFin = true;
                    return false;
                } else if (df.kind == TandemCrypto.TDP2_RESET) {
                    remoteFin = true;
                    String reason = new String(df.payload, StandardCharsets.UTF_8);
                    throw new SwarmStreamTransport.SwarmException("revoked".equals(reason) ? "revoked" : "delivery_unknown", reason);
                }
            }
            return false;
        }

        private byte[] readExact(int count) throws IOException, SwarmStreamTransport.SwarmException {
            while (stash.length - stashPos < count) {
                if (!pullChunk()) {
                    if (stash.length - stashPos == 0) return null;
                    throw new EOFException("Unexpected EOF inside HTTP frame");
                }
            }
            byte[] out = Arrays.copyOfRange(stash, stashPos, stashPos + count);
            stashPos += count;
            return out;
        }

        HttpFrame nextFrame() throws IOException, SwarmStreamTransport.SwarmException {
            byte[] hdr = readExact(9);
            if (hdr == null) return null;
            if ((hdr[0] & 0xff) != HTTP_FRAME_VERSION) {
                throw new IOException("Unsupported HTTP frame version");
            }
            int type = hdr[1] & 0xff;
            int length = ((hdr[3] & 0xff) << 24) | ((hdr[4] & 0xff) << 16)
                    | ((hdr[5] & 0xff) << 8) | (hdr[6] & 0xff);
            int seq = ((hdr[7] & 0xff) << 8) | (hdr[8] & 0xff);
            if (length < 0 || length > SwarmStreamTransport.MAX_FRAME_PAYLOAD_BYTES || seq != (expectedSeq & 0xffff)) {
                throw new IOException("Malformed HTTP frame");
            }
            expectedSeq = (expectedSeq + 1) & 0xffff;
            byte[] payload = length > 0 ? readExact(length) : new byte[0];
            if (payload == null) throw new EOFException("Unexpected EOF reading HTTP frame payload");
            return new HttpFrame(type, payload);
        }
    }

    private static FramedLeg dialLeg(
            SwarmStreamTransport.ServiceRequestSpec spec,
            String sessionId,
            Socket[] socketSlot
    ) throws IOException, SwarmStreamTransport.SwarmException {
        if ("relay".equals(spec.routePath)) {
            URI uri = URI.create(spec.endpoint);
            String scheme = uri.getScheme() == null ? "wss" : uri.getScheme().toLowerCase(Locale.ROOT);
            String host = uri.getHost();
            int port = uri.getPort() > 0 ? uri.getPort() : ("wss".equals(scheme) || "https".equals(scheme) ? 443 : 80);
            String path = (uri.getRawPath() == null || uri.getRawPath().isEmpty()) ? "/" : uri.getRawPath();
            if (uri.getRawQuery() != null && !uri.getRawQuery().isEmpty()) path += "?" + uri.getRawQuery();
            Socket sock = connectSocket(scheme, host, port);
            if (socketSlot != null) socketSlot[0] = sock;
            InputStream in = sock.getInputStream();
            OutputStream out = sock.getOutputStream();

            byte[] nonce = new byte[16];
            RANDOM.nextBytes(nonce);
            String wsKey = Base64.getEncoder().encodeToString(nonce);
            String upgrade = "GET " + path + " HTTP/1.1\r\n"
                    + "Host: " + host + ":" + port + "\r\n"
                    + "Upgrade: websocket\r\n"
                    + "Connection: Upgrade\r\n"
                    + "Sec-WebSocket-Key: " + wsKey + "\r\n"
                    + "Sec-WebSocket-Version: 13\r\n\r\n";
            out.write(upgrade.getBytes(StandardCharsets.US_ASCII));
            out.flush();
            String respHead = readHttpHeaders(in);
            if (!respHead.startsWith("HTTP/1.1 101")) {
                sock.close();
                throw new IOException("Relay WS upgrade rejected");
            }
            byte[] authFrame = SwarmStreamTransport.buildWsAuthFrame(
                    "dial", spec.caller, spec.deviceSeed, spec.callerGrant,
                    sessionId, spec.offerKey.deviceId, spec.offerKey.instanceId);
            writeWsFrame(out, 0x1, authFrame);
            WsFramedLeg wsLeg = new WsFramedLeg(sock, in, out);
            byte[] match = wsLeg.receiveFrame();
            if (match == null || match.length != 1 || match[0] != 49) {
                wsLeg.close();
                throw new IOException("Relay did not match target host");
            }
            return wsLeg;
        }

        String[] hp = parseHostPort(spec.endpoint);
        Socket sock = connectSocket("tcp", hp[0], Integer.parseInt(hp[1]));
        if (socketSlot != null) socketSlot[0] = sock;
        return new TcpFramedLeg(sock);
    }

    private static Socket connectSocket(String scheme, String host, int port) throws IOException {
        Socket socket = new Socket();
        socket.connect(new InetSocketAddress(host, port), CONNECT_TIMEOUT_MS);
        socket.setTcpNoDelay(true);
        if ("https".equals(scheme) || "wss".equals(scheme)) {
            return ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(socket, host, port, true);
        }
        return socket;
    }

    private static String[] parseHostPort(String endpoint) throws IOException {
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
        throw new IOException("Invalid direct endpoint");
    }

    private static String readHttpHeaders(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int state = 0;
        while (out.size() < 16384) {
            int b = in.read();
            if (b < 0) throw new EOFException("EOF reading WS headers");
            out.write(b);
            if (state == 0 && b == '\r') state = 1;
            else if (state == 1 && b == '\n') state = 2;
            else if (state == 2 && b == '\r') state = 3;
            else if (state == 3 && b == '\n') break;
            else state = (b == '\r') ? 1 : 0;
        }
        return out.toString(StandardCharsets.US_ASCII);
    }

    private static void readFully(InputStream in, byte[] buf, int off, int len) throws IOException {
        int pos = 0;
        while (pos < len) {
            int n = in.read(buf, off + pos, len - pos);
            if (n < 0) throw new EOFException("Unexpected EOF");
            pos += n;
        }
    }

    private static void writeWsFrame(OutputStream out, int opcode, byte[] payload) throws IOException {
        byte[] mask = new byte[4];
        RANDOM.nextBytes(mask);
        ByteArrayOutputStream frame = new ByteArrayOutputStream(14 + payload.length);
        frame.write(0x80 | (opcode & 0x0f));
        int len = payload.length;
        if (len < 126) {
            frame.write(0x80 | len);
        } else if (len <= 65535) {
            frame.write(0x80 | 126);
            frame.write((len >>> 8) & 0xff);
            frame.write(len & 0xff);
        } else {
            frame.write(0x80 | 127);
            for (int i = 7; i >= 0; i--) frame.write((int) ((len >>> (i * 8)) & 0xff));
        }
        frame.write(mask);
        byte[] masked = new byte[len];
        for (int i = 0; i < len; i++) masked[i] = (byte) (payload[i] ^ mask[i & 3]);
        frame.write(masked);
        out.write(frame.toByteArray());
        out.flush();
    }

    private static final class TcpFramedLeg implements FramedLeg {
        private final Socket socket;
        private final InputStream in;
        private final OutputStream out;

        TcpFramedLeg(Socket socket) throws IOException {
            this.socket = socket;
            this.in = socket.getInputStream();
            this.out = socket.getOutputStream();
        }

        @Override
        public synchronized void sendFrame(byte[] payload) throws IOException {
            byte[] len = new byte[4];
            TandemCrypto.storeU32LE(len, 0, payload.length);
            out.write(len);
            out.write(payload);
            out.flush();
        }

        @Override
        public byte[] receiveFrame() throws IOException {
            byte[] hdr = new byte[4];
            int first = in.read();
            if (first < 0) return null;
            hdr[0] = (byte) first;
            readFully(in, hdr, 1, 3);
            int len = TandemCrypto.loadU32LE(hdr, 0);
            if (len < 0 || len > SwarmStreamTransport.MAX_FRAME_PAYLOAD_BYTES) {
                throw new IOException("TCP frame too large");
            }
            byte[] buf = new byte[len];
            readFully(in, buf, 0, len);
            return buf;
        }

        @Override
        public void close() {
            try { socket.close(); } catch (Exception ignored) {}
        }
    }

    private static final class WsFramedLeg implements FramedLeg {
        private final Socket socket;
        private final InputStream in;
        private final OutputStream out;

        WsFramedLeg(Socket socket, InputStream in, OutputStream out) {
            this.socket = socket;
            this.in = in;
            this.out = out;
        }

        @Override
        public synchronized void sendFrame(byte[] payload) throws IOException {
            writeWsFrame(out, 0x2, payload);
        }

        @Override
        public byte[] receiveFrame() throws IOException {
            ByteArrayOutputStream assembled = null;
            while (true) {
                int b0 = in.read();
                if (b0 < 0) return null;
                int b1 = in.read();
                if (b1 < 0) return null;
                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0f;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7f;
                if (len == 126) {
                    byte[] ext = new byte[2];
                    readFully(in, ext, 0, 2);
                    len = ((ext[0] & 0xff) << 8) | (ext[1] & 0xff);
                } else if (len == 127) {
                    byte[] ext = new byte[8];
                    readFully(in, ext, 0, 8);
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | (ext[i] & 0xffL);
                }
                if (len > SwarmStreamTransport.MAX_FRAME_PAYLOAD_BYTES) throw new IOException("WS frame too large");
                byte[] maskKey = null;
                if (masked) {
                    maskKey = new byte[4];
                    readFully(in, maskKey, 0, 4);
                }
                byte[] payload = new byte[(int) len];
                readFully(in, payload, 0, (int) len);
                if (maskKey != null) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
                }
                if (opcode == 0x8) return null;
                if (opcode == 0x9) {
                    synchronized (this) { writeWsFrame(out, 0xA, payload); }
                    continue;
                }
                if (opcode == 0xA) continue;
                if (fin && assembled == null) return payload;
                if (assembled == null) assembled = new ByteArrayOutputStream();
                assembled.write(payload);
                if (fin) return assembled.toByteArray();
            }
        }

        @Override
        public void close() {
            try { socket.close(); } catch (Exception ignored) {}
        }
    }
}
