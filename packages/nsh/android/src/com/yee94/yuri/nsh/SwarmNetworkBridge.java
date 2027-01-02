package com.yee94.yuri.nsh;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;
import dev.yee94.tandem.TandemTransit;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Android native Swarm bridge backed by the real Tandem `tandem.network/1` protocol.
 * Owns:
 * - Encrypted persistence of device Ed25519 identity + Tandem app grant
 * - Authoritative Tandem directory login, registration, approval, claimDecision (unsealing sealedGrant), revoke, recover, signOut
 * - Real service discovery (`snapshot`)
 * - Real encrypted `service-v1` requests and SSE streams (`TDL1/TDP2` XChaCha20-Poly1305)
 * Strictly zero VPN / zero TUN / zero system proxy configuration.
 */
public final class SwarmNetworkBridge {
    private static final String KEYSTORE_ALIAS = "yuri_nsh_swarm_session_v1";
    private static final String SESSION_FILENAME = "swarm-tandem-session.enc";

    public static final class CredentialSnapshot {
        public final SwarmStreamTransport.Principal caller;
        public final byte[] deviceSeed;
        public final String callerGrant;
        public final String directoryUrl;
        public final boolean allowLan;
        public final boolean allowRelay;

        public CredentialSnapshot(SwarmStreamTransport.Principal caller, byte[] deviceSeed, String callerGrant,
                                  String directoryUrl, boolean allowLan, boolean allowRelay) {
            this.caller = caller;
            this.deviceSeed = deviceSeed;
            this.callerGrant = callerGrant;
            this.directoryUrl = directoryUrl;
            this.allowLan = allowLan;
            this.allowRelay = allowRelay;
        }
    }

    public static final class BuiltInProfile {
        public final String directoryUrl;
        public final String issuerId;
        public final String relayUrl;

        public BuiltInProfile(String directoryUrl, String issuerId, String relayUrl) {
            this.directoryUrl = directoryUrl;
            this.issuerId = issuerId;
            this.relayUrl = relayUrl;
        }
    }

    private static final class PersistedSession {
        String directoryUrl = "";
        String relayUrl = "";
        String issuerId = "";
        String appId = "yuri";
        String deviceSeedHex = "";
        String instanceId = "";
        String displayName = "Yuri Android";
        String accountId = "";
        String networkId = "";
        String appGrant = "";
        int membershipEpoch = 0;
        String pendingJoinRequestId = null;
        boolean allowLan = true;
        boolean allowRelay = true;
        boolean allowOfflineDirect = false;
        boolean usingBuiltInProfile = false;
    }

    private static final class DiscoveredOffer {
        TandemTransit.Route transit;
        final SwarmStreamTransport.OfferKey offerKey;
        final int generation;
        final String revision;
        final int major;
        final long expiresAt;
        final List<String> features;
        final Map<String, Object> metadata;
        final List<String[]> endpoints; // [path, address]

        DiscoveredOffer(SwarmStreamTransport.OfferKey offerKey, int generation, String revision, int major,
                        long expiresAt, List<String> features, Map<String, Object> metadata, List<String[]> endpoints) {
            this.offerKey = offerKey;
            this.generation = generation;
            this.revision = revision;
            this.major = major;
            this.expiresAt = expiresAt;
            this.features = features;
            this.metadata = metadata;
            this.endpoints = endpoints;
        }
    }

    private static final class StreamTask {
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final Socket[] socket = new Socket[1];

        void cancel() {
            cancelled.set(true);
            Socket s;
            synchronized (socket) { s = socket[0]; }
            if (s != null) {
                try { s.close(); } catch (Exception ignored) {}
            }
        }
    }

