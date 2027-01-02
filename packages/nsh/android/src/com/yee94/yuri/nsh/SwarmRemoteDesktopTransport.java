package com.yee94.yuri.nsh;

import dev.yee94.tandem.TandemTransit;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;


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

    private static final int HTTP_RES_HEAD = 4;
    private static final int HTTP_RES_BODY = 5;
    private static final int HTTP_RES_END = 6;
    private static final int HTTP_ERR = 7;
    private static final ExecutorService CLEANUP_IO = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "yuri-swarm-desktop-io");
        t.setDaemon(true);
        return t;
    });

    private SwarmRemoteDesktopTransport() {}

    public static final class Credential {
        TandemTransit.Route transit;
        public final SwarmStreamTransport.Principal caller;
        public final byte[] deviceSeed;
        public final String callerGrant;
        public final String directoryUrl;
        public final boolean allowLan;
        public final boolean allowRelay;

        public Credential(
                SwarmStreamTransport.Principal caller,
                byte[] deviceSeed,
                String callerGrant,
                String directoryUrl,
                boolean allowLan,
                boolean allowRelay
        ) {
            this.caller = caller;
            this.deviceSeed = deviceSeed;
            this.callerGrant = callerGrant;
            this.directoryUrl = directoryUrl == null ? "" : directoryUrl;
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
        if (relay.isEmpty() && cred.allowRelay && cred.directoryUrl != null && !cred.directoryUrl.isEmpty()) {
            relay.add(new Endpoint("relay", cred.directoryUrl));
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
        var spec = new SwarmStreamTransport.ServiceRequestSpec(
                cred.caller,
                cred.deviceSeed,
                cred.callerGrant,
                offerKey,
                Math.max(1, target.generation),
                target.revision,
                route.path,
                "relay".equals(route.path) ? cred.directoryUrl : route.address,
                method,
                requestPath,
                headers,
                body
        );
        if ("relay".equals(route.path)) spec.transit = cred.transit;
        return spec;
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

    private static void streamBinaryYrd(
            SwarmStreamTransport.ServiceRequestSpec spec,
            AtomicBoolean cancelled,
            Socket[] socketSlot,
            RemoteDesktopInbox inbox
    ) throws RemoteDesktopFailure {
        SwarmStreamTransport.EncryptedHttpStreamReader reader = null;
        try {
            reader = SwarmStreamTransport.openResponseStream(spec, socketSlot);
            SwarmStreamTransport.DecodedHttpFrame first = reader.nextFrame();
            if (first == null) throw RemoteDesktopFailure.of("connection_failed");
            if (first.type == HTTP_ERR) throw mapHttpErrFrame(first.payload);
            if (first.type != HTTP_RES_HEAD) throw RemoteDesktopFailure.of("connection_failed");

            Map<String, Object> headObj = parseJsonObject(first.payload);
            int status = headObj.get("status") instanceof Number ? ((Number) headObj.get("status")).intValue() : 500;
            if (status != 200) {
                ByteArrayOutputStream errBody = new ByteArrayOutputStream();
                SwarmStreamTransport.DecodedHttpFrame f;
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
            SwarmStreamTransport.DecodedHttpFrame frame;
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
            if (reader != null) reader.close();
        }
    }

    private static RemoteDesktopFailure mapHttpErrFrame(byte[] payload) {
        Map<String, Object> obj = parseJsonObject(payload);
        return RemoteDesktopFailure.of(mapSwarmErrorCode(500, obj));
    }
}