    private final ExecutorService worker = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "yuri-nsh-swarm");
        t.setDaemon(true);
        return t;
    });
    private final Object lock = new Object();
    private final Map<String, StreamTask> activeStreams = new ConcurrentHashMap<>();
    private final Set<String> watchedServices = new LinkedHashSet<>();
    private final Map<String, List<DiscoveredOffer>> cachedOffersByService = new ConcurrentHashMap<>();
    private final AtomicInteger eventsGeneration = new AtomicInteger(0);
    private volatile Thread eventsThread;
    private volatile RuntimeBridgeWebSocket eventsSocket;
    private TandemTransit transit;
    private SwarmStreamTransport.Traffic traffic = new SwarmStreamTransport.Traffic();
    private final List<Map<String, Object>> observeSamples = new ArrayList<>();
    private final File storageDir;
    private final BuiltInProfile builtInProfile;

    private volatile NshView view;
    private volatile Runnable onSessionRetired;
    private volatile boolean foreground;
    private long lifecycle;
    private volatile boolean destroyed;
    private PersistedSession session;
    private TandemCrypto.Keypair keypair;
    private List<Map<String, Object>> lastDevices = Collections.emptyList();
    private int lastPendingCount = 0;
    private String lastAccountState = "unconfigured";
    private int persistedWriteCountForTesting = 0;
    private int persistedClearCountForTesting = 0;
    private String lastPersistedJsonForTesting = null;

    private boolean netOnline = true;
    private String netTransportType = "wifi";
    private boolean netLanAllowed = true;
    private boolean netRelayAllowed = true;
    private boolean pathAllowsLan = true;
    private boolean pathAllowsRelay = true;
    private boolean relayDefault = true;
    private boolean netOfflineDirectAllowed = false;
    private boolean netExternalVpnActive = false;
    private Map<String, Object> networkBeforeSuspension;

    public SwarmNetworkBridge() {
        this(null, null);
    }

    public SwarmNetworkBridge(File storageDir) {
        this(storageDir, null);
    }

    public SwarmNetworkBridge(File storageDir, BuiltInProfile builtInProfile) {
        this.storageDir = storageDir;
        this.builtInProfile = validateBuiltInProfile(builtInProfile);
        loadPersistedSession();
        applyBuiltInProfileIfNeeded();
    }

    public static BuiltInProfile parseBuiltInProfileJson(String rawJson) {
        if (rawJson == null || rawJson.isBlank()) return null;
        try {
            Map<String, Object> obj = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(rawJson));
            if (obj == null) return null;
            return validateBuiltInProfile(new BuiltInProfile(
                nonNull(RuntimeBridgeJson.string(obj.get("directoryUrl"))),
                nonNull(RuntimeBridgeJson.string(obj.get("issuerId"))),
                nonNull(RuntimeBridgeJson.string(obj.get("relayUrl")))
            ));
        } catch (Exception ignored) {
            return null;
        }
    }

    private static boolean isHex64(String value) {
        if (value == null || value.length() != 64) return false;
        for (int i = 0; i < 64; i++) {
            char c = value.charAt(i);
            boolean ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!ok) return false;
        }
        return true;
    }

    private static boolean isLoopbackHost(String host) {
        if (host == null) return false;
        String h = host.trim().toLowerCase(Locale.ROOT);
        return "localhost".equals(h) || "127.0.0.1".equals(h) || "::1".equals(h) || "[::1]".equals(h);
    }

    private static String normalizeHttpUrl(String raw) {
        String t = trimmed(raw);
        if (t.isEmpty()) return null;
        try {
            java.net.URI u = java.net.URI.create(t);
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
            String host = u.getHost();
            if (host == null || host.isEmpty() || u.getUserInfo() != null) return null;
            if (!"https".equals(scheme) && !("http".equals(scheme) && isLoopbackHost(host))) {
                return null;
            }
            String s = u.toString();
            return s.endsWith("/") ? s.substring(0, s.length() - 1) : s;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String normalizeWsUrl(String raw) {
        String t = trimmed(raw);
        if (t.isEmpty()) return null;
        try {
            java.net.URI u = java.net.URI.create(t);
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
            String host = u.getHost();
            if (host == null || host.isEmpty() || u.getUserInfo() != null) return null;
            if (!"wss".equals(scheme) && !"https".equals(scheme)
                && !(("ws".equals(scheme) || "http".equals(scheme)) && isLoopbackHost(host))) {
                return null;
            }
            return u.toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static BuiltInProfile validateBuiltInProfile(BuiltInProfile candidate) {
        if (candidate == null) return null;
        String dir = normalizeHttpUrl(candidate.directoryUrl);
        if (dir == null) return null;
        String issuer = trimmed(candidate.issuerId).toLowerCase(Locale.ROOT);
        if (!isHex64(issuer)) return null;
        String relayRaw = trimmed(candidate.relayUrl);
        String relay = relayRaw.isEmpty() ? SwarmStreamTransport.deriveRelayUrl(dir) : normalizeWsUrl(relayRaw);
        if (relay == null || relay.isEmpty()) return null;
        return new BuiltInProfile(dir, issuer, relay);
    }

    private static String defaultHostDeviceName() {
        try {
            Class<?> buildCls = Class.forName("android.os.Build");
            Object model = buildCls.getField("MODEL").get(null);
            if (model instanceof String s && !s.trim().isEmpty()) {
                return s.trim();
            }
        } catch (Throwable ignored) {}
        return "Yuri Android";
    }

    private void applyBuiltInProfileIfNeeded() {
        if (builtInProfile == null) return;
        synchronized (lock) {
            if (session != null) {
                if (session.usingBuiltInProfile && session.appGrant.isEmpty() && session.pendingJoinRequestId == null) {
                    session.directoryUrl = builtInProfile.directoryUrl;
                    session.issuerId = builtInProfile.issuerId;
                    session.relayUrl = builtInProfile.relayUrl;
                    lastAccountState = "signed_out";
                }
                return;
            }
            TandemCrypto.Keypair kp = ensureKeypairLocked();
            PersistedSession s = new PersistedSession();
            s.directoryUrl = builtInProfile.directoryUrl;
            s.relayUrl = builtInProfile.relayUrl;
            s.issuerId = builtInProfile.issuerId;
            s.appId = "yuri";
            s.deviceSeedHex = kp.seedHex();
            s.instanceId = "android-" + TandemCrypto.randomHex(6);
            s.displayName = defaultHostDeviceName();
            s.allowRelay = relayDefault;
            s.usingBuiltInProfile = true;
            session = s;
            lastAccountState = "signed_out";
        }
    }

    // ---- Encrypted Persistence (Android KeyStore AES-GCM when available, in-memory fallback for JVM tests) ----

    private SecretKey loadOrCreateAndroidKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(KEYSTORE_ALIAS)) {
            return (SecretKey) ks.getKey(KEYSTORE_ALIAS, null);
        }
        Class<?> builderCls = Class.forName("android.security.keystore.KeyGenParameterSpec$Builder");
        Object builder = builderCls.getConstructor(String.class, int.class)
            .newInstance(KEYSTORE_ALIAS, 3 /* PURPOSE_ENCRYPT | PURPOSE_DECRYPT */);
        builderCls.getMethod("setBlockModes", String[].class).invoke(builder, (Object) new String[]{"GCM"});
        builderCls.getMethod("setEncryptionPaddings", String[].class).invoke(builder, (Object) new String[]{"NoPadding"});
        builderCls.getMethod("setKeySize", int.class).invoke(builder, 256);
        Object spec = builderCls.getMethod("build").invoke(builder);
        KeyGenerator kg = KeyGenerator.getInstance("AES", "AndroidKeyStore");
        kg.init((java.security.spec.AlgorithmParameterSpec) spec);
        return kg.generateKey();
    }

    private void loadPersistedSession() {
        if (storageDir == null) return;
        File f = new File(storageDir, SESSION_FILENAME);
        if (!f.exists()) return;
        relayDefault = false;
        netRelayAllowed = false;
        if (!f.isFile()) return;
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] combined = in.readAllBytes();
            if (combined.length < 13) return;
            SecretKey key = loadOrCreateAndroidKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, combined, 0, 12));
            byte[] plain = cipher.doFinal(combined, 12, combined.length - 12);
            Map<String, Object> obj = RuntimeBridgeJson.object(
                RuntimeBridgeJson.parse(new String(plain, StandardCharsets.UTF_8))
            );
            if (obj == null) return;
            String seedHex = RuntimeBridgeJson.string(obj.get("deviceSeedHex"));
            byte[] seed = TandemCrypto.fromHex(seedHex);
            if (seed == null || seed.length != 32) return;
            PersistedSession s = new PersistedSession();
            s.directoryUrl = nonNull(RuntimeBridgeJson.string(obj.get("directoryUrl")));
            s.relayUrl = nonNull(RuntimeBridgeJson.string(obj.get("relayUrl")));
            s.issuerId = nonNull(RuntimeBridgeJson.string(obj.get("issuerId")));
            s.appId = nonEmptyOr(RuntimeBridgeJson.string(obj.get("appId")), "yuri");
            s.deviceSeedHex = seedHex;
            s.instanceId = nonEmptyOr(RuntimeBridgeJson.string(obj.get("instanceId")), "android-" + TandemCrypto.randomHex(6));
            s.displayName = nonEmptyOr(RuntimeBridgeJson.string(obj.get("displayName")), "Yuri Android");
            s.accountId = nonNull(RuntimeBridgeJson.string(obj.get("accountId")));
            s.networkId = nonNull(RuntimeBridgeJson.string(obj.get("networkId")));
            s.appGrant = nonNull(RuntimeBridgeJson.string(obj.get("appGrant")));
            s.membershipEpoch = obj.get("membershipEpoch") instanceof Number n ? n.intValue() : 0;
            s.pendingJoinRequestId = RuntimeBridgeJson.string(obj.get("pendingJoinRequestId"));
            s.allowLan = !Boolean.FALSE.equals(obj.get("allowLan"));
            s.allowRelay = !obj.containsKey("allowRelay") || Boolean.TRUE.equals(obj.get("allowRelay"));
            s.allowOfflineDirect = Boolean.TRUE.equals(obj.get("allowOfflineDirect"));
            s.usingBuiltInProfile = Boolean.TRUE.equals(obj.get("usingBuiltInProfile"));
            synchronized (lock) {
                if (s.appGrant.isEmpty() || s.accountId.isEmpty() || s.networkId.isEmpty()) {
                    clearPersistedSessionLocked();
                    return;
                }
                this.keypair = TandemCrypto.keypairFromSeed(seed);
                this.session = s;
                relayDefault = true;
                this.netLanAllowed = s.allowLan;
                this.netRelayAllowed = s.allowRelay;
                this.netOfflineDirectAllowed = s.allowOfflineDirect;
                this.lastAccountState = "active";
            }
        } catch (Exception ignored) {
            // Corrupt or key-rotated store -> start cleanly unconfigured.
        }
    }

    int persistedWriteCountForTesting() {
        synchronized (lock) { return persistedWriteCountForTesting; }
    }

    int persistedClearCountForTesting() {
        synchronized (lock) { return persistedClearCountForTesting; }
    }

    String lastPersistedJsonForTesting() {
        synchronized (lock) { return lastPersistedJsonForTesting; }
    }

    private void savePersistedSessionLocked() {
        // Never persist unauthenticated/pending state or login tickets to disk.
        if (session == null || session.appGrant.isEmpty() || session.accountId.isEmpty() || session.networkId.isEmpty()) {
            return;
        }
        try {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("directoryUrl", session.directoryUrl);
            m.put("relayUrl", session.relayUrl);
            m.put("issuerId", session.issuerId);
            m.put("appId", session.appId);
            m.put("deviceSeedHex", session.deviceSeedHex);
            m.put("instanceId", session.instanceId);
            m.put("displayName", session.displayName);
            m.put("accountId", session.accountId);
            m.put("networkId", session.networkId);
            m.put("appGrant", session.appGrant);
            m.put("membershipEpoch", session.membershipEpoch);
            if (session.pendingJoinRequestId != null) m.put("pendingJoinRequestId", session.pendingJoinRequestId);
            m.put("allowLan", session.allowLan);
            m.put("allowRelay", session.allowRelay);
            m.put("allowOfflineDirect", session.allowOfflineDirect);
            m.put("usingBuiltInProfile", session.usingBuiltInProfile);

            String encoded = RuntimeBridgeJson.stringify(m);
            persistedWriteCountForTesting++;
            lastPersistedJsonForTesting = encoded;
            if (storageDir == null) return;

            byte[] plain = encoded.getBytes(StandardCharsets.UTF_8);
            SecretKey key = loadOrCreateAndroidKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key);
            byte[] iv = cipher.getIV();
            byte[] ct = cipher.doFinal(plain);
            byte[] combined = new byte[iv.length + ct.length];
            System.arraycopy(iv, 0, combined, 0, iv.length);
            System.arraycopy(ct, 0, combined, iv.length, ct.length);
            File f = new File(storageDir, SESSION_FILENAME);
            try (FileOutputStream out = new FileOutputStream(f)) {
                out.write(combined);
            }
        } catch (Exception ignored) {
            // Non-Android JVM test harness does not have AndroidKeyStore; keep in-memory state.
        }
    }

    private void clearPersistedSessionLocked() {
        persistedClearCountForTesting++;
        lastPersistedJsonForTesting = null;
        if (storageDir == null) return;
        File f = new File(storageDir, SESSION_FILENAME);
        if (f.exists()) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
    }

    private TandemCrypto.Keypair ensureKeypairLocked() {
        if (keypair == null) keypair = TandemCrypto.generateKeypair();
        return keypair;
    }

    // ---- Host Wiring & Lifecycle ----

    public void install(NshView target) {
        this.view = target;
        target.handle("swarm.status", (data, reply) -> async(reply, this::fetchStatusSnapshot));
        target.handle("swarm.configure", (data, reply) -> async(reply, () -> handleConfigure(data)));
        target.handle("swarm.network.state", (data, reply) -> async(reply, this::networkSnapshot));
        target.handle("swarm.watch", (data, reply) -> async(reply, () -> handleWatch(data)));
        target.handle("swarm.unwatch", (data, reply) -> async(reply, () -> handleUnwatch(data)));
        target.handle("swarm.request", (data, reply) -> async(reply, () -> handleRequest(data)));
        target.handle("swarm.stream.open", (data, reply) -> async(reply, () -> handleStreamOpen(data)));
        target.handle("swarm.stream.close", (data, reply) -> async(reply, () -> handleStreamClose(data)));
        target.handle("swarm.observe", (data, reply) -> async(reply, () -> observeSnapshot(data)));

        String[] actions = {"register", "signIn", "createLoginTicket", "redeemLoginTicket", "listPending", "approve", "reject", "revoke", "recover", "signOut", "claimDecision"};
        for (String action : actions) {
            target.handle("swarm.account." + action, (data, reply) -> async(reply, () -> handleAccountAction(action, data)));
        }
    }

    public void updateNetworkState(boolean online, String transportType, boolean lanAllowed,
                                   boolean relayAllowed, boolean offlineDirectAllowed, boolean externalVpnActive) {
        applyNetworkPath(online, transportType, externalVpnActive, lanAllowed, relayAllowed, offlineDirectAllowed);
    }

    void onDefaultNetworkChanged(boolean online, String transportType, boolean externalVpnActive) {
        applyNetworkPath(online, transportType, externalVpnActive, null, null, null);
    }

    private void applyNetworkPath(boolean online, String transportType, boolean externalVpnActive,
                                  Boolean lanAllowed, Boolean relayAllowed, Boolean offlineDirectAllowed) {
        Map<String, Object> snapshot;
        boolean becameOnline;
        List<String> servicesToRefresh = Collections.emptyList();
        synchronized (lock) {
            if (destroyed) return;
            if (lanAllowed != null) pathAllowsLan = lanAllowed;
            if (relayAllowed != null) pathAllowsRelay = relayAllowed;
            boolean lan = pathAllowsLan && (session == null || session.allowLan);
            boolean relay = pathAllowsRelay && (session == null ? relayDefault : session.allowRelay);
            boolean offline = offlineDirectAllowed == null ? netOfflineDirectAllowed : offlineDirectAllowed;
            String type = transportType == null ? "none" : transportType;
            if (netOnline == online && netTransportType.equals(type) && netExternalVpnActive == externalVpnActive
                && netLanAllowed == lan && netRelayAllowed == relay && netOfflineDirectAllowed == offline) return;
            becameOnline = !this.netOnline && online;
            this.netOnline = online;
            netTransportType = type;
            netLanAllowed = lan;
            netRelayAllowed = relay;
            netOfflineDirectAllowed = offline;
            this.netExternalVpnActive = externalVpnActive;
            if (transit != null) transit.networkChanged(relay, lan);
            if (!foreground) return;
            snapshot = networkSnapshotLocked();
            if (becameOnline && foreground && !destroyed && session != null && !session.appGrant.isEmpty() && !watchedServices.isEmpty()) {
                servicesToRefresh = new ArrayList<>(watchedServices);
            }
        }
        NshView target = view;
        if (target != null) target.send("swarm.network.changed", snapshot);
        if (becameOnline && foreground && !destroyed) {
            startEventsSubscriptionIfNeeded();
            if (!servicesToRefresh.isEmpty()) {
                final List<String> refreshList = servicesToRefresh;
                worker.execute(() -> refreshWatchedServicesSnapshot(refreshList));
            }
        }
    }

    public void setForeground(boolean active) {
        Map<String, Object> changed = null;
        synchronized (lock) {
            if (destroyed || foreground == active) return;
            foreground = active;
            if (!active) {
                lifecycle++;
                networkBeforeSuspension = networkSnapshotLocked();
            } else if (networkBeforeSuspension != null) {
                Map<String, Object> current = networkSnapshotLocked();
                if (!current.equals(networkBeforeSuspension)) changed = current;
                networkBeforeSuspension = null;
            }
        }
        if (!active) {
            for (Map.Entry<String, StreamTask> entry : activeStreams.entrySet()) {
                if (!activeStreams.remove(entry.getKey(), entry.getValue())) continue;
                entry.getValue().cancel();
                NshView target = view;
                if (target != null) {
                    target.send("swarm.stream.closed", Map.of("streamId", entry.getKey(), "reason", "suspended"));
                }
            }
            stopEventsSubscription();
        } else {
            NshView target = view;
            if (target != null && changed != null) target.send("swarm.network.changed", changed);
            startEventsSubscriptionIfNeeded();
        }
    }

    public void setOnSessionRetired(Runnable listener) {
        this.onSessionRetired = listener;
    }

    public CredentialSnapshot currentCredentialSnapshot() {
        synchronized (lock) {
            if (!foreground || destroyed || session == null || keypair == null || session.appGrant == null || session.appGrant.isEmpty()
                || session.accountId == null || session.accountId.isEmpty()
                || session.networkId == null || session.networkId.isEmpty()) {
                return null;
            }
            SwarmStreamTransport.Principal caller = new SwarmStreamTransport.Principal(
                session.issuerId, session.accountId, session.networkId, session.appId,
                keypair.pkHex(), session.instanceId
            );
            return new CredentialSnapshot(
                caller, keypair.seed.clone(), session.appGrant, session.directoryUrl,
                netLanAllowed, netRelayAllowed
            );
        }
    }

    TandemTransit.Route desktopRelay(String device, String instance, String offer, int version, String revision) {
        List<DiscoveredOffer> offers = cachedOffersByService.get("desktop");
        if (offers == null) return null;
        for (DiscoveredOffer item : offers) {
            if (item.offerKey.deviceId.equals(device) && item.offerKey.instanceId.equals(instance)
                && item.offerKey.offerId.equals(offer) && item.generation == version && item.revision.equals(revision)) {
                return item.transit;
            }
        }
        return null;
    }

    private void retireActiveConnections(String reason) {
        synchronized (lock) { lifecycle++; }
        for (Map.Entry<String, StreamTask> entry : activeStreams.entrySet()) {
            if (!activeStreams.remove(entry.getKey(), entry.getValue())) continue;
            entry.getValue().cancel();
            NshView target = view;
            if (target != null) {
                target.send("swarm.stream.closed", Map.of("streamId", entry.getKey(), "reason", reason));
            }
        }
        stopEventsSubscription();
        synchronized (lock) {
            traffic = new SwarmStreamTransport.Traffic();
            observeSamples.clear();
            watchedServices.clear();
            cachedOffersByService.clear();
        }
        Runnable retired = onSessionRetired;
        if (retired != null) {
            try { retired.run(); } catch (Exception ignored) {}
        }
        if (!"shutdown".equals(reason)) {
            NshView target = view;
            if (target != null) {
                String accountState;
                synchronized (lock) { accountState = lastAccountState; }
                target.send("swarm.status.changed", Map.of("reason", reason, "accountState", accountState));
            }
        }
    }

    public void shutdown() {
        if (destroyed) return;
        destroyed = true;
        retireActiveConnections("shutdown");
        view = null;
        worker.shutdownNow();
    }

    private void revokeCurrentSession(String grant, int eventsToken) {
        synchronized (lock) {
            if (destroyed || session == null || session.appGrant.isEmpty()) return;
            if (grant != null ? !grant.equals(session.appGrant) : eventsGeneration.get() != eventsToken) return;
            session.appGrant = "";
            clearPersistedSessionLocked();
            lastAccountState = "revoked";
            lastDevices = Collections.emptyList();
            lastPendingCount = 0;
        }
        retireActiveConnections("revoked");
    }

    private interface Work { Object run() throws Exception; }

    private void async(NshHostReply reply, Work work) {
        if (destroyed) {
            reply.reject("unavailable: bridge destroyed");
            return;
        }
        worker.execute(() -> {
            try {
                reply.resolve(work.run());
            } catch (SwarmStreamTransport.SwarmException e) {
                reply.reject(e.getMessage());
            } catch (Exception e) {
                reply.reject("unavailable: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            }
        });
    }

    private Map<String, Object> networkSnapshot() {
        synchronized (lock) {
            return networkSnapshotLocked();
        }
    }

    private Map<String, Object> networkSnapshotLocked() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("online", netOnline);
        out.put("transportType", netTransportType);
        out.put("lanAllowed", netLanAllowed);
        out.put("relayAllowed", netRelayAllowed);
        out.put("offlineDirectAllowed", netOfflineDirectAllowed);
        out.put("externalVpnActive", netExternalVpnActive);
        return out;
    }

    // ---- Configure & Authoritative Status ----

    private Map<String, Object> handleConfigure(Object input) throws SwarmStreamTransport.SwarmException {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        if (body == null) body = Collections.emptyMap();
        boolean useBuiltIn = Boolean.TRUE.equals(body.get("useBuiltIn"));
        String requestedApp = trimmed(RuntimeBridgeJson.string(body.get("appId")));
        String defaultName;
        synchronized (lock) {
            defaultName = session != null && !session.displayName.isEmpty() ? session.displayName : defaultHostDeviceName();
        }
        String displayName = nonEmptyOr(trimmed(RuntimeBridgeJson.string(body.get("displayName"))), defaultName);

        String directoryUrl;
        String relayUrl;
        String issuerId;
        boolean usingBuiltIn;

        if (useBuiltIn) {
            if (builtInProfile == null) {
                throw new SwarmStreamTransport.SwarmException("unavailable", "No built-in Tandem profile available");
            }
            directoryUrl = builtInProfile.directoryUrl;
            relayUrl = builtInProfile.relayUrl;
            issuerId = builtInProfile.issuerId;
            usingBuiltIn = true;
        } else {
            directoryUrl = normalizeHttpUrl(RuntimeBridgeJson.string(body.get("directoryUrl")));
            if (directoryUrl == null) {
                throw new SwarmStreamTransport.SwarmException("denied", "Valid http/https directoryUrl is required");
            }
            String rawIssuer = trimmed(RuntimeBridgeJson.string(body.get("issuerId"))).toLowerCase(Locale.ROOT);
            String rawRelay = trimmed(RuntimeBridgeJson.string(body.get("relayUrl")));

            if (builtInProfile != null
                && builtInProfile.directoryUrl.equals(directoryUrl)
                && (rawIssuer.isEmpty() || rawIssuer.equals(builtInProfile.issuerId))) {
                issuerId = builtInProfile.issuerId;
                if (rawRelay.isEmpty()) {
                    relayUrl = builtInProfile.relayUrl;
                } else {
                    relayUrl = normalizeWsUrl(rawRelay);
                    if (relayUrl == null) {
                        throw new SwarmStreamTransport.SwarmException("denied", "Valid ws/wss relayUrl is required");
                    }
                }
                usingBuiltIn = relayUrl.equals(builtInProfile.relayUrl);
            } else {
                // Default security policy: never send credentials to an unverified directory.
                if (!isHex64(rawIssuer)) {
                    throw new SwarmStreamTransport.SwarmException("denied",
                        "Pinned issuerId (64-hex) is required for custom directory; refusing to trust unverified server");
                }
                Map<String, Object> info = SwarmStreamTransport.fetchIssuerInfo(directoryUrl);
                String serverIssuer = trimmed(RuntimeBridgeJson.string(info.get("issuerId"))).toLowerCase(Locale.ROOT);
                if (!Boolean.TRUE.equals(info.get("ok")) || !rawIssuer.equals(serverIssuer)) {
                    throw new SwarmStreamTransport.SwarmException("denied",
                        "Directory issuerId mismatch; refusing to send credentials to unverified server");
                }
                issuerId = rawIssuer;
                if (rawRelay.isEmpty()) {
                    relayUrl = SwarmStreamTransport.deriveRelayUrl(directoryUrl);
                } else {
                    relayUrl = normalizeWsUrl(rawRelay);
                    if (relayUrl == null) {
                        throw new SwarmStreamTransport.SwarmException("denied", "Valid ws/wss relayUrl is required");
                    }
                }
                usingBuiltIn = false;
            }
        }

        boolean directoryChanged = false;
        boolean identityChanged;
        boolean activateTransit;
        synchronized (lock) {
            TandemCrypto.Keypair kp = ensureKeypairLocked();
            String requestedInst = trimmed(RuntimeBridgeJson.string(body.get("instanceId")));
            boolean sameDir = session != null && directoryUrl.equals(session.directoryUrl) && issuerId.equals(session.issuerId);
            directoryChanged = session != null && !sameDir;
            PersistedSession next = new PersistedSession();
            next.directoryUrl = directoryUrl;
            next.relayUrl = relayUrl;
            next.issuerId = issuerId;
            next.appId = nonEmptyOr(requestedApp, sameDir ? session.appId : "yuri");
            next.deviceSeedHex = kp.seedHex();
            next.instanceId = !requestedInst.isEmpty() ? requestedInst
                : (session != null && !session.instanceId.isEmpty() ? session.instanceId : "android-" + TandemCrypto.randomHex(6));
            next.displayName = displayName;
            identityChanged = sameDir && (!next.instanceId.equals(session.instanceId) || !next.appId.equals(session.appId));
            if ((directoryChanged || identityChanged) && transit != null) transit.invalidate();
            if (sameDir && !identityChanged) {
                next.accountId = session.accountId;
                next.networkId = session.networkId;
                next.appGrant = session.appGrant;
                next.membershipEpoch = session.membershipEpoch;
                next.pendingJoinRequestId = session.pendingJoinRequestId;
            }
            next.allowLan = body.containsKey("allowLan") ? Boolean.TRUE.equals(body.get("allowLan")) : !sameDir || session.allowLan;
            next.allowRelay = body.containsKey("allowRelay") ? Boolean.TRUE.equals(body.get("allowRelay")) : (sameDir ? session.allowRelay : relayDefault);
            next.allowOfflineDirect = body.containsKey("allowOfflineDirect") ? Boolean.TRUE.equals(body.get("allowOfflineDirect")) : sameDir && session.allowOfflineDirect;
            next.usingBuiltInProfile = usingBuiltIn;
            boolean hadActiveSession = session != null && !session.appGrant.isEmpty();
            activateTransit = !netRelayAllowed && next.allowRelay && pathAllowsRelay && transit == null
                && !next.appGrant.isEmpty() && TandemCrypto.supportsTransit();
            session = next;
            if (transit != null && (netLanAllowed != (next.allowLan && pathAllowsLan) || netRelayAllowed != (next.allowRelay && pathAllowsRelay))) {
                transit.networkChanged(next.allowRelay && pathAllowsRelay, next.allowLan && pathAllowsLan);
            }
            netLanAllowed = next.allowLan && pathAllowsLan;
            netRelayAllowed = next.allowRelay && pathAllowsRelay;
            netOfflineDirectAllowed = next.allowOfflineDirect;
            lastAccountState = !next.appGrant.isEmpty() ? "active" : (next.pendingJoinRequestId != null ? "pending" : "signed_out");
            if (!next.appGrant.isEmpty()) {
                savePersistedSessionLocked();
            } else if (hadActiveSession) {
                clearPersistedSessionLocked();
            }
        }
        if (directoryChanged || identityChanged) {
            retireActiveConnections(directoryChanged ? "directory_changed" : "account_switched");
        } else if (activateTransit) {
            stopEventsSubscription();
            startEventsSubscriptionIfNeeded();
        }
        return fetchStatusSnapshot();
    }

    private SwarmStreamTransport.Principal currentPrincipalLocked() {
        if (session == null || keypair == null || session.issuerId.isEmpty()
            || session.accountId.isEmpty() || session.networkId.isEmpty()) return null;
        return new SwarmStreamTransport.Principal(
            session.issuerId, session.accountId, session.networkId,
            session.appId, keypair.pkHex(), session.instanceId
        );
    }

    private Map<String, Object> fetchStatusSnapshot() {
        String dirUrl;
        String issuerId;
        String accountId;
        String networkId;
        String appGrant;
        String deviceId;
        String instanceId;
        String pendingJoinId;
        byte[] deviceSeed;
        int epoch;
        boolean usingBuiltIn;
        synchronized (lock) {
            if (session == null || keypair == null || session.directoryUrl.isEmpty() || !isHex64(session.issuerId)) {
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("available", false);
                out.put("connected", false);
                out.put("accountState", "unconfigured");
                out.put("hasBuiltInProfile", builtInProfile != null);
                out.put("usingBuiltInProfile", false);
                out.put("devices", Collections.emptyList());
                out.put("reason", "unconfigured");
                out.put("vpnFree", true);
                return out;
            }
            dirUrl = session.directoryUrl;
            issuerId = session.issuerId;
            accountId = session.accountId;
            networkId = session.networkId;
            appGrant = session.appGrant;
            deviceId = keypair.pkHex();
            deviceSeed = keypair.seed;
            instanceId = session.instanceId;
            pendingJoinId = session.pendingJoinRequestId;
            epoch = session.membershipEpoch;
            usingBuiltIn = session.usingBuiltInProfile;
        }

        if (accountId.isEmpty() || appGrant.isEmpty()) {
            String state;
            synchronized (lock) {
                state = pendingJoinId != null ? "pending" : "revoked".equals(lastAccountState) ? "revoked" : "signed_out";
            }
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("available", true);
            out.put("connected", false);
            out.put("accountState", state);
            out.put("directoryUrl", dirUrl);
            out.put("issuerId", issuerId);
            out.put("hasBuiltInProfile", builtInProfile != null);
            out.put("usingBuiltInProfile", usingBuiltIn);
            out.put("deviceId", deviceId);
            out.put("instanceId", instanceId);
            out.put("membershipEpoch", epoch);
            out.put("devices", Collections.emptyList());
            out.put("pendingCount", 0);
            out.put("reason", "pending".equals(state) ? "pending_approval" : state);
            if (pendingJoinId != null) out.put("pendingJoinRequestId", pendingJoinId);
            if (!accountId.isEmpty()) out.put("accountId", accountId);
            if (!networkId.isEmpty()) out.put("networkId", networkId);
            out.put("vpnFree", true);
            return out;
        }

        boolean connected = false;
        String reason = null;
        try {
            Map<String, Object> req = new LinkedHashMap<>();
            req.put("op", "account_status");
            req.put("accountId", accountId);
            req.put("networkId", networkId);
            req.put("appId", session != null ? session.appId : "yuri");
            req.put("deviceId", deviceId);
            req.put("instanceId", instanceId);
            req.put("appGrant", appGrant);
            Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
            if (Boolean.TRUE.equals(res.get("ok"))) {
                int newEpoch = res.get("membershipEpoch") instanceof Number n ? n.intValue() : epoch;
                int pendingCount = res.get("pendingCount") instanceof Number n ? n.intValue() : 0;
                List<Map<String, Object>> devices = new ArrayList<>();
                boolean selfRevoked = false;
                Object rawDevs = res.get("devices");
                if (rawDevs instanceof List<?> list) {
                    for (Object item : list) {
                        Map<String, Object> d = RuntimeBridgeJson.object(item);
                        if (d == null) continue;
                        String dId = nonNull(RuntimeBridgeJson.string(d.get("deviceId")));
                        if (Boolean.TRUE.equals(d.get("revoked"))) {
                            if (dId.equals(deviceId)) selfRevoked = true;
                            continue;
                        }
                        Map<String, Object> dev = new LinkedHashMap<>();
                        dev.put("deviceId", dId);
                        dev.put("name", nonEmptyOr(RuntimeBridgeJson.string(d.get("displayName")), dId));
                        dev.put("online", Boolean.TRUE.equals(d.get("active")));
                        dev.put("role", nonEmptyOr(RuntimeBridgeJson.string(d.get("role")), "member"));
                        dev.put("services", cachedServicesForDevice(dId));
                        if (d.get("mirrorReady") instanceof Boolean explicitReady) {
                            dev.put("mirrorReady", explicitReady);
                        } else {
                            Boolean cachedReady = cachedMirrorReadyForDevice(dId);
                            if (cachedReady != null) dev.put("mirrorReady", cachedReady);
                        }
                        devices.add(dev);
                    }
                }
                synchronized (lock) {
                    if (session == null || !session.appGrant.equals(appGrant) || destroyed) throw new IllegalStateException("Session retired");
                    session.membershipEpoch = newEpoch;
                    if (!selfRevoked) savePersistedSessionLocked();
                    lastDevices = devices;
                    lastPendingCount = pendingCount;
                    lastAccountState = selfRevoked ? "revoked" : "active";
                }
                connected = !selfRevoked;
                if (selfRevoked) {
                    reason = "revoked";
                    revokeCurrentSession(appGrant, 0);
                }
            } else {
                reason = nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "unavailable");
                if ("revoked".equals(reason)) revokeCurrentSession(appGrant, 0);
            }
        } catch (Exception e) {
            reason = "offline";
        }

        synchronized (lock) {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("available", true);
            out.put("connected", connected);
            out.put("accountState", lastAccountState);
            out.put("directoryUrl", dirUrl);
            out.put("issuerId", issuerId);
            out.put("hasBuiltInProfile", builtInProfile != null);
            out.put("usingBuiltInProfile", session != null && session.usingBuiltInProfile);
            out.put("membershipEpoch", session != null ? session.membershipEpoch : epoch);
            out.put("pendingCount", lastPendingCount);
            SwarmStreamTransport.Principal p = currentPrincipalLocked();
            if (p != null) out.put("self", p.toMap());
            out.put("devices", lastDevices);
            if (reason != null) out.put("reason", reason);
            out.put("vpnFree", true);
            return out;
        }
    }

    private Boolean cachedMirrorReadyForDevice(String deviceId) {
        List<DiscoveredOffer> offers = cachedOffersByService.get("catalog");
        if (offers == null) return null;
        boolean sawFalse = false;
        for (DiscoveredOffer off : offers) {
            if (!deviceId.equals(off.offerKey.deviceId)) continue;
            Object raw = off.metadata.get("mirrorReady");
            if (raw instanceof Boolean ready) {
                if (ready) return Boolean.TRUE;
                sawFalse = true;
            }
        }
        return sawFalse ? Boolean.FALSE : null;
    }

    private List<String> cachedServicesForDevice(String deviceId) {
        Set<String> found = new LinkedHashSet<>();
        for (Map.Entry<String, List<DiscoveredOffer>> entry : cachedOffersByService.entrySet()) {
            for (DiscoveredOffer off : entry.getValue()) {
                if (deviceId.equals(off.offerKey.deviceId)) {
                    found.add(entry.getKey());
                    break;
                }
            }
        }
        List<String> list = new ArrayList<>(found);
        Collections.sort(list);
        return list;
    }

    // ---- Account Lifecycle ----

    private static String mapLoginTicketErrorCode(String raw) {
        if (raw == null || raw.isEmpty()) return "denied";
        if ("expired".equals(raw)) return "ticket_expired";
        if ("invalid_arg".equals(raw)) return "invalid_argument";
        return raw;
    }

    private static long parsePositiveLong(Object raw) {
        if (raw instanceof Number n) {
            double d = n.doubleValue();
            if (Double.isFinite(d) && d > 0 && Math.floor(d) == d) {
                return n.longValue();
            }
        }
        return -1L;
    }

    private Map<String, Object> handleAccountAction(String action, Object input) throws SwarmStreamTransport.SwarmException {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        if (body == null) body = Collections.emptyMap();

        boolean isTicketAction = "createLoginTicket".equals(action) || "redeemLoginTicket".equals(action);
        // Login tickets strictly use the already-configured trusted directory and never override directory or issuer.
        if (!isTicketAction) {
            boolean wantsBuiltIn = Boolean.TRUE.equals(body.get("useBuiltIn"));
            String inlineDir = trimmed(RuntimeBridgeJson.string(body.get("directoryUrl")));
            if (wantsBuiltIn || !inlineDir.isEmpty()) {
                handleConfigure(body);
            }
        }

        if ("createLoginTicket".equals(action)) {
            if (!body.isEmpty()) {
                throw new SwarmStreamTransport.SwarmException("invalid_argument", "createLoginTicket does not accept parameters");
            }
        } else if ("redeemLoginTicket".equals(action)) {
            Set<String> allowedKeys = Set.of("ticket", "issuerId", "displayName", "requestId");
            for (String key : body.keySet()) {
                if (!allowedKeys.contains(key)) {
                    throw new SwarmStreamTransport.SwarmException("invalid_argument", "Unexpected argument for redeemLoginTicket: " + key);
                }
            }
            Object rawTicket = body.get("ticket");
            if (!(rawTicket instanceof String) || !isHex64((String) rawTicket)) {
                throw new SwarmStreamTransport.SwarmException("invalid_ticket", "Login ticket must be a 64-character lowercase hex string");
            }
            Object rawIssuer = body.get("issuerId");
            if (!(rawIssuer instanceof String) || !isHex64((String) rawIssuer)) {
                throw new SwarmStreamTransport.SwarmException("invalid_argument", "issuerId must be a 64-character lowercase hex string");
            }
            if (body.containsKey("displayName") && body.get("displayName") != null && !(body.get("displayName") instanceof String)) {
                throw new SwarmStreamTransport.SwarmException("invalid_argument", "displayName must be a string");
            }
            if (body.containsKey("requestId")) {
                Object rawReqId = body.get("requestId");
                if (!(rawReqId instanceof String) || ((String) rawReqId).trim().isEmpty()) {
                    throw new SwarmStreamTransport.SwarmException("invalid_argument", "requestId must be a non-empty string");
                }
            }
        }

        String dirUrl;
        String issuerId;
        String appId;
        String deviceId;
        String instanceId;
        String defaultDisplayName;
        String currentAccountId;
        String currentNetworkId;
        String currentAppGrant;
        int currentEpoch;
        String currentPendingId;
        byte[] deviceSeed;
        byte[] devicePk;
        synchronized (lock) {
            if (session == null || keypair == null || session.directoryUrl.isEmpty() || !isHex64(session.issuerId)) {
                throw new SwarmStreamTransport.SwarmException("denied", "Verified Tandem directory is not configured");
            }
            dirUrl = session.directoryUrl;
            issuerId = session.issuerId;
            appId = session.appId;
            deviceId = keypair.pkHex();
            instanceId = session.instanceId;
            defaultDisplayName = session.displayName;
            currentAccountId = session.accountId;
            currentNetworkId = session.networkId;
            currentAppGrant = session.appGrant;
            currentEpoch = session.membershipEpoch;
            currentPendingId = session.pendingJoinRequestId;
            deviceSeed = keypair.seed;
            devicePk = keypair.publicKey;
        }

        String reqId = nonEmptyOr(trimmed(RuntimeBridgeJson.string(body.get("requestId"))),
            "android-" + action + "-" + System.currentTimeMillis() + "-" + TandemCrypto.randomHex(3));

        switch (action) {
            case "register": {
                String accountId = trimmed(RuntimeBridgeJson.string(body.get("accountId")));
                if (accountId.isEmpty()) throw new SwarmStreamTransport.SwarmException("denied", "accountId is required");
                String displayName = nonEmptyOr(trimmed(RuntimeBridgeJson.string(body.get("displayName"))), defaultDisplayName);
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", "register");
                req.put("requestId", reqId);
                req.put("accountId", accountId);
                req.put("appId", appId);
                req.put("deviceId", deviceId);
                req.put("instanceId", instanceId);
                req.put("displayName", displayName);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "denied"), "register failed");
                }
                Map<String, Object> membership = RuntimeBridgeJson.object(res.get("membership"));
                Map<String, Object> principal = membership != null ? RuntimeBridgeJson.object(membership.get("principal")) : null;
                String networkId = nonEmptyOr(RuntimeBridgeJson.string(res.get("network_id")),
                    principal != null ? nonNull(RuntimeBridgeJson.string(principal.get("networkId"))) : "");
                String appGrant = nonNull(RuntimeBridgeJson.string(res.get("app_grant")));
                String recoveryKey = nonNull(RuntimeBridgeJson.string(res.get("recovery_key")));
                int epoch = membership != null && membership.get("membershipEpoch") instanceof Number n ? n.intValue() : 1;

                if (!currentAccountId.isEmpty() && (!currentAccountId.equals(accountId) || !currentNetworkId.equals(networkId))) {
                    retireActiveConnections("account_switched");
                }
                Map<String, Object> selfMap;
                synchronized (lock) {
                    session.accountId = accountId;
                    session.networkId = networkId;
                    session.displayName = displayName;
                    session.appGrant = appGrant;
                    session.membershipEpoch = epoch;
                    session.pendingJoinRequestId = null;
                    lastAccountState = "active";
                    savePersistedSessionLocked();
                    SwarmStreamTransport.Principal p = currentPrincipalLocked();
                    selfMap = p != null ? p.toMap() : Collections.emptyMap();
                }
                startEventsSubscriptionIfNeeded();
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("state", "active");
                out.put("self", selfMap);
                if (membership != null) out.put("membership", membership);
                out.put("membershipEpoch", epoch);
                out.put("networkId", networkId);
                out.put("accountRecoveryKey", recoveryKey);
                out.put("vpnFree", true);
                return out;
            }
            case "signIn": {
                String accountId = trimmed(RuntimeBridgeJson.string(body.get("accountId")));
                String networkId = trimmed(RuntimeBridgeJson.string(body.get("networkId")));
                if (accountId.isEmpty() || networkId.isEmpty()) {
                    throw new SwarmStreamTransport.SwarmException("denied", "accountId and networkId are required");
                }
                String displayName = nonEmptyOr(trimmed(RuntimeBridgeJson.string(body.get("displayName"))), defaultDisplayName);
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", "sign_in");
                req.put("requestId", reqId);
                req.put("accountId", accountId);
                req.put("networkId", networkId);
                req.put("appId", appId);
                req.put("deviceId", deviceId);
                req.put("instanceId", instanceId);
                req.put("displayName", displayName);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "denied"), "signIn failed");
                }
                String state = nonEmptyOr(RuntimeBridgeJson.string(res.get("state")), "pending");
                Map<String, Object> membership = RuntimeBridgeJson.object(res.get("membership"));
                Map<String, Object> joinReq = RuntimeBridgeJson.object(res.get("join_request"));
                if (!currentAccountId.isEmpty() && (!currentAccountId.equals(accountId) || !currentNetworkId.equals(networkId))) {
                    retireActiveConnections("account_switched");
                }
                Map<String, Object> selfMap = Collections.emptyMap();
                int epoch = currentEpoch;
                synchronized (lock) {
                    session.accountId = accountId;
                    session.networkId = networkId;
                    session.displayName = displayName;
                    if ("active".equals(state) && membership != null) {
                        String g = RuntimeBridgeJson.string(res.get("app_grant"));
                        if (g != null && !g.isEmpty()) session.appGrant = g;
                        epoch = membership.get("membershipEpoch") instanceof Number n ? n.intValue() : Math.max(currentEpoch, 1);
                        session.membershipEpoch = epoch;
                        session.pendingJoinRequestId = null;
                        lastAccountState = "active";
                        SwarmStreamTransport.Principal p = currentPrincipalLocked();
                        if (p != null) selfMap = p.toMap();
                        savePersistedSessionLocked();
                    } else {
                        String jid = joinReq != null ? RuntimeBridgeJson.string(joinReq.get("requestId")) : reqId;
                        session.pendingJoinRequestId = "pending".equals(state) ? jid : null;
                        lastAccountState = state;
                    }
                }
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("state", state);
                out.put("deviceId", deviceId);
                out.put("instanceId", instanceId);
                if ("active".equals(state)) {
                    out.put("self", selfMap);
                    if (membership != null) out.put("membership", membership);
                    out.put("membershipEpoch", epoch);
                } else {
                    if (joinReq != null) out.put("joinRequest", joinReq);
                    if (res.get("decision") != null) out.put("decision", res.get("decision"));
                }
                out.put("vpnFree", true);
                return out;
            }
            case "createLoginTicket": {
                if (currentAccountId.isEmpty() || currentNetworkId.isEmpty() || currentAppGrant.isEmpty()) {
                    String currentState;
                    synchronized (lock) { currentState = lastAccountState; }
                    if ("revoked".equals(currentState)) {
                        throw new SwarmStreamTransport.SwarmException("revoked", "Device has been revoked");
                    }
                    throw new SwarmStreamTransport.SwarmException("not_signed_in", "Sign in before creating a login ticket");
                }
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", "create_login_ticket");
                req.put("accountId", currentAccountId);
                req.put("networkId", currentNetworkId);
                req.put("appId", appId);
                req.put("deviceId", deviceId);
                req.put("instanceId", instanceId);
                req.put("appGrant", currentAppGrant);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    String errCode = mapLoginTicketErrorCode(RuntimeBridgeJson.string(res.get("error")));
                    if ("revoked".equals(errCode)) {
                        synchronized (lock) {
                            if (session != null) session.appGrant = "";
                            lastAccountState = "revoked";
                            clearPersistedSessionLocked();
                        }
                        retireActiveConnections("revoked");
                    }
                    throw new SwarmStreamTransport.SwarmException(errCode, "createLoginTicket failed");
                }
                String ticket = RuntimeBridgeJson.string(res.get("ticket"));
                long expiresAt = parsePositiveLong(res.get("expiresAt"));
                if (!isHex64(ticket) || expiresAt <= 0L) {
                    throw new SwarmStreamTransport.SwarmException("unavailable", "Directory returned invalid login ticket");
                }
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("ticket", ticket);
                out.put("expiresAt", expiresAt);
                out.put("issuerId", issuerId);
                return out;
            }
            case "redeemLoginTicket": {
                String ticket = (String) body.get("ticket");
                String providedIssuerId = (String) body.get("issuerId");
                // Verify trusted issuerId and refuse implicit account switching BEFORE submitting the ticket.
                if (!issuerId.equals(providedIssuerId)) {
                    throw new SwarmStreamTransport.SwarmException("issuer_mismatch",
                        "Login ticket issuer does not match trusted directory");
                }
                if (!currentAppGrant.isEmpty()) {
                    throw new SwarmStreamTransport.SwarmException("already_signed_in",
                        "Already signed in; sign out before redeeming a login ticket");
                }
                String displayName = nonEmptyOr(trimmed(RuntimeBridgeJson.string(body.get("displayName"))), defaultDisplayName);
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", "redeem_login_ticket");
                req.put("ticket", ticket);
                req.put("requestId", reqId);
                req.put("appId", appId);
                req.put("deviceId", deviceId);
                req.put("instanceId", instanceId);
                req.put("displayName", displayName);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    String errCode = mapLoginTicketErrorCode(RuntimeBridgeJson.string(res.get("error")));
                    throw new SwarmStreamTransport.SwarmException(errCode, "redeemLoginTicket failed");
                }
                String accountId = trimmed(RuntimeBridgeJson.string(res.get("accountId")));
                String networkId = trimmed(RuntimeBridgeJson.string(res.get("networkId")));
                if (accountId.isEmpty() || networkId.isEmpty()) {
                    throw new SwarmStreamTransport.SwarmException("unavailable", "Directory returned incomplete login ticket response");
                }
                String state = nonEmptyOr(RuntimeBridgeJson.string(res.get("state")), "pending");
                String rawGrant = nonNull(RuntimeBridgeJson.string(res.get("app_grant")));
                if ("active".equals(state) || !rawGrant.isEmpty()) {
                    throw new SwarmStreamTransport.SwarmException("denied", "Login ticket redemption must remain pending approval");
                }
                Map<String, Object> joinReq = RuntimeBridgeJson.object(res.get("join_request"));
                String jid = joinReq != null ? nonEmptyOr(RuntimeBridgeJson.string(joinReq.get("requestId")), reqId) : reqId;
                synchronized (lock) {
                    session.accountId = accountId;
                    session.networkId = networkId;
                    session.displayName = displayName;
                    session.appGrant = "";
                    session.pendingJoinRequestId = "pending".equals(state) ? jid : null;
                    lastAccountState = state;
                    // Unlogged-in / pending state is kept in memory only; never persisted to disk.
                }
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("state", state);
                out.put("accountId", accountId);
                out.put("networkId", networkId);
                out.put("deviceId", deviceId);
                out.put("instanceId", instanceId);
                if (joinReq != null) out.put("joinRequest", joinReq);
                if (res.get("decision") != null) out.put("decision", res.get("decision"));
                out.put("vpnFree", true);
                return out;
            }
            case "claimDecision": {
                String joinRequestId = nonEmptyOr(trimmed(RuntimeBridgeJson.string(body.get("joinRequestId"))), nonNull(currentPendingId));
                if (joinRequestId.isEmpty() || currentAccountId.isEmpty()) {
                    throw new SwarmStreamTransport.SwarmException("denied", "No pending joinRequestId to claim");
                }
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", "claim_decision");
                req.put("accountId", currentAccountId);
                req.put("joinRequestId", joinRequestId);
                req.put("deviceId", deviceId);
                req.put("appId", appId);
                req.put("instanceId", instanceId);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "denied"), "claimDecision failed");
                }
                String state = nonEmptyOr(RuntimeBridgeJson.string(res.get("state")), "pending");
                Map<String, Object> decision = RuntimeBridgeJson.object(res.get("decision"));
                Map<String, Object> membership = RuntimeBridgeJson.object(res.get("membership"));
                String unsealedGrant = null;
                if ("active".equals(state) && decision != null) {
                    String sealedGrant = RuntimeBridgeJson.string(decision.get("sealedGrant"));
                    if (sealedGrant != null && !sealedGrant.isEmpty()) {
                        // Real libsodium crypto_box_seal_open unsealing!
                        unsealedGrant = TandemCrypto.unsealHex(deviceSeed, devicePk, sealedGrant);
                    }
                }
                Map<String, Object> selfMap = Collections.emptyMap();
                int epoch = currentEpoch;
                synchronized (lock) {
                    if ("active".equals(state) && membership != null) {
                        if (unsealedGrant != null && !unsealedGrant.isEmpty()) session.appGrant = unsealedGrant;
                        epoch = membership.get("membershipEpoch") instanceof Number n ? n.intValue() : Math.max(currentEpoch, 1);
                        session.membershipEpoch = epoch;
                        session.pendingJoinRequestId = null;
                        lastAccountState = "active";
                        SwarmStreamTransport.Principal p = currentPrincipalLocked();
                        if (p != null) selfMap = p.toMap();
                        savePersistedSessionLocked();
                    } else if ("rejected".equals(state) || "expired".equals(state)) {
                        session.pendingJoinRequestId = null;
                        session.accountId = "";
                        session.networkId = "";
                        session.appGrant = "";
                        lastAccountState = state;
                        clearPersistedSessionLocked();
                    }
                }
                if ("active".equals(state)) {
                    startEventsSubscriptionIfNeeded();
                }
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("state", state);
                if ("active".equals(state)) {
                    out.put("self", selfMap);
                    if (membership != null) out.put("membership", membership);
                    out.put("membershipEpoch", epoch);
                }
                if (decision != null) out.put("decision", decision);
                out.put("vpnFree", true);
                return out;
            }
            case "listPending": {
                if (currentAccountId.isEmpty()) return Map.of("requests", Collections.emptyList());
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", "list_pending");
                req.put("accountId", currentAccountId);
                req.put("networkId", currentNetworkId);
                req.put("appId", appId);
                req.put("deviceId", deviceId);
                req.put("instanceId", instanceId);
                req.put("appGrant", currentAppGrant);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "denied"), "listPending failed");
                }
                Object reqs = res.get("requests");
                return Map.of("requests", reqs instanceof List<?> ? reqs : Collections.emptyList());
            }
            case "approve":
            case "reject": {
                String joinRequestId = trimmed(RuntimeBridgeJson.string(body.get("joinRequestId")));
                if (joinRequestId.isEmpty()) throw new SwarmStreamTransport.SwarmException("denied", "joinRequestId is required");
                int expectedEpoch = body.get("expectedEpoch") instanceof Number n ? n.intValue() : currentEpoch;
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", action);
                req.put("requestId", reqId);
                req.put("accountId", currentAccountId);
                req.put("networkId", currentNetworkId);
                req.put("deviceId", deviceId);
                req.put("appId", appId);
                req.put("instanceId", instanceId);
                req.put("appGrant", currentAppGrant);
                req.put("joinRequestId", joinRequestId);
                req.put("expectedEpoch", expectedEpoch);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "denied"), action + " failed");
                }
                int latestEpoch = res.get("latest_epoch") instanceof Number n ? n.intValue() : currentEpoch;
                synchronized (lock) {
                    session.membershipEpoch = latestEpoch;
                    savePersistedSessionLocked();
                }
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("requestId", reqId);
                if (res.get("decision") != null) out.put("decision", res.get("decision"));
                out.put("membershipEpoch", latestEpoch);
                return out;
            }
            case "revoke": {
                String targetDeviceId = trimmed(RuntimeBridgeJson.string(body.get("targetDeviceId")));
                if (targetDeviceId.isEmpty()) throw new SwarmStreamTransport.SwarmException("denied", "targetDeviceId is required");
                int expectedEpoch = body.get("expectedEpoch") instanceof Number n ? n.intValue() : currentEpoch;
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", "revoke");
                req.put("requestId", reqId);
                req.put("accountId", currentAccountId);
                req.put("networkId", currentNetworkId);
                req.put("appId", appId);
                req.put("deviceId", deviceId);
                req.put("instanceId", instanceId);
                req.put("appGrant", currentAppGrant);
                req.put("targetDeviceId", targetDeviceId);
                req.put("expectedEpoch", expectedEpoch);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "denied"), "revoke failed");
                }
                int newEpoch = res.get("membership_epoch") instanceof Number n ? n.intValue() : currentEpoch;
                synchronized (lock) {
                    session.membershipEpoch = newEpoch;
                    savePersistedSessionLocked();
                }
                return Map.of("membershipEpoch", newEpoch, "revokedDeviceId", targetDeviceId);
            }
            case "recover": {
                String accountId = trimmed(RuntimeBridgeJson.string(body.get("accountId")));
                String networkId = trimmed(RuntimeBridgeJson.string(body.get("networkId")));
                String recoveryKey = trimmed(RuntimeBridgeJson.string(body.get("accountRecoveryKey")));
                if (accountId.isEmpty() || networkId.isEmpty() || recoveryKey.isEmpty()) {
                    throw new SwarmStreamTransport.SwarmException("denied", "accountId, networkId, and accountRecoveryKey are required");
                }
                int expectedEpoch = body.get("expectedEpoch") instanceof Number n ? n.intValue() : Math.max(currentEpoch, 1);
                String displayName = nonEmptyOr(trimmed(RuntimeBridgeJson.string(body.get("displayName"))), defaultDisplayName);
                Map<String, Object> req = new LinkedHashMap<>();
                req.put("op", "recover");
                req.put("requestId", reqId);
                req.put("accountId", accountId);
                req.put("networkId", networkId);
                req.put("recoveryKey", recoveryKey);
                req.put("deviceId", deviceId);
                req.put("appId", appId);
                req.put("instanceId", instanceId);
                req.put("displayName", displayName);
                req.put("expectedEpoch", expectedEpoch);
                Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                if (!Boolean.TRUE.equals(res.get("ok"))) {
                    throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "denied"), "recover failed");
                }
                Map<String, Object> membership = RuntimeBridgeJson.object(res.get("membership"));
                int epoch = membership != null && membership.get("membershipEpoch") instanceof Number n ? n.intValue() : Math.max(expectedEpoch, 1);
                if (!currentAccountId.isEmpty() && (!currentAccountId.equals(accountId) || !currentNetworkId.equals(networkId))) {
                    retireActiveConnections("account_switched");
                }
                Map<String, Object> selfMap;
                synchronized (lock) {
                    session.accountId = accountId;
                    session.networkId = networkId;
                    session.displayName = displayName;
                    session.appGrant = nonNull(RuntimeBridgeJson.string(res.get("app_grant")));
                    session.membershipEpoch = epoch;
                    session.pendingJoinRequestId = null;
                    lastAccountState = "active";
                    savePersistedSessionLocked();
                    SwarmStreamTransport.Principal p = currentPrincipalLocked();
                    selfMap = p != null ? p.toMap() : Collections.emptyMap();
                }
                startEventsSubscriptionIfNeeded();
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("state", "active");
                out.put("self", selfMap);
                if (membership != null) out.put("membership", membership);
                out.put("membershipEpoch", epoch);
                return out;
            }
            case "signOut": {
                boolean confirm = Boolean.TRUE.equals(body.get("confirmRecoveryOrTransfer"));
                if (!currentAccountId.isEmpty()) {
                    Map<String, Object> req = new LinkedHashMap<>();
                    req.put("op", "sign_out");
                    req.put("requestId", reqId);
                    req.put("accountId", currentAccountId);
                    req.put("deviceId", deviceId);
                    req.put("confirmRecoveryOrTransfer", confirm);
                    Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
                    if (!Boolean.TRUE.equals(res.get("ok"))) {
                        throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "denied"), "signOut failed");
                    }
                }
                synchronized (lock) {
                    session.accountId = "";
                    session.networkId = "";
                    session.appGrant = "";
                    session.pendingJoinRequestId = null;
                    lastAccountState = "signed_out";
                    clearPersistedSessionLocked();
                }
                retireActiveConnections("sign_out");
                return Map.of("signedOut", true);
            }
            default:
                throw new SwarmStreamTransport.SwarmException("denied", "Unknown account action: " + action);
        }
    }

    // ---- Service Discovery (`snapshot`) ----

    private void requireForeground() throws SwarmStreamTransport.SwarmException {
        if (destroyed || !foreground) throw new SwarmStreamTransport.SwarmException("cancelled", "Swarm suspended");
    }

    private Map<String, Object> handleWatch(Object input) throws SwarmStreamTransport.SwarmException {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        String service = body == null ? null : RuntimeBridgeJson.string(body.get("service"));
        if (service == null || !SwarmStreamTransport.ALLOWED_SERVICES.contains(service)) {
            throw new SwarmStreamTransport.SwarmException("denied", "Unsupported service watch");
        }
        int major = body.get("major") instanceof Number n ? n.intValue() : 1;
        synchronized (lock) {
            requireForeground();
            watchedServices.add(service);
        }
        startEventsSubscriptionIfNeeded();
        List<Map<String, Object>> routes = refreshServiceSnapshot(service, major);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("service", service);
        out.put("routes", routes);
        return out;
    }

    private void stopEventsSubscription() {
        eventsGeneration.incrementAndGet();
        RuntimeBridgeWebSocket ws;
        Thread t;
        synchronized (lock) {
            ws = eventsSocket;
            eventsSocket = null;
            if (transit != null) transit.invalidate();
            transit = null;
            t = eventsThread;
            eventsThread = null;
        }
        if (ws != null) {
            try { ws.close(); } catch (Exception ignored) {}
        }
        if (t != null) {
            t.interrupt();
        }
    }

    private void refreshWatchedServicesSnapshot(List<String> services) {
        for (String svc : services) {
            if (destroyed || !foreground) return;
            try {
                refreshServiceSnapshot(svc, 1);
            } catch (Exception ignored) {
                // Transient snapshot failure will be retried on next directory event or foreground backoff.
            }
        }
    }

    private void startEventsSubscriptionIfNeeded() {
        final int gen;
        synchronized (lock) {
            if (destroyed || !foreground || eventsThread != null) return;
            if (session == null || keypair == null || session.appGrant == null || session.appGrant.isEmpty()
                || session.directoryUrl == null || session.directoryUrl.isEmpty()
                || currentPrincipalLocked() == null) {
                return;
            }
            gen = eventsGeneration.incrementAndGet();
            transit = netRelayAllowed ? TandemCrypto.controller(currentPrincipalLocked().toMap(), keypair.seed, netLanAllowed) : null;
            Thread thread = new Thread(() -> runEventsLoop(gen), "yuri-nsh-swarm-events");
            thread.setDaemon(true);
            eventsThread = thread;
            thread.start();
        }
    }

    private void runEventsLoop(int gen) {
        long backoffMs = 1_000L;
        final long maxBackoffMs = 15_000L;
        int attempt = 0;
        try {
            while (!destroyed && foreground && eventsGeneration.get() == gen) {
                final String wsUrl;
                final byte[] authFrame;
                final String selfDeviceId;
                final TandemTransit controller;
                synchronized (lock) {
                    if (destroyed || !foreground || eventsGeneration.get() != gen) return;
                    SwarmStreamTransport.Principal principal = currentPrincipalLocked();
                    if (session == null || keypair == null || principal == null
                        || session.appGrant == null || session.appGrant.isEmpty()
                        || session.directoryUrl == null || session.directoryUrl.isEmpty()) {
                        return;
                    }
                    wsUrl = SwarmStreamTransport.deriveEventsUrl(session.directoryUrl);
                    if (wsUrl.isEmpty()) return;
                    if (attempt != 0) transit = netRelayAllowed ? TandemCrypto.controller(principal.toMap(), keypair.seed, netLanAllowed) : null;
                    controller = transit;
                    authFrame = SwarmStreamTransport.buildWsAuthFrame(
                        "events", principal, keypair.seed, session.appGrant, controller == null ? "" : controller.sessionId(), "", ""
                    );
                    selfDeviceId = keypair.pkHex();
                }

                final boolean isReconnect = attempt > 0;
                attempt++;
                final CountDownLatch closedLatch = new CountDownLatch(1);
                final AtomicBoolean opened = new AtomicBoolean(false);
                RuntimeBridgeWebSocket ws = null;
                try {
                    ws = RuntimeBridgeWebSocket.connect(
                        wsUrl,
                        Collections.emptyMap(),
                        10_000,
                        1024 * 1024,
                        new RuntimeBridgeWebSocket.Listener() {
                            @Override
                            public void onOpen() {}

                            @Override
                            public void onText(String text) {
                                if (destroyed || eventsGeneration.get() != gen) return;
                                handleDirectoryEventText(text, selfDeviceId, gen, controller);
                            }

                            @Override
                            public void onBinary(byte[] data) {
                                if (destroyed || eventsGeneration.get() != gen) return;
                                handleDirectoryEventText(new String(data, StandardCharsets.UTF_8), selfDeviceId, gen, controller);
                            }

                            @Override
                            public void onClosed(int code, String reason, Throwable failure) {
                                if (code == 4003) revokeCurrentSession(null, gen);
                                closedLatch.countDown();
                            }
                        }
                    );
                    synchronized (lock) {
                        if (destroyed || !foreground || eventsGeneration.get() != gen) {
                            ws.close();
                            return;
                        }
                        eventsSocket = ws;
                    }
                    ws.sendText(new String(authFrame, StandardCharsets.UTF_8));
                    opened.set(true);
                    backoffMs = 1_000L;
                    if (isReconnect) {
                        List<String> services;
                        synchronized (lock) { services = new ArrayList<>(watchedServices); }
                        if (!services.isEmpty()) {
                            final List<String> refreshList = services;
                            worker.execute(() -> refreshWatchedServicesSnapshot(refreshList));
                        }
                    }
                    closedLatch.await();
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return;
                } catch (Exception ignored) {
                    // Disconnect or transient failure; fall through to bounded foreground backoff.
                } finally {
                    if (controller != null) controller.invalidate();
                    if (ws != null) {
                        synchronized (lock) {
                            if (eventsSocket == ws) eventsSocket = null;
                        }
                        try { ws.close(); } catch (Exception ignored) {}
                    }
                }

                if (destroyed || !foreground || eventsGeneration.get() != gen) return;
                synchronized (lock) {
                    if (session == null || session.appGrant == null || session.appGrant.isEmpty()) return;
                }
                long waitMs = opened.get() ? 1_000L : backoffMs;
                backoffMs = Math.min(backoffMs * 2L, maxBackoffMs);
                try {
                    Thread.sleep(waitMs);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        } finally {
            synchronized (lock) {
                if (eventsThread == Thread.currentThread()) {
                    eventsThread = null;
                }
            }
        }
    }

    private void handleDirectoryEventText(String text, String selfDeviceId, int gen, TandemTransit controller) {
        if (text == null || text.isEmpty() || destroyed) return;
        Map<String, Object> ev;
        try {
            ev = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(text));
        } catch (Exception ignored) {
            return;
        }
        if (ev == null) return;
        if (controller != null) controller.onEvent(ev);
        String type = RuntimeBridgeJson.string(ev.get("type"));
        if ("revoked".equals(type)) {
            String revokedDev = nonNull(RuntimeBridgeJson.string(ev.get("revokedDeviceId")));
            if (revokedDev.equals(selfDeviceId)) {
                revokeCurrentSession(null, gen);
                return;
            }
            List<String> services;
            synchronized (lock) { services = new ArrayList<>(watchedServices); }
            if (!services.isEmpty()) {
                worker.execute(() -> refreshWatchedServicesSnapshot(services));
            }
        } else if ("directory_changed".equals(type)) {
            List<String> services;
            synchronized (lock) { services = new ArrayList<>(watchedServices); }
            if (!services.isEmpty()) {
                worker.execute(() -> refreshWatchedServicesSnapshot(services));
            }
        }
    }

    private List<Map<String, Object>> refreshServiceSnapshot(String service, int major) throws SwarmStreamTransport.SwarmException {
        String dirUrl, issuerId, networkId, appId, deviceId, instanceId, appGrant;
        byte[] deviceSeed;
        long generation;
        SwarmStreamTransport.Principal caller;
        TandemTransit controller;
        synchronized (lock) {
            requireForeground();
            generation = lifecycle;
            controller = netRelayAllowed ? transit : null;
            caller = currentPrincipalLocked();
            if (caller == null || session.appGrant.isEmpty()) {
                throw new SwarmStreamTransport.SwarmException("unavailable", "Swarm account not active");
            }
            dirUrl = session.directoryUrl;
            issuerId = session.issuerId;
            networkId = session.networkId;
            appId = session.appId;
            deviceId = keypair.pkHex();
            deviceSeed = keypair.seed;
            instanceId = session.instanceId;
            appGrant = session.appGrant;
        }

        int page = 0;
        String snapshotId = "";
        List<DiscoveredOffer> discovered = new ArrayList<>();
        while (true) {
            synchronized (lock) { checkSnapshot(generation, service); }
            Map<String, Object> req = new LinkedHashMap<>();
            req.put("op", "snapshot");
            req.put("networkId", networkId);
            req.put("appId", appId);
            req.put("deviceId", deviceId);
            req.put("instanceId", instanceId);
            req.put("appGrant", appGrant);
            req.put("service", service);
            req.put("major", major);
            req.put("pageSize", 64);
            req.put("snapshotId", snapshotId);
            req.put("page", page);
            if (controller != null) {
                try { controller.prepareSnapshot(req); }
                catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new SwarmStreamTransport.SwarmException("cancelled", "Swarm watch retired");
                }
                synchronized (lock) { checkSnapshot(generation, service); }
            }
            Map<String, Object> res = SwarmStreamTransport.postDirectoryOp(dirUrl, issuerId, deviceId, deviceSeed, req);
            if (!Boolean.TRUE.equals(res.get("ok"))) {
                throw new SwarmStreamTransport.SwarmException(nonEmptyOr(RuntimeBridgeJson.string(res.get("error")), "unavailable"), "snapshot failed");
            }
            String sid = RuntimeBridgeJson.string(res.get("snapshotId"));
            if (sid != null && !sid.isEmpty()) snapshotId = sid;
            Object itemsObj = res.get("items");
            if (itemsObj instanceof List<?> items) {
                for (Object item : items) {
                    Map<String, Object> raw = RuntimeBridgeJson.object(item);
                    DiscoveredOffer parsed = raw != null ? parseOffer(raw) : null;
                    if (parsed == null) continue;
                    if (controller != null) {
                        for (String[] ep : parsed.endpoints) if ("relay".equals(ep[0])) {
                            parsed.transit = controller.route(res, parsed.offerKey.toMap(), parsed.generation, parsed.revision, ep[1]);
                            break;
                        }
                    }
                    discovered.add(parsed);
                }
            }
            String next = RuntimeBridgeJson.string(res.get("next"));
            if (next == null || next.isEmpty()) break;
            page++;
        }

        boolean lanAllowed, relayAllowed;
        synchronized (lock) {
            checkSnapshot(generation, service);
            lanAllowed = netLanAllowed;
            relayAllowed = netRelayAllowed;
        }
        List<Map<String, Object>> routes = buildRoutesJson(discovered, dirUrl, lanAllowed, relayAllowed, caller);
        synchronized (lock) {
            checkSnapshot(generation, service);
            if (lanAllowed != netLanAllowed || relayAllowed != netRelayAllowed) {
                throw new SwarmStreamTransport.SwarmException("cancelled", "Swarm policy changed");
            }
            cachedOffersByService.put(service, discovered);
        }
        NshView target = view;
        if (target != null) {
            Map<String, Object> ev = new LinkedHashMap<>();
            ev.put("type", "snapshot");
            ev.put("service", service);
            ev.put("routes", routes);
            target.send("swarm.watch.event", ev);
        }
        return routes;
    }

    private void checkSnapshot(long generation, String service) throws SwarmStreamTransport.SwarmException {
        requireForeground();
        if (lifecycle != generation || !watchedServices.contains(service)) {
            throw new SwarmStreamTransport.SwarmException("cancelled", "Swarm watch retired");
        }
    }

    private DiscoveredOffer parseOffer(Map<String, Object> raw) {
        Map<String, Object> keyObj = RuntimeBridgeJson.object(raw.get("key"));
        if (keyObj == null) return null;
        String issuerId = RuntimeBridgeJson.string(keyObj.get("issuerId"));
        String accountId = RuntimeBridgeJson.string(keyObj.get("accountId"));
        String networkId = RuntimeBridgeJson.string(keyObj.get("networkId"));
        String appId = RuntimeBridgeJson.string(keyObj.get("appId"));
        String deviceId = RuntimeBridgeJson.string(keyObj.get("deviceId"));
        String instanceId = RuntimeBridgeJson.string(keyObj.get("instanceId"));
        String service = RuntimeBridgeJson.string(keyObj.get("service"));
        String offerId = RuntimeBridgeJson.string(keyObj.get("offerId"));
        if (issuerId == null || accountId == null || networkId == null || appId == null
            || deviceId == null || instanceId == null || service == null || offerId == null) return null;

        SwarmStreamTransport.OfferKey key = new SwarmStreamTransport.OfferKey(
            issuerId, accountId, networkId, appId, deviceId, instanceId, service, offerId
        );
        int generation = raw.get("generation") instanceof Number n ? n.intValue() : 1;
        String revision = nonNull(RuntimeBridgeJson.string(raw.get("revision")));
        int major = raw.get("major") instanceof Number n ? n.intValue() : 1;
        long expiresAt = raw.get("expiresAt") instanceof Number n ? n.longValue() : 0L;

        List<String> features = new ArrayList<>();
        if (raw.get("features") instanceof List<?> fl) {
            for (Object f : fl) {
                String fs = RuntimeBridgeJson.string(f);
                if (fs != null) features.add(fs);
            }
        }
        Map<String, Object> metadata = new LinkedHashMap<>();
        String opaque = RuntimeBridgeJson.string(raw.get("opaqueMetadata"));
        if (opaque != null && !opaque.isEmpty()) {
            try {
                Map<String, Object> parsedMeta = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(opaque));
                if (parsedMeta != null) metadata.putAll(parsedMeta);
            } catch (Exception ignored) {}
        }
        List<String[]> endpoints = new ArrayList<>();
        if (raw.get("endpoints") instanceof List<?> eps) {
            for (Object e : eps) {
                Map<String, Object> ep = RuntimeBridgeJson.object(e);
                if (ep == null) continue;
                String p = RuntimeBridgeJson.string(ep.get("path"));
                String a = RuntimeBridgeJson.string(ep.get("address"));
                if (p != null && a != null && !a.isEmpty()) endpoints.add(new String[]{p, a});
            }
        }
        return new DiscoveredOffer(key, generation, revision, major, expiresAt, features, metadata, endpoints);
    }

    private List<Map<String, Object>> buildRoutesJson(List<DiscoveredOffer> offers, String directoryUrl,
            boolean lanAllowed, boolean relayAllowed, SwarmStreamTransport.Principal caller) throws SwarmStreamTransport.SwarmException {
        long now = System.currentTimeMillis();
        List<Map<String, Object>> out = new ArrayList<>();
        List<Map<String, Object>> publicOffers = new ArrayList<>(offers.size());
        for (DiscoveredOffer off : offers) {
            Map<String, Object> offerMap = new LinkedHashMap<>();
            offerMap.put("id", off.offerKey.offerId);
            offerMap.put("service", off.offerKey.service);
            offerMap.put("instanceId", off.offerKey.instanceId);
            offerMap.put("deviceId", off.offerKey.deviceId);
            offerMap.put("revision", off.revision);
            offerMap.put("generation", off.generation);
            offerMap.put("major", off.major);
            offerMap.put("expiresAt", off.expiresAt);
            offerMap.put("features", off.features);
            offerMap.put("metadata", off.metadata);
            publicOffers.add(offerMap);
        }

        if (TandemCrypto.supportsNativeSelection() && !offers.isEmpty()) {
            Map<String, Object> config = Map.of("appId", caller.appId, "issuerId", caller.issuerId, "instanceId", caller.instanceId,
                "deviceId", caller.deviceId, "allowLan", lanAllowed, "allowRelay", relayAllowed, "allowUdp", false);
            Map<Map<String, Object>, Integer> byKey = new LinkedHashMap<>();
            List<Map<String, Object>> eligible = new ArrayList<>(offers.size());
            for (int i = 0; i < offers.size(); i++) {
                DiscoveredOffer off = offers.get(i);
                Map<String, Object> key = off.offerKey.toMap();
                byKey.put(key, i);
                List<Map<String, String>> endpoints = new ArrayList<>();
                for (String[] ep : off.endpoints) endpoints.add(Map.of("path", ep[0], "address", ep[1]));
                eligible.add(Map.of("key", key, "generation", off.generation, "revision", off.revision,
                    "expiresAt", off.expiresAt, "endpoints", endpoints));
                off.endpoints.clear();
            }
            for (Object raw : TandemCrypto.selectRoutes(config, eligible)) {
                Map<String, Object> route = RuntimeBridgeJson.object(raw);
                Integer index = route == null ? null : byKey.get(route.get("offerKey"));
                if (index == null || !(route.get("path") instanceof String path) || !(route.get("endpoint") instanceof String address)) {
                    throw new SwarmStreamTransport.SwarmException("unavailable", "Invalid Tandem route");
                }
                String endpoint = "relay".equals(path) ? directoryUrl : address;
                DiscoveredOffer off = offers.get(index);
                if ("relay".equals(path) && off.transit != null && !off.transit.available()) continue;
                off.endpoints.add(new String[]{path, endpoint});
                out.add(Map.of("offer", publicOffers.get(index), "path", path, "endpoint", endpoint,
                    "observedAt", route.getOrDefault("observedAt", now), "expiresAt", off.expiresAt));
            }
            return out;
        }
        for (int i = 0; i < offers.size(); i++) {
            DiscoveredOffer off = offers.get(i);
            Map<String, Object> offerMap = publicOffers.get(i);
            boolean hasRelay = false;
            for (String[] ep : off.endpoints) {
                if ("relay".equals(ep[0])) hasRelay = true;
                if ("lan".equals(ep[0]) && !lanAllowed) continue;
                if ("relay".equals(ep[0]) && !relayAllowed) continue;
                Map<String, Object> route = new LinkedHashMap<>();
                route.put("offer", offerMap);
                route.put("path", ep[0]);
                route.put("endpoint", "relay".equals(ep[0]) ? directoryUrl : ep[1]);
                route.put("observedAt", now);
                route.put("expiresAt", off.expiresAt);
                out.add(route);
            }
            if (!hasRelay && relayAllowed && directoryUrl != null && !directoryUrl.isEmpty()) {
                Map<String, Object> route = new LinkedHashMap<>();
                route.put("offer", offerMap);
                route.put("path", "relay");
                route.put("endpoint", directoryUrl);
                route.put("observedAt", now);
                route.put("expiresAt", off.expiresAt);
                out.add(route);
            }
        }
        return out;
    }

    private Object handleUnwatch(Object input) {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        String service = body == null ? null : RuntimeBridgeJson.string(body.get("service"));
        if (service != null) {
            synchronized (lock) { watchedServices.remove(service); }
            cachedOffersByService.remove(service);
        }
        return Boolean.TRUE;
    }

    // ---- Encrypted Service Request & Stream Open ----

    private SwarmStreamTransport.ServiceRequestSpec buildServiceRequestSpec(Map<String, Object> body, String defaultMethod) throws SwarmStreamTransport.SwarmException {
        SwarmStreamTransport.Traffic counters;
        SwarmStreamTransport.Principal caller;
        byte[] deviceSeed;
        String appGrant;
        String directoryUrl;
        boolean lanAllowed, relayAllowed;
        synchronized (lock) {
            requireForeground();
            if (session == null || keypair == null || session.appGrant.isEmpty()) {
                if ("revoked".equals(lastAccountState)) {
                    throw new SwarmStreamTransport.SwarmException("revoked", "Swarm device has been revoked");
                }
                throw new SwarmStreamTransport.SwarmException("unavailable", "Swarm account not active");
            }
            counters = traffic;
            caller = currentPrincipalLocked();
            if (caller == null) throw new SwarmStreamTransport.SwarmException("unavailable", "Swarm identity incomplete");
            deviceSeed = keypair.seed;
            appGrant = session.appGrant;
            directoryUrl = session.directoryUrl;
            lanAllowed = netLanAllowed;
            relayAllowed = netRelayAllowed;
        }

        String service = requiredString(body, "service");
        String instanceId = requiredString(body, "instanceId");
        String deviceId = requiredString(body, "deviceId");
        String offerId = requiredString(body, "offerId");
        String routePath = requiredString(body, "path");
        String requestPath = requiredString(body, "requestPath");

        if ("lan".equals(routePath) && !lanAllowed) {
            throw new SwarmStreamTransport.SwarmException("transportFailedBeforeDispatch", "LAN route disabled by policy");
        }
        if ("relay".equals(routePath) && !relayAllowed) {
            throw new SwarmStreamTransport.SwarmException("transportFailedBeforeDispatch", "Relay route disabled by policy");
        }

        DiscoveredOffer matched = null;
        List<DiscoveredOffer> offers = cachedOffersByService.get(service);
        if (offers != null) {
            for (DiscoveredOffer off : offers) {
                if (offerId.equals(off.offerKey.offerId)
                    && deviceId.equals(off.offerKey.deviceId)
                    && instanceId.equals(off.offerKey.instanceId)) {
                    matched = off;
                    break;
                }
            }
        }
        SwarmStreamTransport.OfferKey offerKey = matched != null
            ? matched.offerKey
            : new SwarmStreamTransport.OfferKey(caller.issuerId, caller.accountId, caller.networkId, caller.appId, deviceId, instanceId, service, offerId);
        int generation = matched != null ? matched.generation : (body.get("generation") instanceof Number n ? n.intValue() : 1);
        String revision = matched != null ? matched.revision : nonNull(RuntimeBridgeJson.string(body.get("revision")));

        String ep = null;
        if (matched != null) {
            for (String[] pair : matched.endpoints) {
                if (routePath.equals(pair[0])) { ep = pair[1]; break; }
            }
        }
        if (TandemCrypto.supportsNativeSelection() && (matched == null || ep == null
            || (matched.expiresAt > 0 && matched.expiresAt <= System.currentTimeMillis()))) {
            throw new SwarmStreamTransport.SwarmException("transportFailedBeforeDispatch", "No current Tandem route");
        }
        String endpoint;
        if ("relay".equals(routePath)) {
            endpoint = directoryUrl;
        } else {
            if (ep == null || ep.isEmpty()) ep = trimmed(RuntimeBridgeJson.string(body.get("endpoint")));
            if (ep.isEmpty()) {
                throw new SwarmStreamTransport.SwarmException("transportFailedBeforeDispatch", "No endpoint for route path " + routePath);
            }
            endpoint = ep;
        }

        String method = nonEmptyOr(RuntimeBridgeJson.string(body.get("method")), defaultMethod).toUpperCase(Locale.ROOT);
        Map<String, String> headers = new LinkedHashMap<>();
        Map<String, Object> rawHeaders = RuntimeBridgeJson.object(body.get("headers"));
        if (rawHeaders != null) {
            for (Map.Entry<String, Object> e : rawHeaders.entrySet()) {
                String v = RuntimeBridgeJson.string(e.getValue());
                if (v != null) headers.put(e.getKey(), v);
            }
        }
        byte[] bodyBytes = null;
        if (body.containsKey("body") && body.get("body") != null) {
            Object rawBody = body.get("body");
            if (rawBody instanceof String s) bodyBytes = s.getBytes(StandardCharsets.UTF_8);
            else {
                try {
                    bodyBytes = RuntimeBridgeJson.stringify(rawBody).getBytes(StandardCharsets.UTF_8);
                } catch (RuntimeBridgeFailure e) {
                    throw new SwarmStreamTransport.SwarmException("denied", "Invalid JSON request body");
                }
            }
        }

        var spec = new SwarmStreamTransport.ServiceRequestSpec(
            caller, deviceSeed, appGrant, offerKey, generation, revision,
            routePath, endpoint, method, requestPath, headers, bodyBytes
        );
        spec.traffic = counters;
        if ("relay".equals(routePath) && matched != null) {
            spec.transit = matched.transit;
            if (spec.transit != null && !spec.transit.available()) {
                throw new SwarmStreamTransport.SwarmException("transportFailedBeforeDispatch", "Tandem route retired");
            }
        }
        return spec;
    }

    private Map<String, Object> handleRequest(Object input) throws SwarmStreamTransport.SwarmException {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        if (body == null) throw new SwarmStreamTransport.SwarmException("denied", "Invalid swarm.request payload");
        SwarmStreamTransport.ServiceRequestSpec spec = buildServiceRequestSpec(body, "POST");
        long started = System.nanoTime();
        SwarmStreamTransport.ResponseValue res = SwarmStreamTransport.performServiceRequest(spec);
        recordObserve(spec.traffic, "ready", spec.offerKey.service, spec.routePath, res.handshakeMs,
            res.appBytesTx, res.appBytesRx, res.wireBytesTx, res.wireBytesRx, "http_" + res.status, (System.nanoTime() - started) / 1_000_000.0);

        Object parsedBody;
        if (res.bodyData.length == 0) {
            parsedBody = Collections.emptyMap();
        } else {
            String txt = new String(res.bodyData, StandardCharsets.UTF_8);
            try { parsedBody = RuntimeBridgeJson.parse(txt); } catch (Exception e) { parsedBody = txt; }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("status", res.status);
        out.put("headers", res.headers);
        out.put("body", parsedBody);
        return out;
    }

    private Map<String, Object> handleStreamOpen(Object input) throws SwarmStreamTransport.SwarmException {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        if (body == null) throw new SwarmStreamTransport.SwarmException("denied", "Invalid swarm.stream.open payload");
        String streamId = requiredString(body, "streamId");
        SwarmStreamTransport.ServiceRequestSpec spec = buildServiceRequestSpec(body, "GET");
        SwarmStreamTransport.validateServiceRequest(spec);

        StreamTask task = new StreamTask();
        synchronized (lock) {
            requireForeground();
            if (spec.traffic != traffic) throw new SwarmStreamTransport.SwarmException("cancelled", "Swarm session retired");
            StreamTask prev = activeStreams.put(streamId, task);
            if (prev != null) prev.cancel();
        }

        worker.execute(() -> {
            try {
                SwarmStreamTransport.openServiceStream(spec, task.cancelled, task.socket, new SwarmStreamTransport.SseListener() {
                    @Override
                    public void onReady() {
                        if (activeStreams.get(streamId) != task) return;
                        recordObserve(spec.traffic, "ready", spec.offerKey.service, spec.routePath, 0, 0, 0, 0, 0, "stream_ready", 0);
                        NshView target = view;
                        if (target != null) target.send("swarm.stream.event", Map.of("streamId", streamId, "ready", true));
                    }

                    @Override
                    public void onEvent(String eventType, Map<String, Object> data) {
                        if (activeStreams.get(streamId) != task) return;
                        NshView target = view;
                        if (target != null) {
                            Map<String, Object> payload = new LinkedHashMap<>();
                            payload.put("streamId", streamId);
                            payload.put("type", eventType);
                            payload.put("data", data);
                            target.send("swarm.stream.event", payload);
                        }
                    }
                });
                if (!activeStreams.remove(streamId, task)) return;
                NshView target = view;
                if (target != null && !task.cancelled.get()) {
                    target.send("swarm.stream.closed", Map.of("streamId", streamId, "reason", "eof"));
                }
            } catch (SwarmStreamTransport.SwarmException e) {
                if (!activeStreams.remove(streamId, task)) return;
                NshView target = view;
                if (target != null && !task.cancelled.get()) {
                    target.send("swarm.stream.closed", Map.of("streamId", streamId, "reason", e.code));
                }
            }
        });
        return Map.of("streamId", streamId, "opened", true);
    }

    private Object handleStreamClose(Object input) {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        String streamId = body == null ? null : RuntimeBridgeJson.string(body.get("streamId"));
        if (streamId != null) {
            StreamTask task = activeStreams.remove(streamId);
            if (task != null) task.cancel();
        }
        return Boolean.TRUE;
    }

    private Map<String, Object> observeSnapshot(Object input) {
        synchronized (lock) {
            if (input instanceof Map<?, ?> args && Boolean.TRUE.equals(args.get("sample"))) {
                return Map.of("epoch", traffic.epoch, "at", System.nanoTime() / 1_000_000.0,
                    "sent", traffic.sent.get(), "received", traffic.received.get(), "active", activeStreams.size());
            }
            return Map.of("events", new ArrayList<>(observeSamples));
        }
    }

    private void recordObserve(SwarmStreamTransport.Traffic counters, String kind, String service, String path, int handshakeMs,
                               int appTx, int appRx, int wireTx, int wireRx, String reason, double durationMs) {
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("kind", kind);
        entry.put("service", service);
        entry.put("path", path);
        entry.put("handshakeMs", handshakeMs);
        entry.put("appBytesTx", appTx);
        entry.put("appBytesRx", appRx);
        entry.put("wireBytesTx", wireTx);
        entry.put("wireBytesRx", wireRx);
        entry.put("reason", reason);
        entry.put("atMs", System.currentTimeMillis());
        synchronized (lock) {
            if (traffic != counters) return;
            entry.put("durationMs", durationMs);
            observeSamples.add(entry);
            if (observeSamples.size() > 128) observeSamples.remove(0);
        }
    }

    private static String requiredString(Map<String, Object> body, String key) throws SwarmStreamTransport.SwarmException {
        String val = RuntimeBridgeJson.string(body.get(key));
        if (val == null || val.isEmpty()) {
            throw new SwarmStreamTransport.SwarmException("denied", "Missing required field: " + key);
        }
        return val;
    }

    private static String nonNull(String s) { return s == null ? "" : s; }
    private static String trimmed(String s) { return s == null ? "" : s.trim(); }
    private static String nonEmptyOr(String s, String fallback) { return (s == null || s.isEmpty()) ? fallback : s; }
}
