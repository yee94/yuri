package com.yee94.yuri.nsh;

import android.app.Activity;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.InputStream;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

/**
 * Same-origin Host requests, pairing, credentials, event streams and connection lifecycle.
 *
 * <p>This is also the only {@link HostLease} implementation: every other bridge captures a
 * lease and never sees a URL, cookie, password or bearer. Android-specific choices are
 * deliberate and visible here: the client announces {@code devicePlatform: android} and
 * {@code Yuri Native Android}, and the transport is a hand-written socket HTTP/WS client
 * because the SDK ships neither PATCH support nor a WebSocket client and no dependency
 * may be added.
 */
public final class RuntimeBridge implements HostLeaseProvider, AttachmentRuntime {
    /** Native-only exact old authorization cleanup; never fired for ordinary invalidation. */
    public interface AuthorizationRetired {
        void retire(String connectionID, String authorizationID) throws Exception;
    }

    /**
     * Passkey management keeps a separate full UI-session cookie owner; on iOS that owner
     * lives in PasskeyBridge's transport. Here it is reached through
     * {@link PasskeyTransportSource} on the captured lease, so no credential handling moves
     * out of the runtime.
     */
    public interface StreamListener {
        void onOpen(int status, Map<String, String> headers);
        void onData(byte[] chunk);
        void onClosed(Throwable failure);
    }

    public interface Stream { void close(); }

    private static final int RESPONSE_LIMIT = 32 * 1024 * 1024;
    private static final int CONNECT_TIMEOUT = 20000;
    private static final int PAIRING_DIRECT_PROBE_TIMEOUT_MS = 3000;
    private static final int PAIRING_RELAY_PROBE_TIMEOUT_MS = 15000;
    private static final long PAIRING_RELAY_HEADSTART_MS = 1200L;
    private static final long RELAY_MAX_SUSPENDED_MS = 25_000L;

    static {
        RelayTunnel.uptime = android.os.SystemClock::elapsedRealtime;
    }
    /** iOS TerminalTransportWire.responseLimit / inputLimit. */
    private static final int TERMINAL_LIMIT = 65536;
    /** iOS VoiceRecognitionWire fileLimit / responseLimit. */
    private static final int RECOGNITION_FILE_LIMIT = 1_920_044;
    private static final int RECOGNITION_RESPONSE_LIMIT = 131072;
    /** iOS resourceTransport.speech limit for synthesized audio. */
    private static final int SPEECH_LIMIT = 16 * 1024 * 1024;
    /** iOS attachmentUploader limit for one plain attachment. */
    private static final int ATTACHMENT_LIMIT = 25 * 1024 * 1024;
    /** iOS guiResources budget: at most eight paired GUI request lanes. */
    private static final int GUI_READERS = 8;

    private Activity activity;
    private final String appVersion;
    private final ConnectionStore store;
    private final RuntimeHostAuthority authority = new RuntimeHostAuthority();
    private final Object stateLock = new Object();
    private final ExecutorService worker;
    private final Set<Lease> leases = ConcurrentHashMap.newKeySet();
    private final Set<java.net.Socket> directRequests = ConcurrentHashMap.newKeySet();
    private final Set<RelayTunnel> pairingTunnels = ConcurrentHashMap.newKeySet();
    private final Set<StreamJob> openStreams = new LinkedHashSet<>();

    private final Map<String, RelayTunnel> tunnels = new LinkedHashMap<>();
    private final Map<String, StreamJob> streams = new LinkedHashMap<>();
    private final Map<String, HostLease.Scope> streamScopes = new LinkedHashMap<>();
    private final Map<String, String> streamTokens = new LinkedHashMap<>();
    private final ChatStreamRegistry<StreamJob> chatStreams = new ChatStreamRegistry<>();
    private final GuiNetworkLeases guiNetworkLeases = new GuiNetworkLeases(GuiNetworkProxy.INSTANCE);
    private QrScannerBridge qrScanner;

    private int generation;
    private int hostEpoch;
    private final List<Runnable> speechHostRetireCallbacks = new ArrayList<>();
    private int voiceSettingsGeneration;
    private CompletableFuture<HostLease.JsonResponse> voiceSettingsFlight;
    private static final long REMOTE_CATALOG_CACHE_TTL_NS = 10_000_000_000L;
    private int remoteCatalogGeneration;
    private String remoteCatalogHostId;
    private long remoteCatalogUpdatedAtNs;
    private Object remoteCatalogBody;
    private CompletableFuture<HostLease.JsonResponse> remoteCatalogFlight;
    private int connectionAttempt;
    private volatile NshView view;
    private volatile boolean destroyed;
    private java.util.function.Consumer<Boolean> onInvalidate;
    private volatile AuthorizationRetired onAuthorizationRetired;
    private final Map<String, PasskeyManagementSession> passkeySessions = new LinkedHashMap<>();
    private final Set<ConnectionEditorRetirement> failedRetirements = new LinkedHashSet<>();
    private final Set<ConnectionEditorRetirement> retiring = new LinkedHashSet<>();
    private final Object retirementLock = new Object();
    private boolean retirementRunning;

    public RuntimeBridge(Activity activity, ConnectionStore store) {
        this.activity = activity;
        this.appVersion = readAppVersion(activity);
        this.store = store;
        this.worker = Executors.newCachedThreadPool(new ThreadFactory() {
            private final AtomicInteger count = new AtomicInteger();

            @Override public Thread newThread(Runnable runnable) {
                Thread thread = new Thread(runnable, "yuri-nsh-runtime-" + count.incrementAndGet());
                thread.setDaemon(true);
                return thread;
            }
        });
    }

    public ConnectionStore store() { return store; }

    void setOnInvalidate(java.util.function.Consumer<Boolean> value) { onInvalidate = value; }

    public void setOnAuthorizationRetired(AuthorizationRetired value) { onAuthorizationRetired = value; }

    /** Registers the Host calls owned by the runtime; safe to call once per NshView. */
    public void install(NshView target) {
        view = target;
        target.handle("connection.list", (data, reply) -> async(reply, () -> {
            warmupSelectedRelay();
            return snapshot();
        }));
        target.handle("connection.editor", (data, reply) -> async(reply, () -> {
            return store.editor(string(data, "id"));
        }));
        target.handle("connection.rename", (data, reply) -> async(reply, () -> {
            requireForeground();
            store.edit(ConnectionEditorInput.parse(data, true));
            return snapshot();
        }));
        target.handle("connection.edit", (data, reply) -> async(reply, () -> {
            requireForeground();
            store.edit(ConnectionEditorInput.parse(data, false));
            return snapshot();
        }));
        target.handle("connection.select", (data, reply) -> async(reply, () -> {
            requireForeground();
            store.select(string(data, "id"));
            YuriNotificationService.stop(activity);
            stop();
            warmupSelectedRelay();
            return snapshot();
        }));
        target.handle("connection.disconnect", (data, reply) -> async(reply, () -> {
            requireForeground();
            store.unselect();
            YuriNotificationService.stop(activity);
            stop();
            return snapshot();
        }));
        target.handle("connection.remove", (data, reply) -> async(reply, () -> {
            requireForeground();
            String id = string(data, "id");
            ConnectionEditorConnection selected = store.selected();
            boolean current = selected != null && selected.id.equals(id);
            store.remove(id);
            if (current) {
                YuriNotificationService.stop(activity);
                stop();
            }
            retryAuthorizationRetirementsBlocking();
            return snapshot();
        }));
        target.handle("connection.connect", (data, reply) -> async(reply, () -> connect(data)));
        target.handle("runtime.request", (data, reply) -> async(reply, () -> request(data, false)));
        target.handle("runtime.remoteRequest", (data, reply) -> async(reply, () -> request(data, true)));
        target.handle("runtime.stream", (data, reply) -> {
            if (isChatStream(data)) enqueueChatStream(data, reply);
            else async(reply, () -> startStream(data));
        });
        target.handle("runtime.stop", (data, reply) -> {
            if (isChatStream(data)) complete(reply, () -> stopStream(data));
            else async(reply, () -> stopStream(data));
        });
        // camera.scan is owned here (QrScanner) but is not part of the runtime surface; it
        // hangs off install so exactly one instance exists per view.
        qrScanner = new QrScannerBridge(activity, this, target);
        qrScanner.install();
    }

    public void invalidate() {
        QrScannerBridge scanner = qrScanner;
        if (scanner != null) scanner.invalidate();
        RetiredResources retired;
        synchronized (stateLock) { retired = detachResources(false, false); }
        retired.close();
    }

    /** Native lifecycle only. Default admission is closed, including queued JS calls. */
    public void setForeground(boolean active) {
        RetiredResources retired;
        List<RelayTunnel> kept;
        synchronized (stateLock) {
            if (destroyed) return;
            if (!authority.setForeground(active, selectedID())) return;
            retired = detachResources(true, true);
            kept = new ArrayList<>(tunnels.values());
        }
        if (!active) for (RelayTunnel tunnel : kept) tunnel.suspend(RELAY_MAX_SUSPENDED_MS);
        retired.close();
        if (active) {
            for (RelayTunnel tunnel : kept) tunnel.resume();
            warmupSelectedRelay();
        }
    }

    public void stop() {
        RetiredResources retired;
        synchronized (stateLock) {
            if (destroyed) return;
            authority.rotate(selectedID());
            retired = detachResources(false, false);
        }
        retired.close();
    }

    /** Permanently closes admission and releases the Activity's runtime. */
    public void shutdown() {
        RetiredResources retired;
        QrScannerBridge scanner;
        synchronized (stateLock) {
            if (destroyed) return;
            destroyed = true;
            authority.setForeground(false, null);
            view = null;
            onInvalidate = null;
            onAuthorizationRetired = null;
            activity = null;
            scanner = qrScanner;
            qrScanner = null;
            retired = detachResources(false, false);
        }
        worker.shutdownNow();
        for (java.net.Socket socket : directRequests) closeSocket(socket);
        for (RelayTunnel tunnel : pairingTunnels) tunnel.close();
        retired.close();
        if (scanner != null) scanner.invalidate();
    }

    public Map<String, Object> snapshot() {
        Map<String, Object> value = new LinkedHashMap<>(store.snapshot());
        ConnectionEditorConnection selected = store.selected();
        RuntimeHostScope scope = authority.scope(selected == null ? null : selected.id);
        value.put("runtimeScope", scope == null ? null : scope.publicValue());
        value.put("authorizationCleanup", authorizationRetirementStatus());
        return value;
    }

    /** In-memory snapshot for Android's notification-only foreground service; never persisted. */
    public NotificationStreamConfig notificationStreamConfig(String language) {
        ConnectionEditorConnection selected = store.selected();
        if (selected == null || selected.authorizationID == null || "legacy".equals(selected.authorizationID)) {
            return null;
        }
        String url = selected.url == null ? "" : selected.url;
        boolean hasDirect = url.startsWith("http://") || url.startsWith("https://");
        if (!hasDirect && selected.relay == null) return null;
        boolean preferRelay = !hasDirect;
        return new NotificationStreamConfig(selected.id, selected.authorizationID,
                hasDirect ? url : "", selected.token, selected.relay, language, preferRelay);
    }

    public Map<String, Object> authorizationRetirementStatus() {
        List<ConnectionEditorRetirement> pending = store.pendingAuthorizationRetirements();
        int failed = 0;
        synchronized (retirementLock) {
            for (ConnectionEditorRetirement value : pending) {
                if (onAuthorizationRetired == null || failedRetirements.contains(value)) failed += 1;
            }
        }
        Map<String, Object> status = new LinkedHashMap<>();
        status.put("pending", pending.size());
        status.put("failed", failed);
        return status;
    }

    /** Retries cleanup only; it never repeats removal, reauthorization or a reset POST. */
    public void retryAuthorizationRetirements() {
        submit(this::retryAuthorizationRetirementsBlocking);
    }

    /** One retry round off the caller's thread; completes with the resulting safe counts. */
    public CompletableFuture<Map<String, Object>> retryAuthorizationRetirementsOnce() {
        CompletableFuture<Map<String, Object>> future = new CompletableFuture<>();
        if (!submit(() -> {
            try {
                retryAuthorizationRetirementsBlocking();
                future.complete(authorizationRetirementStatus());
            } catch (Throwable failure) {
                future.completeExceptionally(failure);
            }
        })) future.completeExceptionally(RuntimeHostScopeFailure.background());
        return future;
    }

    private void retryAuthorizationRetirementsBlocking() {
        synchronized (retirementLock) {
            if (destroyed || retirementRunning) return;
            retirementRunning = true;
        }
        try {
            List<ConnectionEditorRetirement> pending = store.pendingAuthorizationRetirements();
            synchronized (retirementLock) { failedRetirements.retainAll(pending); }
            for (ConnectionEditorRetirement value : pending) {
                if (destroyed) return;
                retireAuthorization(value);
            }
        } finally {
            synchronized (retirementLock) { retirementRunning = false; }
        }
    }

    private void retireAuthorization(ConnectionEditorRetirement value) {
        synchronized (retiring) {
            if (!store.pendingAuthorizationRetirements().contains(value) || !retiring.add(value)) return;
        }
        try {
            AuthorizationRetired cleanup = onAuthorizationRetired;
            if (cleanup == null) {
                synchronized (retirementLock) { failedRetirements.add(value); }
            } else {
                try {
                    cleanup.retire(value.connectionID, value.authorizationID);
                    store.acknowledgeAuthorizationRetirement(value.connectionID, value.authorizationID);
                    synchronized (retirementLock) { failedRetirements.remove(value); }
                } catch (Exception failure) {
                    boolean stillPending = store.pendingAuthorizationRetirements().contains(value);
                    synchronized (retirementLock) {
                        if (stillPending) failedRetirements.add(value);
                        else failedRetirements.remove(value);
                    }
                }
            }
        } finally {
            synchronized (retiring) { retiring.remove(value); }
        }
        // Counts only: never identifiers, credential state or callback error text.
        NshView target = view;
        if (target != null) target.send("runtime.authorizationRetirement", authorizationRetirementStatus());
    }

    // ----------------------------------------------------------------- host leases

    @Override
    public HostLease capture(HostLease.Scope expected) throws Exception {
        return captureVoice(expected, null);
    }

    @Override public HostLease captureVoice(HostLease.Scope expected, Object remote) throws Exception {
        if (remote != null && expected == null) throw RuntimeHostScopeFailure.stale();
        RuntimeHostScope parsed = null;
        if (expected != null) {
            parsed = new RuntimeHostScope(expected.hostID, expected.lease);
            // Re-validate through the shared parser so a hand-built scope cannot skip it.
            Map<String, Object> probe = new LinkedHashMap<>();
            probe.put("hostID", expected.hostID);
            probe.put("lease", expected.lease);
            parsed = RuntimeHostScope.parse(probe);
        }
        HostAdmission admission = admit(parsed, expected != null);
        Lease lease = new Lease(admission.connection, admission.generation, admission.expectedHost);
        if (remote != null) lease.voiceTarget = lease.confirmRemote(remote);
        leases.add(lease);
        if (!lease.isCurrent()) {
            lease.retire();
            leases.remove(lease);
            throw RuntimeHostScopeFailure.stale();
        }
        return lease;
    }

    /** Convenience for bridges that must observe the current admission without a JS scope. */
    public HostLease captureCurrent() throws Exception { return capture(null); }

    // ----------------------------------------------------------------- attachments

    /**
     * iOS AttachmentBridge's runtime half. The picker, journal and receipt phases stay
     * with AttachmentBridge; only the authenticated transport and the exact original
     * connection live here, so no URL or credential crosses the TSX bridge.
     */
    @Override
    public void validateAttachmentHost(HostLease.Scope expected) throws Exception {
        admitAttachments(expected, true);
    }

    @Override
    public Map<String, Object> uploadPlain(HostLease.Scope expected, byte[] data, String name, String mime)
            throws Exception {
        return uploadPlain(expected, data, name, mime, null);
    }

    @Override
    public Map<String, Object> uploadPlain(HostLease.Scope expected, byte[] data, String name, String mime, Object remoteTarget)
            throws Exception {
        HostAdmission admission = admitAttachments(expected, true);
        ConnectionEditorConnection connection = admission.connection;
        if (data == null || data.length == 0 || data.length > ATTACHMENT_LIMIT) {
            throw new RuntimeBridgeFailure("attachment_upload_invalid", "附件须为非空文件，且不超过 25 MiB");
        }
        if (name == null || name.isEmpty() || mime == null || mime.isEmpty()
                || RuntimeHostText.hasControl(name) || RuntimeHostText.hasControl(mime)) {
            throw new RuntimeBridgeFailure("attachment_upload_invalid", "无效的附件");
        }
        String digest = AttachmentUploadPolicy.sha256(data);
        String identifier = UUID.randomUUID().toString().toLowerCase(Locale.ROOT);
        String path = "/api/fs/prompt-attachments/" + identifier + "?storage=temporary";
        Request request;
        if (remoteTarget == null) {
            request = makeRequest(path, connection, "PUT", null, false);
        } else {
            RemoteTarget target = new RemoteTarget(remoteTarget);
            request = remoteWire(target, path, "PUT", connection, null);
            if (confirmRemoteTarget(target, admission) != null) throw new RuntimeBridgeFailure("remote_unavailable");
        }
        request.body = data;
        request.timeoutMs = 120000;
        request.headers.put("Content-Type", mime);
        request.headers.put("X-Yuri-Content-Length", Integer.toString(data.length));
        request.headers.put("X-Yuri-Sha256", digest);
        request.headers.put("X-Yuri-Mime", mime);
        request.headers.put("X-Yuri-Filename", AttachmentUploadPolicy.encode(name));
        HostLease.JsonResponse response = attachmentJSON(request, connection, admission.generation,
            admission.expectedHost);
        String message = "附件上传失败 (" + response.status + ")，请重新选择文件重试";
        if (response.status != 200 || !(response.body instanceof Map)
                || !Boolean.TRUE.equals(((Map<?, ?>) response.body).get("success"))) {
            throw new RuntimeBridgeFailure("attachment_upload_failed", message);
        }
        Map<?, ?> result = (Map<?, ?>) response.body;
        Object hostPath = result.get("path");
        Object size = result.get("size");
        if (!(hostPath instanceof String) || !digest.equals(result.get("sha256"))
                || !(size instanceof Number) || ((Number) size).longValue() != data.length) {
            throw new RuntimeBridgeFailure("attachment_upload_failed", message);
        }
        String localPath = RuntimeBridgeAttachments.localPath((String) hostPath);
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("uri", RuntimeBridgeAttachments.fileURL(localPath));
        value.put("name", name);
        value.put("mime", mime);
        value.put("size", data.length);
        return value;
    }

    @Override
    public AttachmentRuntime.Operation contactOperation(HostLease.Scope expected, String assistantID,
            Integer expectedGeneration, String requestID, AttachmentReceiptJournal.DraftContext context,
            AttachmentReceiptJournal journal) throws Exception {
        HostAdmission admission = admitAttachments(expected, true);
        final ConnectionEditorConnection connection = admission.connection;
        final RuntimeHostScope scope = admission.expectedHost;
        final int leaseGeneration = admission.generation;
        final String transportID = connection.transportID;
        final String authorizationID = connection.authorizationID;
        final String connectionVersion = connection.editorVersion;
        if (authorizationID == null || "legacy".equals(authorizationID) || transportID == null
                || connectionVersion == null || "legacy".equals(connectionVersion)) {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.AUTHORIZATION_UNAVAILABLE);
        }
        final AttachmentUploadPolicy policy = new AttachmentUploadPolicy(assistantID);
        final BooleanSupplier current = () -> attachmentCurrent(connection, leaseGeneration, scope,
            transportID, authorizationID, connectionVersion);
        AttachmentUploadPolicy.Send send = request -> attachmentSend(request, connection, leaseGeneration, scope,
            transportID, authorizationID, connectionVersion);
        policy.prepare(expectedGeneration, current, send);
        Integer generation = expectedGeneration != null ? expectedGeneration : policy.generation();
        if (generation == null) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        AttachmentReceiptJournal.Record record = new AttachmentReceiptJournal.Record(requestID, policy.uploadID,
            assistantID, connection.id, transportID, authorizationID, connectionVersion, generation,
            context.identity, context.revision, context.pageOperation, "prepared", null);
        journal.insert(record);
        policy.persistWith((phase, descriptor) -> journal.update(requestID, policy.uploadID, phase, descriptor));
        // Exact retirement keeps the original authenticated identity and never asks for
        // a new admission or scope, matching the iOS cleanup closure.
        AttachmentUploadPolicy.Send cleanup = request -> {
            if (!"DELETE".equals(request.method)) {
                throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            }
            ConnectionEditorConnection original = store.attachmentConnection(record.connectionID,
                record.transportID, record.authorizationID, record.connectionVersion);
            Request wire = makeRequest(request.path, original, "DELETE", null, false);
            if (request.data.length > 0) wire.body = request.data;
            wire.timeoutMs = 120000;
            wire.headers.put("Content-Type", "application/json");
            applyHeaders(wire, request.headers);
            HostLease.JsonResponse response = executeJSON(wire, original, null);
            return new AttachmentUploadPolicy.Response(response.status, response.body);
        };
        return new AttachmentRuntime.Operation(
            (data, name, mime) -> {
                try {
                    return policy.upload(data, name, mime, current, send);
                } catch (AttachmentUploadPolicy.Failure failure) {
                    if (!policy.attempted()) {
                        throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.NOT_DISPATCHED);
                    }
                    throw failure;
                }
            },
            () -> policy.reconcile(current, send),
            () -> {
                if (!policy.retired()) policy.retire(cleanup);
                journal.remove(requestID, policy.uploadID);
            },
            descriptor -> {
                policy.acknowledge(descriptor, () -> attachmentKnown(record));
                journal.remove(requestID, policy.uploadID);
            },
            policy::attempted);
    }

    @Override
    public AttachmentRuntime.Operation restoreOperation(AttachmentReceiptJournal.Record saved,
            HostLease.Scope expected, AttachmentReceiptJournal journal) throws Exception {
        final HostAdmission admission = expected == null ? null : admitAttachments(expected, true);
        if (admission != null && !admission.connection.id.equals(saved.connectionID)) {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.AUTHORIZATION_UNAVAILABLE);
        }
        // Cold restoration never captures a PUT capability; every GET/DELETE resolves
        // the exact original credential identity again.
        store.attachmentConnection(saved.connectionID, saved.transportID, saved.authorizationID,
            saved.connectionVersion);
        final AttachmentUploadPolicy policy = AttachmentUploadPolicy.restoring(saved.assistantID, saved.uploadID,
            saved.generation, saved.descriptor, saved.phase);
        policy.persistWith((phase, descriptor) ->
            journal.update(saved.requestID, saved.uploadID, phase, descriptor));
        final BooleanSupplier current = () -> admission != null
            && attachmentCurrent(admission.connection, admission.generation, admission.expectedHost,
                saved.transportID, saved.authorizationID, saved.connectionVersion);
        AttachmentUploadPolicy.Send send = request -> {
            if (!"GET".equals(request.method) && !"DELETE".equals(request.method)) {
                throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            }
            ConnectionEditorConnection original = store.attachmentConnection(saved.connectionID,
                saved.transportID, saved.authorizationID, saved.connectionVersion);
            Request wire = makeRequest(request.path, original, request.method, null, false);
            if (request.data.length > 0) wire.body = request.data;
            wire.timeoutMs = 120000;
            applyHeaders(wire, request.headers);
            HostLease.JsonResponse response = executeJSON(wire, original, null);
            store.attachmentConnection(saved.connectionID, saved.transportID, saved.authorizationID,
                saved.connectionVersion);
            return new AttachmentUploadPolicy.Response(response.status, response.body);
        };
        return new AttachmentRuntime.Operation(
            (data, name, mime) -> {
                throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            },
            () -> policy.reconcile(current, send),
            () -> {
                if (!policy.retired()) policy.retire(send);
                journal.remove(saved.requestID, saved.uploadID);
            },
            descriptor -> {
                policy.acknowledge(descriptor, () -> attachmentKnown(saved));
                journal.remove(saved.requestID, saved.uploadID);
            },
            () -> true);
    }

    private HostAdmission admitAttachments(HostLease.Scope expected, boolean required) throws Exception {
        if (expected == null) throw RuntimeHostScopeFailure.stale();
        Map<String, Object> probe = new LinkedHashMap<>();
        probe.put("hostID", expected.hostID);
        probe.put("lease", expected.lease);
        return admit(RuntimeHostScope.parse(probe), required);
    }

    private boolean attachmentCurrent(ConnectionEditorConnection connection, int leaseGeneration,
            RuntimeHostScope expected, String transportID, String authorizationID, String version) {
        try {
            checkHost(connection, leaseGeneration, expected);
            attachmentKnown(connection.id, transportID, authorizationID, version);
            return true;
        } catch (RuntimeBridgeFailure failure) {
            return false;
        }
    }

    private boolean attachmentKnown(AttachmentReceiptJournal.Record record) {
        return attachmentKnown(record.connectionID, record.transportID, record.authorizationID,
            record.connectionVersion);
    }

    private boolean attachmentKnown(String connectionID, String transportID, String authorizationID,
            String version) {
        try {
            store.attachmentConnection(connectionID, transportID, authorizationID, version);
            return true;
        } catch (RuntimeBridgeFailure failure) {
            return false;
        }
    }

    private AttachmentUploadPolicy.Response attachmentSend(AttachmentUploadPolicy.Request upload,
            ConnectionEditorConnection connection, int leaseGeneration, RuntimeHostScope expected,
            String transportID, String authorizationID, String version) throws Exception {
        checkHost(connection, leaseGeneration, expected);
        store.attachmentConnection(connection.id, transportID, authorizationID, version);
        Request wire = makeRequest(upload.path, connection, upload.method, null, false);
        if (upload.data.length > 0) wire.body = upload.data;
        wire.timeoutMs = 120000;
        applyHeaders(wire, upload.headers);
        HostLease.JsonResponse response = attachmentJSON(wire, connection, leaseGeneration, expected);
        store.attachmentConnection(connection.id, transportID, authorizationID, version);
        return new AttachmentUploadPolicy.Response(response.status, response.body);
    }

    private HostLease.JsonResponse attachmentJSON(Request request, ConnectionEditorConnection connection,
            int leaseGeneration, RuntimeHostScope expected) throws Exception {
        checkHost(connection, leaseGeneration, expected);
        HostLease.JsonResponse response = executeJSON(request, connection, null);
        checkHost(connection, leaseGeneration, expected);
        return response;
    }

    private static void applyHeaders(Request request, Map<String, String> headers) {
        if (headers == null) return;
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() == null || entry.getValue() == null) continue;
            request.headers.put(entry.getKey(), entry.getValue());
        }
    }

    // ----------------------------------------------------------------- gui preview

    /**
     * iOS guiPluginPreviewCapture: one admission plus the buffered GUI read lane.
     * The lossless openGui lane is not offered on Android, so an openGui-only
     * capture still reports unsupported instead of pretending to stream.
     */
    public GuiPluginPreviewBridge.Capture guiPluginPreviewCapture(RuntimeHostScope expectedHost) throws Exception {
        return guiPluginPreviewCapture(expectedHost, null, null);
    }

    public GuiPluginPreviewBridge.Capture guiPluginPreviewCapture(RuntimeHostScope expectedHost, Object remote, String directory) throws Exception {
        final HostAdmission admission = admit(expectedHost, true);
        final RemoteTarget target = remote == null ? null : new RemoteTarget(remote);
        if (target != null && (target.scopeGeneration == null || directory == null)) throw ResourceFailure.invalid();
        final String partition = target == null ? null : "remote-" + AttachmentUploadPolicy.sha256(
            String.join("\0", target.hubId, target.hostId, target.instanceId, target.scopeGeneration).getBytes(java.nio.charset.StandardCharsets.UTF_8));
        final Lease lease = new Lease(admission.connection, admission.generation, admission.expectedHost);
        leases.add(lease);
        if (!lease.isCurrent()) {
            lease.retire();
            leases.remove(lease);
            throw RuntimeHostScopeFailure.stale();
        }
        final RuntimeHostScope expected = admission.expectedHost;
        final ConnectionEditorConnection connection = admission.connection;
        final int leaseGeneration = admission.generation;
        final AtomicInteger readers = new AtomicInteger();
        RuntimeHostUri.Parts captured = RuntimeHostUri.parse(connection.url);
        final String capturedScheme = captured == null || captured.scheme == null ? "" : captured.scheme;
        final String capturedHost = captured == null || captured.host == null ? "" : captured.host;
        final int capturedPort = captured == null ? -1 : captured.effectivePort();

        GuiPluginPreviewBridge.GuiReader readGui = (host, request, limit) -> {
            if (request == null || limit <= 0 || limit > GuiPluginPreviewBridge.REPLY_LIMIT) {
                return ResourceWebPreviewScope.failedFuture(ResourceFailure.limit());
            }
            if (host == null || !expected.equals(host)) {
                return ResourceWebPreviewScope.failedFuture(ResourceFailure.stale());
            }
            CompletableFuture<GuiPluginPreviewBridge.Response> result = new CompletableFuture<>();
            java.util.concurrent.atomic.AtomicReference<java.net.Socket> socket = new java.util.concurrent.atomic.AtomicReference<>();
            var task = submit(result, () -> {
                if (readers.incrementAndGet() > GUI_READERS) {
                    readers.decrementAndGet();
                    result.completeExceptionally(ResourceFailure.busy());
                    return;
                }
                try {
                    if (result.isCancelled() || !lease.isCurrent()) throw ResourceFailure.stale();
                    if (remote != null) lease.confirmRemote(remote);
                    result.complete(guiPluginRead(request, connection, leaseGeneration, expected, limit, target, directory, opened -> {
                        socket.set(opened);
                        if (result.isCancelled()) closeSocket(opened);
                    }));
                } catch (Exception failure) {
                    result.completeExceptionally(failure);
                } finally {
                    socket.set(null);
                    readers.decrementAndGet();
                }
            });
            result.whenComplete((value, failure) -> {
                if (result.isCancelled()) {
                    task.cancel(true);
                    closeSocket(socket.getAndSet(null));
                }
            });
            return result;
        };

        ResourceWebPreviewScope.ResourceWebPreviewTransport resource = target == null ? ResourceWebPreviewBridge.transport(lease)
            : new ResourceWebPreviewScope.ResourceWebPreviewTransport((path, limit) -> {
                try {
                    return readGui.read(expected, GuiPluginPreviewBridge.Request.parse(Map.of("route", path, "method", "GET")), limit)
                        .thenApply(value -> new ResourceWebPreviewScope.ResourceWebPreviewResponse(value.status, value.mime, value.data));
                } catch (Exception failure) { return ResourceWebPreviewScope.failedFuture(failure); }
            }, lease, lease.remotePreviewSender(target));
        GuiPluginPreviewBridge.Capture capture = new GuiPluginPreviewBridge.Capture(expected,
            host -> lease.isCurrent(), resource,
            (path, limit) -> {
                throw ResourceFailure.unavailable();
            });
        capture.readGui = readGui;
        capture.partition = partition;
        capture.retire = () -> { leases.remove(lease); lease.retire(); };
        capture.isHostResourceURL = url -> {
            if (target != null || !lease.isCurrent()) return false;
            RuntimeHostUri.Parts parts = RuntimeHostUri.parse(url);
            return parts != null && parts.userInfo == null && parts.host != null && parts.scheme != null
                && ("http".equals(parts.scheme) || "https".equals(parts.scheme))
                && parts.scheme.equals(capturedScheme) && parts.host.equalsIgnoreCase(capturedHost)
                && parts.effectivePort() == capturedPort;
        };
        return capture;
    }

    /**
     * Acquires a loopback SOCKS5 gateway lease backed by `/api/gui-network/ws`
     * (local Host or a confirmed remote target). Mirrors iOS `acquireGuiNetwork`.
     * Must be called off the UI thread.
     */
    public GuiNetworkLeases.Lease acquireGuiNetwork(RuntimeHostScope expectedHost, Object remote) throws Exception {
        HostAdmission admission = admit(expectedHost, true);
        ConnectionEditorConnection connection = admission.connection;
        int leaseGeneration = admission.generation;
        RuntimeHostScope expected = admission.expectedHost;
        RemoteTarget target = remote == null ? null : new RemoteTarget(remote);
        String key;
        Set<String> direct;
        if (target != null) {
            if (target.scopeGeneration == null || connection.token.isEmpty()) throw ResourceFailure.invalid();
            if (confirmRemoteTarget(target, admission) != null) throw RuntimeHostScopeFailure.stale();
            checkHost(connection, leaseGeneration, expected);
            key = "remote:" + target.hubId + "\0" + target.hostId + "\0" + target.instanceId + "\0" + target.scopeGeneration;
            direct = java.util.Collections.emptySet();
        } else {
            key = "local:" + connection.id + ":" + leaseGeneration;
            direct = guiNetworkDirectTargets(connection);
        }
        java.util.function.BooleanSupplier current = () -> {
            try { checkHost(connection, leaseGeneration, expected); return true; }
            catch (RuntimeBridgeFailure stale) { return false; }
        };
        GuiNetworkGateway.Opener opener = (listener, cancel) -> {
            AtomicListener bridge = new AtomicListener() {
                @Override public void check() throws RuntimeBridgeFailure {
                    checkHost(connection, leaseGeneration, expected);
                }
            };
            bridge.listener = listener;
            bridge.check();
            if (connection.relay != null) {
                ConnectionEditorRelay relay = connection.relay;
                RelayTunnel tunnel = new RelayTunnel(relay.relayUrl, relay.serverId, relay.hostEncPubJwk);
                cancel.accept(tunnel::close);
                try {
                    String tokenValue = mintSocketUrlToken(connection, tunnel, 15000);
                    RelayTunnel.WebSocket opened;
                    if (target != null) {
                        Request wire = remoteWire(target, GuiNetworkGateway.PATH, "GET", connection, null);
                        opened = tunnel.openRemotePreviewNetwork(route(wire), tokenValue, target.instanceId, target.scopeGeneration);
                    } else {
                        opened = tunnel.openWebSocket(GuiNetworkGateway.PATH, tokenValue, 20);
                    }
                    bridge.check();
                    return new RelaySocket(opened, bridge, leaseGeneration, tunnel::close);
                } catch (Exception failure) {
                    tunnel.close();
                    throw failure;
                }
            }
            if (target != null) {
                Request wire = remoteWire(target, GuiNetworkGateway.PATH, "GET", connection, null);
                wire.headers.put("Origin", connection.url.replaceAll("/+$", ""));
                return openDirectSocket(wire.url.replaceFirst("^http", "ws"), wire.headers, bridge,
                        16 * 1024 + 4, true, cancel);
            }
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Origin", connection.url.replaceAll("/+$", ""));
            if (!connection.token.isEmpty()) headers.put("Authorization", "Bearer " + connection.token);
            String wsUrl = connection.url.replaceFirst("^http", "ws").replaceAll("/+$", "") + GuiNetworkGateway.PATH;
            return openDirectSocket(wsUrl, headers, bridge, 16 * 1024 + 4, true, cancel);
        };
        return guiNetworkLeases.acquire(key, direct, current, opener);
    }

    private static Set<String> guiNetworkDirectTargets(ConnectionEditorConnection connection) {
        Set<String> targets = new LinkedHashSet<>();
        if (connection.relay == null) addGuiNetworkDirectTarget(targets, connection.url);
        else addGuiNetworkDirectTarget(targets, connection.relay.relayUrl);
        return targets;
    }

    private static void addGuiNetworkDirectTarget(Set<String> targets, String url) {
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(url);
        if (parts == null || !parts.authority || parts.host == null) return;
        if (!"http".equals(parts.scheme) && !"https".equals(parts.scheme)
                && !"ws".equals(parts.scheme) && !"wss".equals(parts.scheme)) return;
        targets.add(GuiNetworkGateway.targetKey(parts.host, parts.effectivePort()));
    }

    private GuiPluginPreviewBridge.Response guiPluginRead(GuiPluginPreviewBridge.Request input,
            ConnectionEditorConnection connection, int leaseGeneration, RuntimeHostScope expected, int limit, RemoteTarget target, String directory,
            java.util.function.Consumer<java.net.Socket> onSocket)
            throws Exception {
        checkHost(connection, leaseGeneration, expected);
        String path = input.route;
        if (target != null && path.startsWith("/api/fs/")) {
            String[] segments = path.split("\\?", 2);
            java.util.List<String> query = new ArrayList<>();
            if (segments.length > 1) for (String pair : segments[1].split("&")) {
                if (!"directory".equals(java.net.URLDecoder.decode(pair.split("=", 2)[0], java.nio.charset.StandardCharsets.UTF_8))) query.add(pair);
            }
            query.add("directory=" + AttachmentUploadPolicy.encode(directory));
            path = segments[0] + "?" + String.join("&", query);
        }
        Request wire = target == null ? makeRequest(path, connection, input.method, null, false) : remoteWire(target, path, input.method, connection, null);
        if (input.body != null) {
            wire.body = input.body;
            if (!wire.headers.containsKey("Content-Type")) {
                wire.headers.put("Content-Type", "application/octet-stream");
            }
        }
        applyHeaders(wire, input.headers);
        if (target != null) wire.headers.put("x-opencode-directory", directory);
        wire.timeoutMs = input.route.equals("/api/plugin") || input.route.startsWith("/api/plugin/gui?") ? 25_000 : 300_000;
        GuiPluginPreviewBridge.Response response;
        if (connection.relay != null) {
            final java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
            RelayTunnel.Response result = tunnelFor(connection.relay).stream(route(wire), wire.method,
                wire.headers, wire.body, wire.timeoutMs / 1000, (status, headers) -> {
                    if (target != null && !target.scopeGeneration.equals(header(headers, "x-yuri-target-scope-generation"))) throw ResourceFailure.stale();
                    String declared = header(headers, "content-length");
                    if (declared != null) {
                        try {
                            if (Long.parseLong(declared.trim()) > limit) throw ResourceFailure.limit();
                        } catch (NumberFormatException ignored) {
                            // The byte bound below answers a malformed length.
                        }
                    }
                }, chunk -> {
                    if (buffer.size() + chunk.length > limit) throw ResourceFailure.limit();
                    buffer.write(chunk, 0, chunk.length);
                });
            GuiPluginRuntime.Head head = new GuiPluginRuntime.Head(result.status,
                normalizeHeaders(result.headers));
            response = new GuiPluginPreviewBridge.Response(head.status, head.mime, buffer.toByteArray(),
                head.headers);
        } else {
            RuntimeBridgeHttp.Response result = readDirect(wire, limit, onSocket);
            if (target != null && !target.scopeGeneration.equals(result.header("x-yuri-target-scope-generation"))) throw ResourceFailure.stale();
            GuiPluginRuntime.Head head = new GuiPluginRuntime.Head(result.status,
                normalizeHeaders(result.headers));
            response = new GuiPluginPreviewBridge.Response(head.status, head.mime, result.data, head.headers);
        }
        checkHost(connection, leaseGeneration, expected);
        return response;
    }

    private static void closeSocket(java.net.Socket socket) {
        if (socket != null) try { socket.close(); } catch (java.io.IOException ignored) { /* already closed */ }
    }

    private RuntimeBridgeHttp.Response readDirect(Request request, int limit,
            java.util.function.Consumer<java.net.Socket> onSocket) throws java.io.IOException {
        return readDirect(request.url, request.method, request.headers, request.body, limit, (int) request.timeoutMs, onSocket);
    }

    private RuntimeBridgeHttp.Response readDirect(String url, String method, Map<String, String> headers, byte[] body,
            int limit, int timeout, java.util.function.Consumer<java.net.Socket> onSocket) throws java.io.IOException {
        java.util.concurrent.atomic.AtomicReference<java.net.Socket> opened = new java.util.concurrent.atomic.AtomicReference<>();
        int connectTimeout = timeout == 0 ? CONNECT_TIMEOUT : Math.min(CONNECT_TIMEOUT, Math.max(1, timeout));
        try {
            return RuntimeBridgeHttp.read(url, method, headers, body, limit, connectTimeout, timeout, socket -> {
                opened.set(socket);
                trackDirectSocket(socket);
                if (onSocket != null) onSocket.accept(socket);
            });
        } finally {
            untrackDirectSocket(opened.get());
        }
    }

    private void trackDirectSocket(java.net.Socket socket) {
        directRequests.add(socket);
        if (destroyed || Thread.currentThread().isInterrupted()) closeSocket(socket);
    }

    private void untrackDirectSocket(java.net.Socket socket) {
        if (socket != null) directRequests.remove(socket);
    }

    private final class Lease implements HostLease, PasskeyTransportSource, NotificationHostScope.Authorization,
            TerminalTransport.RawPost, VoiceRecognitionRuntime.RawUpload, SpeechPlaybackBridge.TextPost,
            SpeechPlaybackBridge.BackgroundSpeechLease, VolcengineSpeechTicket.Source {
        private final ConnectionEditorConnection connection;
        private final int leaseGeneration;
        private final int leaseHostEpoch;
        private RemoteTarget voiceTarget;
        private final Scope scope;
        private final List<Runnable> cleanups = new ArrayList<>();
        private boolean retired;

        Lease(ConnectionEditorConnection connection, int leaseGeneration, RuntimeHostScope scope) {
            this.connection = connection.copy();
            this.leaseGeneration = leaseGeneration;
            synchronized (stateLock) { this.leaseHostEpoch = hostEpoch; }
            this.scope = scope.toLeaseScope();
        }

        @Override public boolean isSpeechHostCurrent() {
            try {
                checkHostForBackgroundSpeech(connection, leaseHostEpoch);
                return true;
            } catch (RuntimeBridgeFailure failure) {
                return false;
            }
        }

        @Override public void onSpeechHostRetired(Runnable cleanup) {
            if (cleanup == null) return;
            synchronized (stateLock) {
                if (!destroyed && hostEpoch == leaseHostEpoch) {
                    speechHostRetireCallbacks.add(cleanup);
                    return;
                }
            }
            cleanup.run();
        }

        @Override public Scope scope() { return scope; }

        /**
         * Durable authorization generation of the captured connection. It rotates on
         * re-pair, origin or credential change and is never derived from JS or the editor
         * version; a legacy record without one stays null so receipt owners fail closed.
         */
        @Override public String authorizationID() { return connection.authorizationID; }

        @Override public PasskeyTransport passkeyTransport() throws Exception {
            return RuntimeBridge.this.passkeyTransport(
                new HostAdmission(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope)));
        }

        @Override public boolean isCurrent() {
            synchronized (cleanups) { if (retired) return false; }
            try {
                checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
                return true;
            } catch (RuntimeBridgeFailure failure) {
                return false;
            }
        }

        @Override public void onRetire(Runnable cleanup) {
            synchronized (cleanups) {
                if (!retired) { cleanups.add(cleanup); return; }
            }
            cleanup.run();
        }

        void retire() {
            List<Runnable> pending;
            synchronized (cleanups) {
                if (retired) return;
                retired = true;
                pending = new ArrayList<>(cleanups);
                cleanups.clear();
            }
            for (Runnable cleanup : pending) {
                try { cleanup.run(); } catch (RuntimeException ignored) { /* isolation */ }
            }
        }

        private boolean alive() {
            synchronized (cleanups) { return !retired; }
        }

        @Override public CompletableFuture<JsonResponse> json(String path, String method, Map<String, ?> body) {
            CompletableFuture<JsonResponse> future = new CompletableFuture<>();
            if (!submit(() -> {
                try { future.complete(jsonBlocking(path, method, body)); }
                catch (Throwable failure) { future.completeExceptionally(failure); }
            })) future.completeExceptionally(RuntimeHostScopeFailure.stale());
            return future;
        }

        private JsonResponse jsonBlocking(String path, String method, Map<String, ?> body) throws Exception {
            if (!alive()) throw RuntimeHostScopeFailure.stale();
            String verb = method == null ? "GET" : method.toUpperCase(Locale.ROOT);
            if (!verb.matches("[A-Z]+")) throw new RuntimeBridgeFailure("invalid_http_method");
            Object payload = body == null ? null : new LinkedHashMap<String, Object>(body);
            Request request = voiceTarget == null ? makeRequest(path, connection, verb, payload, false)
                : remoteWire(voiceTarget, path, verb, connection, payload);
            checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
            HostLease.JsonResponse response = voiceTarget == null && "/api/voice/settings".equals(path) && "GET".equals(verb) && body == null
                ? readVoiceSettings(request, connection, leaseGeneration) : executeJSON(request, connection, null);
            if (!alive()) throw RuntimeHostScopeFailure.stale();
            checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
            return response;
        }

        @Override public CompletableFuture<RawResponse> read(String path, int limit) {
            CompletableFuture<RawResponse> future = new CompletableFuture<>();
            if (!submit(() -> {
                try { future.complete(readBlocking(path, limit)); }
                catch (Throwable failure) { future.completeExceptionally(failure); }
            })) future.completeExceptionally(RuntimeHostScopeFailure.stale());
            return future;
        }

        private RawResponse readBlocking(String path, int limit) throws Exception {
            return readBlocking(path, limit, null, null);
        }

        @Override public CompletableFuture<RawResponse> readMediaRange(String path, long start, long end) {
            return readMediaRange(path, start, end, null, null);
        }

        private RemoteTarget confirmRemote(Object input) throws Exception {
            RemoteTarget target = new RemoteTarget(input);
            if (target.scopeGeneration == null) throw RuntimeHostScopeFailure.stale();
            HostAdmission admission = new HostAdmission(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
            if (confirmRemoteTarget(target, admission) != null) throw RuntimeHostScopeFailure.stale();
            return target;
        }

        @Override public RawResponse readRemoteProjectIcon(Object input, String path, int limit) throws Exception {
            return readBlocking(path, limit, null, null, confirmRemote(input));
        }

        @Override public ResourceWebPreviewScope.ResourceWebPreviewTransport remoteWebPreview(Object input) throws Exception {
            return new ResourceWebPreviewScope.ResourceWebPreviewTransport(null, this, remotePreviewSender(confirmRemote(input)));
        }

        @Override public Socket openRemotePreviewNetwork(Object input, SocketListener listener,
                java.util.function.Consumer<Runnable> cancel) throws Exception {
            RemoteTarget target = confirmRemote(input);
            Request wire = remoteWire(target, "/api/gui-network/ws", "GET", connection, null);
            RuntimeHostScope expected = RuntimeHostScope.fromLeaseScope(scope);
            AtomicListener bridge = new AtomicListener() {
                @Override public void check() throws RuntimeBridgeFailure {
                    checkHost(connection, leaseGeneration, expected);
                }
            };
            bridge.listener = listener;
            bridge.check();
            if (connection.relay != null) {
                ConnectionEditorRelay relay = connection.relay;
                RelayTunnel tunnel = new RelayTunnel(relay.relayUrl, relay.serverId, relay.hostEncPubJwk);
                cancel.accept(tunnel::close);
                try {
                    String tokenValue = mintSocketUrlToken(connection, tunnel, 15000);
                    RelayTunnel.WebSocket opened = tunnel.openRemotePreviewNetwork(route(wire),
                            tokenValue, target.instanceId, target.scopeGeneration);
                    bridge.check();
                    return new RelaySocket(opened, bridge, leaseGeneration, tunnel::close);
                } catch (Exception failure) {
                    tunnel.close();
                    throw failure;
                }
            }
            wire.headers.put("Origin", connection.url.replaceAll("/+$", ""));
            return openDirectSocket(wire.url.replaceFirst("^http", "ws"), wire.headers, bridge,
                    16 * 1024 + 4, true, cancel);
        }

        private ResourceWebPreviewScope.ResourceWebPreviewTransport.Send remotePreviewSender(RemoteTarget target) {
            return (method, path, body, headers, limit) -> {
                CompletableFuture<ResourceWebPreviewScope.ResourceWebPreviewResponse> result = new CompletableFuture<>();
                if (!submit(() -> {
                    try {
                        boolean registration = method.equals("POST") && path.equals("/api/preview/targets");
                        boolean read = method.equals("GET") && path.startsWith("/api/preview/proxy/");
                        if (!alive() || !(registration || read) || limit <= 0 || limit > ResourceWebPreviewScope.RESPONSE_LIMIT
                                || !"1".equals(headers.get("X-Yuri-Native-Preview"))
                                || !Set.of("X-Yuri-Native-Preview", "X-Yuri-Preview-Token").containsAll(headers.keySet())) throw ResourceFailure.invalid();
                        Request wire = remoteWire(target, path, method, connection, null);
                        wire.body = body;
                        wire.headers.put("Accept", registration ? "application/json" : "*/*");
                        if (body != null) wire.headers.put("Content-Type", "application/json");
                        wire.headers.putAll(headers);
                        wire.timeoutMs = 60_000;
                        RawResponse response = readWire(wire, limit, null, null, target);
                        result.complete(new ResourceWebPreviewScope.ResourceWebPreviewResponse(response.status, response.mime, response.data, response.header("content-security-policy")));
                    } catch (Exception failure) { result.completeExceptionally(failure); }
                })) result.completeExceptionally(RuntimeHostScopeFailure.stale());
                return result;
            };
        }

        @Override public RemoteMedia remoteMedia(Object input, String directory) throws Exception {
            RemoteTarget target = confirmRemote(input);
            String directoryQuery = "&directory=" + ResourceWebPreviewScope.percentEncode(directory);
            return new RemoteMedia() {
                @Override public RawResponse stat(String path) throws Exception {
                    return readBlocking("/api/fs/stat?path=" + ResourceWebPreviewScope.percentEncode(path) + directoryQuery,
                        64 * 1024, null, null, target);
                }

                @Override public RawResponse read(String path, int limit) throws Exception {
                    if (limit <= 0 || limit > ResourceMediaPolicy.BINARY_LIMIT) throw RuntimeHostScopeFailure.stale();
                    return readBlocking("/api/fs/raw?path=" + ResourceWebPreviewScope.percentEncode(path) + directoryQuery,
                        limit, null, null, target);
                }

                @Override public CompletableFuture<RawResponse> range(String path, long start, long end) {
                    return readMediaRange(path, start, end, target, directoryQuery);
                }
            };
        }

        private CompletableFuture<RawResponse> readMediaRange(String path, long start, long end, RemoteTarget target, String directoryQuery) {
            CompletableFuture<RawResponse> result = new CompletableFuture<>();
            if (start < 0 || end < start || end - start >= 1024 * 1024 || !RuntimeHostText.isAbsoluteHostPath(path)) {
                result.completeExceptionally(RuntimeHostScopeFailure.stale());
                return result;
            }
            java.util.concurrent.atomic.AtomicReference<java.net.Socket> socket = new java.util.concurrent.atomic.AtomicReference<>();
            var task = submit(result, () -> {
                try {
                    String route = "/api/fs/raw?path=" + ResourceWebPreviewScope.percentEncode(path) + (directoryQuery == null ? "" : directoryQuery);
                    result.complete(readBlocking(route, (int) (end - start + 1), "bytes=" + start + "-" + end, opened -> {
                        socket.set(opened);
                        if (result.isCancelled()) closeSocket(opened);
                    }, target));
                } catch (Exception failure) {
                    result.completeExceptionally(failure);
                } finally {
                    socket.set(null);
                }
            });
            result.whenComplete((value, failure) -> {
                if (result.isCancelled()) { task.cancel(true); closeSocket(socket.getAndSet(null)); }
            });
            return result;
        }

        private RawResponse readBlocking(String path, int limit, String range, java.util.function.Consumer<java.net.Socket> onSocket) throws Exception {
            return readBlocking(path, limit, range, onSocket, null);
        }

        private RawResponse readBlocking(String path, int limit, String range, java.util.function.Consumer<java.net.Socket> onSocket, RemoteTarget target) throws Exception {
            if (!alive()) throw RuntimeHostScopeFailure.stale();
            if (limit <= 0 || limit > 25 * 1024 * 1024) throw new RuntimeBridgeFailure("invalid_read_request", "无效的文件读取请求");
            RuntimeHostUri.Parts parts = RuntimeHostUri.parse(path);
            if (parts == null) throw new RuntimeBridgeFailure("invalid_read_request", "无效的文件读取请求");
            String route = parts.path;
            String decodedIconPath = route.startsWith("/api/projects/") ? RuntimeHostUri.percentDecode(route) : null;
            boolean icon = decodedIconPath != null && decodedIconPath.matches("/api/projects/[^/]+/icon")
                    && parts.query != null && parts.query.matches("v=[1-9][0-9]{0,15}");
            if (icon && limit > 5 * 1024 * 1024) throw new RuntimeBridgeFailure("invalid_read_request", "无效的文件读取请求");
            // /api/fs/read is the terminal discovery read; the resource routes keep their
            // exact iOS allowlist and the contact-attachment route stays query-free.
            boolean allowed = icon || "/api/fs/stat".equals(route) || "/api/fs/read".equals(route)
                || "/api/fs/raw".equals(route)
                || route.startsWith("/api/fs/serve/")
                || (parts.query == null && route.matches("/api/yuri/assistants/[^/]+/contact/attachments/[A-Za-z0-9][A-Za-z0-9._-]{0,127}"));
            if (!allowed) throw new RuntimeBridgeFailure("invalid_read_request", "无效的文件读取请求");
            Request request = target == null ? makeRequest(path, connection, "GET", null, false) : remoteWire(target, path, "GET", connection, null);
            request.headers.put("Accept", icon ? "image/*" : "*/*");
            if (range != null) request.headers.put("Range", range);
            request.timeoutMs = range == null ? 60000 : 30000;
            return readWire(request, limit, range, onSocket, target);
        }

        private RawResponse readWire(Request request, int limit, String range, java.util.function.Consumer<java.net.Socket> onSocket, RemoteTarget target) throws Exception {
            checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
            if (connection.relay != null) {
                final java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
                RelayTunnel.Response response = tunnelFor(connection.relay).stream(route(request), request.method,
                    request.headers, request.body, request.timeoutMs / 1000, (status, headers) -> {
                        if (range != null && status != 206) throw RuntimeHostScopeFailure.stale();
                        if (target != null && !target.scopeGeneration.equals(header(headers, "x-yuri-target-scope-generation"))) throw RuntimeHostScopeFailure.stale();
                        String declared = header(headers, "content-length");
                        if (declared != null) {
                            try {
                                if (Long.parseLong(declared.trim()) > limit) {
                                    throw new RuntimeBridgeFailure("resource_limit", "文件超过原生预览大小限制");
                                }
                            } catch (NumberFormatException ignored) {
                                // A malformed length is answered by the byte bound below.
                            }
                        }
                    }, chunk -> {
                        if (buffer.size() + chunk.length > limit) {
                            throw new RuntimeBridgeFailure("resource_limit", "文件超过原生预览大小限制");
                        }
                        buffer.write(chunk, 0, chunk.length);
                    });
                checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
                String relayMime = header(response.headers, "content-type");
                return new RawResponse(response.status,
                    relayMime == null ? "application/octet-stream" : relayMime, buffer.toByteArray(),
                    normalizeHeaders(response.headers));
            }
            RuntimeBridgeHttp.Response response = readDirect(request, limit, onSocket);
            checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
            if (target != null && !target.scopeGeneration.equals(response.header("x-yuri-target-scope-generation"))) throw RuntimeHostScopeFailure.stale();
            String mime = response.header("content-type");
            return new RawResponse(response.status, mime == null ? "application/octet-stream" : mime, response.data,
                normalizeHeaders(response.headers));
        }

        /**
         * One interface, two exact Host requests: terminal input posts a raw {@code text/plain}
         * body to one session's input route; speech posts {@code {text}} to a TTS route and
         * accepts audio. Anything else is invalid, never a generic proxy.
         */
        @Override public RawResponse postText(String path, String text) throws Exception {
            if (path == null || text == null || text.isEmpty()) {
                throw new RuntimeBridgeFailure("invalid_post", "无效的请求内容");
            }
            if (path.matches("/api/terminal/[A-Za-z0-9_-]{1,128}/input")) {
                if (RuntimeHostText.utf8Length(text) > TERMINAL_LIMIT) {
                    throw new RuntimeBridgeFailure("invalid_post", "无效的请求内容");
                }
                Map<String, String> headers = new LinkedHashMap<>();
                headers.put("Content-Type", "text/plain");
                return postRaw(path, headers, text.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                    TERMINAL_LIMIT, 15000);
            }
            if ("/api/tts/speak".equals(path) || "/api/tts/say/speak".equals(path)
                    || "/api/dictation/tts/speak".equals(path)) {
                if ("/api/tts/speak".equals(path) ? text.length() > 10_000 : RuntimeHostText.utf8Length(text) > 4096) {
                    throw new RuntimeBridgeFailure("invalid_post", "无效的朗读请求");
                }
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("text", text);
                Map<String, String> headers = new LinkedHashMap<>();
                headers.put("Accept", "audio/*");
                return postRaw(path, headers,
                    RuntimeBridgeJson.stringify(body).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                    SPEECH_LIMIT, 60000);
            }
            throw new RuntimeBridgeFailure("invalid_post", "无效的请求内容");
        }

        /** Exactly POST /api/stt/transcribe with audio/wav, the capturing lease's credential. */
        @Override public RawResponse postBytes(String path, String mime, byte[] body) throws Exception {
            if (!"/api/stt/transcribe".equals(path) || !"audio/wav".equals(mime)) {
                throw new RuntimeBridgeFailure("invalid_post", "无效的请求内容");
            }
            if (body == null || body.length == 0 || body.length > RECOGNITION_FILE_LIMIT) {
                throw new RuntimeBridgeFailure("invalid_post", "音频超过大小限制");
            }
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "audio/wav");
            return postRaw(path, headers, body, RECOGNITION_RESPONSE_LIMIT, 90000);
        }

        @Override public RawResponse requestSpeechTicket(String kind) throws Exception {
            if (!"asr".equals(kind) && !"tts".equals(kind)) throw new RuntimeBridgeFailure("invalid_post");
            byte[] body = RuntimeBridgeJson.stringify(Map.of("kind", kind)).getBytes(java.nio.charset.StandardCharsets.UTF_8);
            Map<String, String> headers = Map.of("Content-Type", "application/json", "Accept", "application/json");
            if ("tts".equals(kind)) {
                return postRawForBackgroundSpeech("/api/voice/session", headers, body,
                    VolcengineSpeechTicket.TICKET_LIMIT, 20000);
            }
            return postRaw("/api/voice/session", headers, body, VolcengineSpeechTicket.TICKET_LIMIT, 20000);
        }

        private RawResponse postRawForBackgroundSpeech(String path, Map<String, String> headers, byte[] body,
                int limit, long timeoutMs) throws Exception {
            checkHostForBackgroundSpeech(connection, leaseHostEpoch);
            Request request = voiceTarget == null ? makeRequest(path, connection, "POST", null, false)
                : remoteWire(voiceTarget, path, "POST", connection, null);
            if (headers != null) {
                for (Map.Entry<String, String> entry : headers.entrySet()) {
                    if (entry.getKey() == null || entry.getValue() == null) continue;
                    request.headers.put(entry.getKey(), entry.getValue());
                }
            }
            request.body = body;
            request.timeoutMs = timeoutMs;
            if (connection.relay != null) {
                final java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
                RelayTunnel.Response response = tunnelFor(connection.relay).stream(route(request), "POST",
                    request.headers, body, Math.max(1, timeoutMs / 1000), (status, received) -> {
                        String declared = header(received, "content-length");
                        if (declared != null) {
                            try {
                                if (Long.parseLong(declared.trim()) > limit) {
                                    throw new RuntimeBridgeFailure("post_limit", "响应超过大小限制");
                                }
                            } catch (NumberFormatException ignored) {
                                // The byte bound in onData answers a malformed length.
                            }
                        }
                    }, chunk -> {
                        if (buffer.size() + chunk.length > limit) {
                            throw new RuntimeBridgeFailure("post_limit", "响应超过大小限制");
                        }
                        buffer.write(chunk, 0, chunk.length);
                    });
                checkHostForBackgroundSpeech(connection, leaseHostEpoch);
                String relayMime = header(response.headers, "content-type");
                return new RawResponse(response.status,
                    relayMime == null ? "application/octet-stream" : relayMime, buffer.toByteArray(),
                    normalizeHeaders(response.headers));
            }
            RuntimeBridgeHttp.Response response = readDirect(request, limit, null);
            checkHostForBackgroundSpeech(connection, leaseHostEpoch);
            String mimeHeader = response.header("content-type");
            return new RawResponse(response.status,
                mimeHeader == null ? "application/octet-stream" : mimeHeader, response.data,
                normalizeHeaders(response.headers));
        }

        private RawResponse postRaw(String path, Map<String, String> headers, byte[] body, int limit, long timeoutMs)
                throws Exception {
            if (!alive()) throw RuntimeHostScopeFailure.stale();
            Request request = voiceTarget == null ? makeRequest(path, connection, "POST", null, false)
                : remoteWire(voiceTarget, path, "POST", connection, null);
            if (headers != null) {
                for (Map.Entry<String, String> entry : headers.entrySet()) {
                    if (entry.getKey() == null || entry.getValue() == null) continue;
                    request.headers.put(entry.getKey(), entry.getValue());
                }
            }
            request.body = body;
            request.timeoutMs = timeoutMs;
            checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
            if (connection.relay != null) {
                final java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
                RelayTunnel.Response response = tunnelFor(connection.relay).stream(route(request), "POST",
                    request.headers, body, Math.max(1, timeoutMs / 1000), (status, received) -> {
                        String declared = header(received, "content-length");
                        if (declared != null) {
                            try {
                                if (Long.parseLong(declared.trim()) > limit) {
                                    throw new RuntimeBridgeFailure("post_limit", "响应超过大小限制");
                                }
                            } catch (NumberFormatException ignored) {
                                // The byte bound in onData answers a malformed length.
                            }
                        }
                    }, chunk -> {
                        if (buffer.size() + chunk.length > limit) {
                            throw new RuntimeBridgeFailure("post_limit", "响应超过大小限制");
                        }
                        buffer.write(chunk, 0, chunk.length);
                    });
                checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
                String relayMime = header(response.headers, "content-type");
                return new RawResponse(response.status,
                    relayMime == null ? "application/octet-stream" : relayMime, buffer.toByteArray(),
                    normalizeHeaders(response.headers));
            }
            RuntimeBridgeHttp.Response response = readDirect(request, limit, null);
            checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
            String mimeHeader = response.header("content-type");
            return new RawResponse(response.status,
                mimeHeader == null ? "application/octet-stream" : mimeHeader, response.data,
                normalizeHeaders(response.headers));
        }

        @Override public CompletableFuture<Socket> openWebSocket(String path, SocketListener listener) {
            CompletableFuture<Socket> future = new CompletableFuture<>();
            if (!submit(() -> {
                try { future.complete(openSocketBlocking(path, listener)); }
                catch (Throwable failure) { future.completeExceptionally(failure); }
            })) future.completeExceptionally(RuntimeHostScopeFailure.stale());
            return future;
        }

        private Socket openSocketBlocking(String path, SocketListener listener) throws Exception {
            if (voiceTarget != null) throw new RuntimeBridgeFailure("remote_dictation_ws_unavailable");
            if (!alive()) throw RuntimeHostScopeFailure.stale();
            if (!"/api/terminal/ws".equals(path) && !"/api/dictation/ws".equals(path)
                    && !"/api/remote-desktop/ws".equals(path) && !"/api/global/event/ws".equals(path)) {
                throw new RuntimeBridgeFailure("invalid_websocket_request", "无效的 WebSocket 请求");
            }
            checkHost(connection, leaseGeneration, RuntimeHostScope.fromLeaseScope(scope));
            ConnectionEditorConnection captured = connection;
            RuntimeHostScope expected = RuntimeHostScope.fromLeaseScope(scope);
            AtomicListener bridge = new AtomicListener() {
                @Override public void check() throws RuntimeBridgeFailure {
                    checkHost(captured, leaseGeneration, expected);
                }
            };
            bridge.listener = listener;
            if (connection.relay != null) {
                String tokenValue = mintSocketUrlToken(connection, tunnelFor(connection.relay), 10000);
                RelayTunnel.WebSocket socket = tunnelFor(connection.relay)
                    .openWebSocket(path, tokenValue, 20);
                return new RelaySocket(socket, bridge, leaseGeneration);
            }
            var headers = new LinkedHashMap<String, String>();
            headers.put("Origin", connection.url.replaceAll("/+$", ""));
            if (!connection.token.isEmpty()) headers.put("Authorization", "Bearer " + connection.token);
            String url = connection.url.startsWith("https")
                ? "wss" + connection.url.substring(5)
                : "ws" + connection.url.substring(4);
            return openDirectSocket(url + path, headers, bridge, 1024 * 1024, false, null);
        }
    }

    private HostLease.Socket openDirectSocket(String url, Map<String, String> headers, AtomicListener bridge,
            int maxMessageBytes, boolean verifyEndpoint, java.util.function.Consumer<Runnable> cancel) throws Exception {
        java.util.concurrent.atomic.AtomicReference<java.net.Socket> opened = new java.util.concurrent.atomic.AtomicReference<>();
        try {
            RuntimeBridgeWebSocket client = RuntimeBridgeWebSocket.connect(url, headers, CONNECT_TIMEOUT,
                maxMessageBytes, new RuntimeBridgeWebSocket.Listener() {
                    @Override public void onOpen() { /* listener sees text/binary frames */ }

                    @Override public void onText(String text) { bridge.onText(text); }

                    @Override public void onBinary(byte[] data) { bridge.onBinary(data); }

                    @Override public void onClosed(int code, String reason, Throwable failure) {
                        untrackDirectSocket(opened.get());
                        bridge.onClosed(failure == null && code == 4001
                            ? new RuntimeBridgeFailure("authentication_required")
                            : failure);
                    }
                }, verifyEndpoint, socket -> {
                    opened.set(socket);
                    trackDirectSocket(socket);
                    if (cancel != null) cancel.accept(() -> closeSocket(socket));
                });
            return new DirectSocket(client);
        } catch (Exception failure) {
            untrackDirectSocket(opened.get());
            throw failure;
        }
    }

    private abstract static class AtomicListener {
        HostLease.SocketListener listener;

        abstract void check() throws RuntimeBridgeFailure;

        void onText(String text) {
            if (listener == null) return;
            try { check(); listener.onText(text); } catch (Exception failure) { /* stale: drop */ }
        }

        void onBinary(byte[] data) {
            if (listener == null) return;
            try { check(); listener.onBinary(data); } catch (Exception failure) { /* stale: drop */ }
        }

        void onClosed(Throwable failure) {
            if (listener == null) return;
            listener.onClosed(failure);
            listener = null;
        }
    }

    private static final class DirectSocket implements HostLease.Socket {
        private final RuntimeBridgeWebSocket client;
        private boolean closed;

        DirectSocket(RuntimeBridgeWebSocket client) { this.client = client; }

        @Override public CompletableFuture<Void> sendText(String text) {
            try {
                client.sendText(text);
                return CompletableFuture.completedFuture(null);
            } catch (Exception failure) {
                CompletableFuture<Void> future = new CompletableFuture<>();
                future.completeExceptionally(failure);
                return future;
            }
        }

        @Override public CompletableFuture<Void> sendBinary(byte[] data) {
            try {
                client.sendBinary(data);
                return CompletableFuture.completedFuture(null);
            } catch (Exception failure) {
                CompletableFuture<Void> future = new CompletableFuture<>();
                future.completeExceptionally(failure);
                return future;
            }
        }

        @Override public void close() {
            if (closed) return;
            closed = true;
            client.close();
        }
    }

    private static final class RelaySocket implements HostLease.Socket {
        private final RelayTunnel.WebSocket socket;
        private final AtomicListener listener;
        private final Runnable onClose;
        private final Thread pump;
        private volatile boolean closed;

        RelaySocket(RelayTunnel.WebSocket socket, AtomicListener listener, int generation) {
            this(socket, listener, generation, null);
        }

        RelaySocket(RelayTunnel.WebSocket socket, AtomicListener listener, int generation, Runnable onClose) {
            this.socket = socket;
            this.listener = listener;
            this.onClose = onClose;
            this.pump = new Thread(() -> {
                try {
                    while (!closed) {
                        RelayTunnel.Inbox.Message message = socket.receive();
                        if (message.isClosed()) {
                            listener.onClosed(message.closeCode == 4001
                                ? new RuntimeBridgeFailure("authentication_required") : null);
                            return;
                        }
                        if (message.text != null) listener.onText(message.text);
                        else listener.onBinary(message.binary);
                    }
                } catch (Exception failure) {
                    if (!closed) listener.onClosed(failure);
                }
            }, "yuri-nsh-lease-socket");
            pump.setDaemon(true);
            pump.start();
        }

        @Override public CompletableFuture<Void> sendText(String text) {
            try {
                socket.send(text);
                return CompletableFuture.completedFuture(null);
            } catch (Exception failure) {
                CompletableFuture<Void> future = new CompletableFuture<>();
                future.completeExceptionally(failure);
                return future;
            }
        }

        @Override public CompletableFuture<Void> sendBinary(byte[] data) {
            try {
                socket.sendBinary(data);
                return CompletableFuture.completedFuture(null);
            } catch (Exception failure) {
                CompletableFuture<Void> future = new CompletableFuture<>();
                future.completeExceptionally(failure);
                return future;
            }
        }

        @Override public void close() {
            if (closed) return;
            closed = true;
            socket.close();
            if (onClose != null) onClose.run();
            listener.onClosed(null);
        }
    }

    /**
     * Authenticated SSE/byte stream for transports that own their own framing (terminal
     * streams, previews). Same admission and cancellation rules as the internal streams.
     */
    public Stream openStream(HostLease.Scope expected, String path, Map<String, String> headers, long timeoutMs,
                             StreamListener listener) throws Exception {
        RuntimeHostScope parsed = expected == null ? null : RuntimeHostScope.parse(scopeMap(expected));
        HostAdmission admission = admit(parsed, expected != null);
        Request request = makeRequest(path, admission.connection, "GET", null, false);
        if (headers != null) {
            for (Map.Entry<String, String> header : headers.entrySet()) {
                if (header.getKey() == null || header.getValue() == null) continue;
                if ("authorization".equalsIgnoreCase(header.getKey()) || "host".equalsIgnoreCase(header.getKey())) continue;
                request.headers.put(header.getKey(), header.getValue());
            }
        }
        if (!request.headers.containsKey("Accept")) request.headers.put("Accept", "text/event-stream");
        request.timeoutMs = Math.max(1000, timeoutMs);
        StreamJob job = new StreamJob();
        Thread thread = new Thread(() -> {
            try {
                checkHost(admission.connection, admission.generation, admission.expectedHost);
                if (admission.connection.relay != null) {
                    tunnelFor(admission.connection.relay).stream(route(request), request.method, request.headers, null,
                        Math.max(1, timeoutMs / 1000), (status, received) -> {
                            if (!job.active()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                            listener.onOpen(status, received);
                        }, chunk -> {
                            if (!job.active()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                            checkHost(admission.connection, admission.generation, admission.expectedHost);
                            listener.onData(chunk);
                        }, job::attach);
                    if (job.active()) listener.onClosed(null);
                    return;
                }
                RuntimeBridgeHttp.Stream stream = RuntimeBridgeHttp.open(request.url, request.method, request.headers,
                    null, CONNECT_TIMEOUT, (int) Math.min(Integer.MAX_VALUE, request.timeoutMs),
                    socket -> job.attach(() -> closeSocket(socket)));
                if (!job.active()) { stream.close(); return; }
                listener.onOpen(stream.status, stream.headers);
                byte[] buffer = new byte[8192];
                try (InputStream input = stream.body) {
                    while (job.active()) {
                        int count = input.read(buffer);
                        if (count < 0) break;
                        checkHost(admission.connection, admission.generation, admission.expectedHost);
                        byte[] chunk = new byte[count];
                        System.arraycopy(buffer, 0, chunk, 0, count);
                        listener.onData(chunk);
                    }
                } finally {
                    stream.close();
                }
                if (job.active()) listener.onClosed(null);
            } catch (Throwable failure) {
                if (job.active()) listener.onClosed(failure);
            } finally {
                synchronized (stateLock) { openStreams.remove(job); }
            }
        }, "yuri-nsh-open-stream");
        thread.setDaemon(true);
        job.thread = thread;
        synchronized (stateLock) {
            checkHost(admission.connection, admission.generation, admission.expectedHost);
            openStreams.add(job);
            thread.start();
        }
        return job;
    }

    // ----------------------------------------------------------------- host calls

    private Object request(Object input, boolean remote) throws Exception {
        String path = string(input, "path");
        Map<String, Object> args = RuntimeBridgeJson.object(input);
        if (args == null) throw new RuntimeBridgeFailure("invalid_request", "缺少参数：path");
        Object methodValue = args.get("method");
        if (methodValue != null && !(methodValue instanceof String)) throw new RuntimeBridgeFailure("invalid_http_method", "不支持的请求方式");
        String method = methodValue == null ? "GET" : (String) methodValue;
        if (!"GET".equals(method) && !"POST".equals(method) && !"PUT".equals(method)
                && !"PATCH".equals(method) && !"DELETE".equals(method)) {
            throw new RuntimeBridgeFailure("invalid_http_method", "不支持的请求方式");
        }
        RuntimeHostScope expected = args.get("expectedHost") == null ? null : RuntimeHostScope.parse(args.get("expectedHost"));
        HostAdmission admission = admit(expected, remote || !"GET".equals(method));
        if (remote) {
            if (!Set.of("path", "method", "body", "expectedHost", "remoteTarget").containsAll(args.keySet())) {
                throw new RuntimeBridgeFailure("invalid_remote_request");
            }
            RemoteTarget target = new RemoteTarget(args.get("remoteTarget"));
            Request wire = remoteWire(target, path, method, admission.connection, args.get("body"));
            HostLease.JsonResponse deniedCatalog = confirmRemoteTarget(target, admission);
            if (deniedCatalog != null) return jsonReply(deniedCatalog);
            HostLease.JsonResponse response = executeScopedJSON(wire, admission);
            if (response.status == 401 || response.status == 403 || response.status == 409) {
                invalidateRemoteCatalogCache();
            }
            return jsonReply(response);
        }
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(path);
        String decoded = parts == null ? null : RuntimeHostUri.percentDecode(parts.path);
        String endpoint = decoded == null ? "" : decoded.toLowerCase(Locale.ROOT);
        if (endpoint.startsWith("/api/hosts/") && !("GET".equals(method) && "/api/hosts/projects".equals(endpoint))
                && !("POST".equals(method) && endpoint.matches("/api/hosts/[^/]+/connect"))
                && !("DELETE".equals(method) && args.get("body") == null
                        && path.matches("/api/hosts/(?:[A-Za-z0-9_.:-]|%3[Aa])+/projects/[A-Za-z0-9._~-]+"))) {
            throw new RuntimeBridgeFailure("remote_target_required");
        }
        if (isPasskeyManagement(path, method)) {
            Object body = args.get("body");
            if (body != null && !(body instanceof Map)) throw new PasskeyFailure(PasskeyFailure.INVALID);
            PasskeyTransport transport = passkeyTransport(admission);
            PasskeyTransport.Response response = transport.request(path, method, RuntimeBridgeJson.object(body));
            if (response == null) throw new PasskeyFailure(PasskeyFailure.RESPONSE);
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("status", response.status);
            value.put("body", response.body);
            return value;
        }
        Request request = makeRequest(path, admission.connection, method, args.get("body"), false);
        boolean speechRateOnlyWrite = "PUT".equals(method) && "/api/voice/settings".equals(path)
                && isSpeechRateOnlyBody(args.get("body"));
        boolean writesVoiceSettings = "PUT".equals(method) && Set.of("/api/voice/settings", "/api/voice/volcengine").contains(path)
                && !speechRateOnlyWrite;
        if (writesVoiceSettings || speechRateOnlyWrite) invalidateVoiceSettingsRead();
        try {
            HostLease.JsonResponse response = executeScopedJSON(request, admission);
            if ("GET".equals(method) && "/api/hosts".equals(path) && response.status == 200) {
                storeRemoteCatalogCache(admission.generation, admission.connection.id, response.body);
            } else if (!"GET".equals(method) && endpoint.startsWith("/api/hosts/")) {
                invalidateRemoteCatalogCache();
            }
            return jsonReply(response);
        } finally {
            if (writesVoiceSettings || speechRateOnlyWrite) invalidateVoiceSettingsRead();
        }
    }

    private void invalidateRemoteCatalogCache() {
        synchronized (stateLock) {
            remoteCatalogBody = null;
            remoteCatalogHostId = null;
            remoteCatalogFlight = null;
        }
    }

    private void storeRemoteCatalogCache(int scope, String hostId, Object body) {
        synchronized (stateLock) {
            if (generation != scope) return;
            remoteCatalogGeneration = scope;
            remoteCatalogHostId = hostId;
            remoteCatalogUpdatedAtNs = System.nanoTime();
            remoteCatalogBody = body;
        }
    }

    private HostLease.JsonResponse fetchRemoteCatalog(HostAdmission admission, boolean forceRefresh) throws Exception {
        long now = System.nanoTime();
        CompletableFuture<HostLease.JsonResponse> flight;
        boolean startsRead = false;
        synchronized (stateLock) {
            if (generation != admission.generation) throw RuntimeHostScopeFailure.stale();
            if (!forceRefresh && remoteCatalogBody != null
                    && remoteCatalogGeneration == admission.generation
                    && admission.connection.id.equals(remoteCatalogHostId)
                    && (now - remoteCatalogUpdatedAtNs) < REMOTE_CATALOG_CACHE_TTL_NS) {
                return new HostLease.JsonResponse(200, remoteCatalogBody);
            }
            if (!forceRefresh && remoteCatalogFlight != null
                    && remoteCatalogGeneration == admission.generation
                    && admission.connection.id.equals(remoteCatalogHostId)) {
                flight = remoteCatalogFlight;
            } else {
                startsRead = true;
                remoteCatalogGeneration = admission.generation;
                remoteCatalogHostId = admission.connection.id;
                remoteCatalogFlight = new CompletableFuture<>();
                flight = remoteCatalogFlight;
            }
        }
        if (startsRead) {
            try {
                Request discovery = makeRequest("/api/hosts", admission.connection, "GET", null, false);
                HostLease.JsonResponse result = executeScopedJSON(discovery, admission);
                if (result.status == 200) {
                    storeRemoteCatalogCache(admission.generation, admission.connection.id, result.body);
                } else {
                    invalidateRemoteCatalogCache();
                }
                flight.complete(result);
            } catch (Throwable failure) {
                flight.completeExceptionally(failure);
            } finally {
                synchronized (stateLock) {
                    if (remoteCatalogFlight == flight) remoteCatalogFlight = null;
                }
            }
        }
        try {
            HostLease.JsonResponse result = flight.get();
            checkHost(admission.connection, admission.generation, admission.expectedHost);
            return result;
        } catch (java.util.concurrent.ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof Exception e) throw e;
            if (cause instanceof Error e) throw e;
            throw new RuntimeException(cause);
        }
    }

    private HostLease.JsonResponse confirmRemoteTarget(RemoteTarget target, HostAdmission admission) throws Exception {
        Object cachedBody = null;
        long now = System.nanoTime();
        synchronized (stateLock) {
            if (remoteCatalogBody != null
                    && remoteCatalogGeneration == admission.generation
                    && admission.connection.id.equals(remoteCatalogHostId)
                    && (now - remoteCatalogUpdatedAtNs) < REMOTE_CATALOG_CACHE_TTL_NS) {
                cachedBody = remoteCatalogBody;
            }
        }
        if (cachedBody != null) {
            try {
                target.confirm(cachedBody);
                return null;
            } catch (RuntimeBridgeFailure mismatch) {
                HostLease.JsonResponse fresh = fetchRemoteCatalog(admission, true);
                if (fresh.status != 200) return fresh;
                target.confirm(fresh.body);
                return null;
            }
        }
        HostLease.JsonResponse catalog = fetchRemoteCatalog(admission, false);
        if (catalog.status != 200) return catalog;
        target.confirm(catalog.body);
        return null;
    }

    private static boolean isSpeechRateOnlyBody(Object body) {
        if (!(body instanceof Map<?, ?> map)) return false;
        return map.size() == 1 && map.containsKey("speechRate");
    }

    private HostLease.JsonResponse executeScopedJSON(Request request, HostAdmission admission) throws Exception {
        checkHost(admission.connection, admission.generation, admission.expectedHost);
        try {
            if ("/api/voice/settings".equals(route(request)) && "GET".equals(request.method) && request.body == null) {
                return readVoiceSettings(request, admission.connection, admission.generation);
            }
            return executeJSON(request, admission.connection, null);
        } finally {
            checkHost(admission.connection, admission.generation, admission.expectedHost);
        }
    }

    private void invalidateVoiceSettingsRead() {
        synchronized (stateLock) { voiceSettingsFlight = null; }
    }

    private HostLease.JsonResponse readVoiceSettings(Request request, ConnectionEditorConnection connection, int scope) throws Exception {
        CompletableFuture<HostLease.JsonResponse> flight;
        boolean startsRead;
        synchronized (stateLock) {
            if (generation != scope) throw RuntimeHostScopeFailure.stale();
            startsRead = voiceSettingsFlight == null || voiceSettingsGeneration != scope;
            if (startsRead) {
                voiceSettingsGeneration = scope;
                voiceSettingsFlight = new CompletableFuture<>();
            }
            flight = voiceSettingsFlight;
        }
        if (startsRead) {
            try {
                HostLease.JsonResponse response = executeJSON(request, connection, null);
                flight.complete(response);
                return response;
            } catch (Throwable failure) {
                flight.completeExceptionally(failure);
                throw failure;
            } finally {
                synchronized (stateLock) { if (voiceSettingsFlight == flight) voiceSettingsFlight = null; }
            }
        }
        try {
            return flight.get();
        } catch (java.util.concurrent.ExecutionException failure) {
            if (failure.getCause() instanceof Exception) throw (Exception) failure.getCause();
            throw failure;
        }
    }

    private static Map<String, Object> jsonReply(HostLease.JsonResponse response) {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("status", response.status);
        value.put("body", response.body);
        return value;
    }

    private Request remoteWire(RemoteTarget target, String path, String method, ConnectionEditorConnection connection, Object body)
            throws Exception {
        if (connection.token == null || connection.token.isEmpty()) throw new RuntimeBridgeFailure("remote_authorization_required");
        Request wire = makeRequest(target.route(path, method), connection, method, body, false);
        wire.headers.put("x-yuri-target-instance", target.instanceId);
        if (target.scopeGeneration != null) wire.headers.put("x-yuri-target-scope-generation", target.scopeGeneration);
        return wire;
    }

    private static final class RemoteTarget {
        final String hubId;
        final String hostId;
        final String instanceId;
        final String scopeGeneration;

        RemoteTarget(Object input) throws RuntimeBridgeFailure {
            Map<String, Object> fields = RuntimeBridgeJson.object(input);
            if (fields == null || !Set.of("hubId", "hostId", "instanceId", "scopeGeneration").containsAll(fields.keySet())
                    || !(fields.get("hubId") instanceof String) || !(fields.get("hostId") instanceof String)
                    || !(fields.get("instanceId") instanceof String)
                    || (fields.containsKey("scopeGeneration") && !(fields.get("scopeGeneration") instanceof String))) {
                throw new RuntimeBridgeFailure("invalid_remote_target");
            }
            hubId = (String) fields.get("hubId");
            hostId = (String) fields.get("hostId");
            instanceId = (String) fields.get("instanceId");
            scopeGeneration = (String) fields.get("scopeGeneration");
            if (!RuntimeHostText.identifier(hubId) || !hostId.matches("[A-Za-z0-9_.:-]{1,512}")
                    || ".".equals(hostId) || "..".equals(hostId) || !instanceId.matches("[ -~]{1,512}")
                    || !instanceId.equals(instanceId.trim()) || (scopeGeneration != null && !scopeGeneration.matches("[!-~]{1,512}"))) {
                throw new RuntimeBridgeFailure("invalid_remote_target");
            }
        }

        void confirm(Object input) throws RuntimeBridgeFailure {
            Map<String, Object> fields = RuntimeBridgeJson.object(input);
            if (fields == null || !Boolean.TRUE.equals(fields.get("supported")) || !hubId.equals(fields.get("hubId"))) {
                throw new RuntimeBridgeFailure("remote_hub_mismatch");
            }
            if (fields.get("hosts") instanceof List) {
                for (Object entry : (List<?>) fields.get("hosts")) {
                    Map<String, Object> host = RuntimeBridgeJson.object(entry);
                    if (host == null || !hostId.equals(host.get("id")) || !instanceId.equals(host.get("instanceId"))) continue;
                    if (Boolean.FALSE.equals(host.get("available")) || !java.util.Objects.equals(scopeGeneration, host.get("scopeGeneration"))) {
                        throw new RuntimeBridgeFailure("stale_host");
                    }
                    return;
                }
            }
            throw new RuntimeBridgeFailure("remote_instance_mismatch");
        }

        String route(String value, String method) throws RuntimeBridgeFailure {
            RuntimeHostUri.Parts parts = RuntimeHostUri.parse(value);
            String path = parts == null ? null : RuntimeHostUri.percentDecode(parts.path);
            if (path == null || parts.fragment != null || !value.startsWith("/") || value.startsWith("//")
                    || value.indexOf('\\') >= 0 || value.indexOf('\r') >= 0 || value.indexOf('\n') >= 0) {
                throw new RuntimeBridgeFailure("invalid_remote_path");
            }
            String endpoint = path.toLowerCase(Locale.ROOT);
            boolean proxy = value.startsWith("/api/") && !endpoint.matches("/api/(?:hosts|client-auth|auth)(?:/.*)?");
            boolean control = ("GET".equals(method) && "/summaries".equals(path))
                || (Set.of("GET", "PUT").contains(method) && "/model-favorites".equals(path))
                || ("POST".equals(method) && Set.of("/projects", "/subscriptions").contains(path))
                || (Set.of("PATCH", "DELETE").contains(method) && path.matches("/projects/[^/]+"))
                || ("DELETE".equals(method) && path.matches("/subscriptions/[^/]+"));
            if (!proxy && !(control && parts.query == null)) throw new RuntimeBridgeFailure("invalid_remote_path");
            return "/api/hosts/" + hostId + value;
        }
    }

    private static boolean isChatStream(Object input) {
        return input instanceof Map && "chat".equals(((Map<?, ?>) input).get("key"));
    }

    private void enqueueChatStream(Object input, NshHostReply reply) {
        try {
            Map<String, Object> body = RuntimeBridgeJson.object(input);
            if (body == null || !body.keySet().equals(Set.of("path", "key", "expectedHost", "mode", "ownerID"))) {
                throw RuntimeHostScopeFailure.invalid();
            }
            SessionMessageStream.Mode mode = mode(body.get("mode"));
            Object owner = body.get("ownerID");
            if (mode == null || !(owner instanceof String) || !validStreamOwner((String) owner)) {
                throw RuntimeHostScopeFailure.invalid();
            }
            HostAdmission admission = admit(RuntimeHostScope.parse(body.get("expectedHost")), true);
            Request request = sessionStreamRequest(string(input, "path"), admission.connection);
            ChatStreamRegistry.Start start;
            synchronized (stateLock) {
                checkHost(admission.connection, admission.generation, admission.expectedHost);
                start = chatStreams.reserve(admission.expectedHost.toLeaseScope(), (String) owner);
            }
            async(reply, () -> {
                try {
                    sessionStream(request, mode, start, admission);
                    return Boolean.TRUE;
                } finally {
                    synchronized (stateLock) { chatStreams.abandon(start); }
                }
            });
        } catch (Exception failure) {
            reply.reject(message(failure));
        }
    }

    private Object startStream(Object input) throws Exception {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        if (body == null || !body.keySet().equals(Set.of("path", "key", "expectedHost"))) {
            throw RuntimeHostScopeFailure.invalid();
        }
        String path = string(input, "path");
        String key = string(input, "key");
        RuntimeHostScope expected = RuntimeHostScope.parse(body.get("expectedHost"));
        HostAdmission admission = admit(expected, true);
        stream(path, key, admission);
        return Boolean.TRUE;
    }

    private Object stopStream(Object input) throws Exception {
        Map<String, Object> body = RuntimeBridgeJson.object(input);
        if (body == null) throw RuntimeHostScopeFailure.invalid();
        Object keyValue = body.get("key");
        if (!(keyValue instanceof String) || (!"global".equals(keyValue) && !"chat".equals(keyValue)
                && !isRemoteStreamKey((String) keyValue))) throw RuntimeHostScopeFailure.invalid();
        String key = (String) keyValue;
        Set<String> expectedKeys = new LinkedHashSet<>();
        expectedKeys.add("key");
        expectedKeys.add("expectedHost");
        if ("chat".equals(key)) expectedKeys.add("ownerID");
        if (!body.keySet().equals(expectedKeys)) throw RuntimeHostScopeFailure.invalid();
        RuntimeHostScope expected = RuntimeHostScope.parse(body.get("expectedHost"));
        String ownerID = "chat".equals(key) ? RuntimeBridgeJson.string(body.get("ownerID")) : null;
        if ("chat".equals(key) && (ownerID == null || !validStreamOwner(ownerID))) throw RuntimeHostScopeFailure.invalid();
        // Cleanup never adopts current authority: an old scope releases only its stream.
        StreamJob job = null;
        HostLease.Scope scope = expected.toLeaseScope();
        synchronized (stateLock) {
            if (ownerID != null) {
                job = chatStreams.stop(scope, ownerID);
            } else if (scope.equals(streamScopes.get(key))) {
                streamScopes.remove(key);
                streamTokens.remove(key);
                job = streams.remove(key);
            }
        }
        if (job != null) job.cancel();
        return Boolean.TRUE;
    }

    private void stream(String path, String key, HostAdmission admission) throws Exception {
        ConnectionEditorConnection connection = admission.connection;
        boolean remote = isRemoteStreamKey(key);
        if (!("global".equals(key) && "/api/yuri/events".equals(path))
                && !(remote && "/api/global/event".equals(path) && connection.token != null && !connection.token.isEmpty())) {
            throw new RuntimeBridgeFailure("unsupported_stream", "不支持的事件流");
        }
        int scope = admission.generation;
        RuntimeHostScope expected = admission.expectedHost;
        checkHost(connection, scope, expected);
        Request request = makeRequest(path, connection, "GET", null, false);
        request.headers.put("Accept", "text/event-stream");
        request.timeoutMs = 3600000;
        // Parsing, admission, route and request validation all precede replacement.
        StreamJob previous;
        synchronized (stateLock) {
            checkHost(connection, scope, expected);
            previous = streams.remove(key);
            StreamJob job = new StreamJob();
            streams.put(key, job);
            streamTokens.put(key, UUID.randomUUID().toString());
            String token = streamTokens.get(key);
            streamScopes.put(key, expected.toLeaseScope());
            job.thread = new Thread(() -> runGlobalStream(job, token, key, connection, scope, expected, request));
            job.thread.setDaemon(true);
            job.thread.start();
        }
        if (previous != null) previous.cancel();
    }

    private void runGlobalStream(StreamJob job, String token, String key, ConnectionEditorConnection connection,
                                 int scope, RuntimeHostScope expected, Request request) {
        long delay = 1;
        while (job.active() && current(token, key, expected)) {
            SessionMessageStream.SSEEvents parser = new SessionMessageStream.SSEEvents((data, id) -> {
                if (!job.active() || !current(token, key, expected)) return;
                Map<String, Object> envelope = new LinkedHashMap<>();
                envelope.put("data", data);
                envelope.put("key", key);
                envelope.put("expectedHost", expected.publicValue());
                sendEvent("runtime.event", envelope);
            });
            try {
                checkHost(connection, scope, expected);
                if (connection.relay != null) {
                    tunnelFor(connection.relay).stream(route(request), "GET", request.headers, null, 3600,
                        (status, headers) -> {
                            if (status != 200) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                            String mime = header(headers, "content-type");
                            if (mime == null || !mime.toLowerCase(Locale.ROOT).contains("text/event-stream")) {
                                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.DISCONNECTED);
                            }
                            if (!current(token, key, expected)) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                            Map<String, Object> envelope = new LinkedHashMap<>();
                            envelope.put("type", "reconnected");
                            envelope.put("key", key);
                            envelope.put("expectedHost", expected.publicValue());
                            sendEvent("runtime.event", envelope);
                        }, chunk -> {
                            if (!job.active() || !current(token, key, expected)) {
                                throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                            }
                            parser.consume(chunk);
                        }, job::attach);
                } else {
                    RuntimeBridgeHttp.Stream stream = RuntimeBridgeHttp.open(request.url, "GET", request.headers,
                        null, CONNECT_TIMEOUT, 3600000, socket -> job.attach(() -> closeSocket(socket)));
                    try {
                        if (!job.active() || !current(token, key, expected)) return;
                        String mime = stream.header("content-type");
                        if (stream.status != 200 || mime == null || !mime.contains("text/event-stream")) {
                            throw new RuntimeBridgeFailure("stream_failed", "事件连接失败");
                        }
                        delay = 1;
                        Map<String, Object> envelope = new LinkedHashMap<>();
                        envelope.put("type", "reconnected");
                        envelope.put("key", key);
                        envelope.put("expectedHost", expected.publicValue());
                        sendEvent("runtime.event", envelope);
                        try (InputStream input = stream.body) {
                            byte[] buffer = new byte[8192];
                            while (job.active()) {
                                int count = input.read(buffer);
                                if (count < 0) break;
                                if (!current(token, key, expected)) return;
                                for (int i = 0; i < count; i++) parser.consume(buffer[i]);
                            }
                        }
                    } finally {
                        stream.close();
                    }
                }
                if (job.active() && current(token, key, expected)) sendDisconnected(key, expected);
            } catch (Throwable failure) {
                if (!job.active() || !current(token, key, expected)) return;
                sendDisconnected(key, expected);
            }
            if (!sleep(delay * 1000)) return;
            delay = Math.min(delay * 2, 30);
        }
    }

    private void sendEvent(String name, Map<String, Object> payload) {
        NshView target = view;
        if (target != null) target.send(name, payload);
    }

    private void sendDisconnected(String key, RuntimeHostScope expected) {
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("key", key);
        envelope.put("expectedHost", expected.publicValue());
        sendEvent("runtime.disconnected", envelope);
    }

    private boolean sleep(long millis) {
        try {
            Thread.sleep(millis);
            return true;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private static final class StreamJob implements Stream {
        volatile Thread thread;
        private volatile boolean cancelled;
        private Runnable abort;

        void attach(Runnable value) {
            synchronized (this) {
                if (!cancelled) { abort = value; return; }
            }
            value.run();
        }

        boolean active() { return !cancelled; }

        void cancel() {
            Runnable hook;
            synchronized (this) {
                if (cancelled) return;
                cancelled = true;
                hook = abort;
                abort = null;
            }
            Thread worker = thread;
            if (worker != null && worker != Thread.currentThread()) worker.interrupt();
            if (hook != null) {
                try { hook.run(); } catch (RuntimeException ignored) { /* closed */ }
            }
        }

        @Override public void close() { cancel(); }
    }

    // ----------------------------------------------------------------- chat stream

    private Request sessionStreamRequest(String path, ConnectionEditorConnection connection) throws Exception {
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(path);
        if (parts == null || parts.scheme != null || parts.authority || parts.host != null || parts.fragment != null
                || !"/api/event".equals(parts.path) || parts.query == null
                || RuntimeHostText.hasControl(parts.query)) {
            throw RuntimeHostScopeFailure.invalid();
        }
        List<String[]> items = queryItems(parts.query);
        // `directory`, optionally followed by `includeReasoning=false` (Host-side reasoning projection).
        if ((items.size() != 1 && items.size() != 2) || !"directory".equals(items.get(0)[0])) throw RuntimeHostScopeFailure.invalid();
        if (items.size() == 2 && (!"includeReasoning".equals(items.get(1)[0]) || !"false".equals(items.get(1)[1]))) {
            throw RuntimeHostScopeFailure.invalid();
        }
        String directory = items.get(0)[1];
        if (directory == null || directory.isEmpty()) throw RuntimeHostScopeFailure.invalid();
        Request request = makeRequest(path, connection, "GET", null, false);
        request.headers.put("Accept", "text/event-stream");
        request.timeoutMs = 3600000;
        if (connection.relay != null && connection.token.isEmpty()) throw RuntimeHostScopeFailure.unavailable();
        return request;
    }

    private void sessionStream(Request request, SessionMessageStream.Mode mode, ChatStreamRegistry.Start start,
                               HostAdmission admission) throws Exception {
        ConnectionEditorConnection connection = admission.connection;
        RuntimeHostScope expected = admission.expectedHost;
        final boolean omitReasoning = queryItems(request.query).size() == 2;
        StreamJob previous;
        synchronized (stateLock) {
            if (!chatStreams.isPending(start)) return;
            checkHost(connection, admission.generation, expected);
            StreamJob job = new StreamJob();
            SessionMessageStream.Transport transport = new SessionMessageStream.Transport() {
                @Override public boolean relay() { return connection.relay != null; }

                @Override public boolean current() { return job.active() && sessionCurrent(start, expected); }

                @Override public SessionMessageStream.Socket open(String cursor) throws Exception {
                    return open(cursor, ignored -> {});
                }

                @Override public SessionMessageStream.Socket open(String cursor, java.util.function.Consumer<Runnable> register)
                        throws Exception {
                    if (!current()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                    if (connection.relay != null) {
                        if (cursor != null && !SessionMessageStream.validCursor(cursor)) {
                            throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_REQUEST);
                        }
                        RelayTunnel tunnel = relayTunnel();
                        SessionMessageStream.UrlToken receipt = mintUrlToken(connection, tunnel, 10000);
                        String scoped = receipt.value(System.nanoTime() / 1_000_000L);
                        RelayTunnel.WebSocket socket = tunnel.openSessionWebSocket(cursor, scoped, receipt.validUntil, 8, omitReasoning);
                        return new SessionMessageStream.Socket() {
                            @Override public String receive() throws Exception {
                                RelayTunnel.Inbox.Message message = socket.receive();
                                if (message.isClosed()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_CLOSED);
                                if (message.text == null) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                                return message.text;
                            }

                            @Override public void close() { socket.close(); }
                        };
                    }
                    String wsUrl = connection.url.startsWith("https")
                        ? "wss" + connection.url.substring(5)
                        : "ws" + connection.url.substring(4);
                    String target = wsUrl + "/api/global/event/ws";
                    String wsQuery = cursor != null && !cursor.isEmpty() ? "lastEventId=" + RuntimeHostUri.encodeForWire(cursor) : "";
                    if (omitReasoning) wsQuery += (wsQuery.isEmpty() ? "" : "&") + "includeReasoning=false";
                    if (!wsQuery.isEmpty()) target += "?" + wsQuery;
                    Map<String, String> headers = new LinkedHashMap<>();
                    headers.put("Origin", connection.url.replaceAll("/+$", ""));
                    if (!connection.token.isEmpty()) headers.put("Authorization", "Bearer " + connection.token);
                    return SessionMessageStreamDirect.open(target, headers, CONNECT_TIMEOUT, register);
                }

                private RelayTunnel relayTunnel() throws Exception {
                    synchronized (stateLock) {
                        if (!current()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                        return tunnelFor(connection.relay);
                    }
                }

                @Override public void sse(String cursor, SessionMessageStream.Ready ready, SessionMessageStream.Event event,
                                          java.util.function.Consumer<Runnable> register) throws Exception {
                    if (!current()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                    Map<String, String> headers = new LinkedHashMap<>(request.headers);
                    if (cursor != null && !cursor.isEmpty()) headers.put("Last-Event-ID", cursor);
                    SessionMessageStream.SSEEvents parser = new SessionMessageStream.SSEEvents(event,
                        () -> { if (current()) ready.ready(); });
                    if (connection.relay != null) {
                        relayTunnel().stream(route(request), "GET", headers, null, 3600,
                            (status, received) -> {
                                String mime = header(received, "content-type");
                                if (status != 200 || mime == null || !mime.toLowerCase(Locale.ROOT).contains("text/event-stream")) {
                                    throw new SessionMessageStream.HttpFailure(status);
                                }
                                if (!current()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                                ready.ready();
                            }, chunk -> {
                                if (!current()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                                parser.consume(chunk);
                            }, register);
                        return;
                    }
                    RuntimeBridgeHttp.Stream stream = RuntimeBridgeHttp.open(request.url, "GET", headers, null,
                        CONNECT_TIMEOUT, 30000, socket -> register.accept(() -> closeSocket(socket)));
                    try {
                        if (!current()) return;
                        String mime = stream.header("content-type");
                        if (stream.status != 200 || mime == null || !mime.toLowerCase(Locale.ROOT).contains("text/event-stream")) {
                            throw new SessionMessageStream.HttpFailure(stream.status);
                        }
                        ready.ready();
                        try (InputStream input = stream.body) {
                            byte[] buffer = new byte[8192];
                            while (current()) {
                                int count = input.read(buffer);
                                if (count < 0) break;
                                for (int i = 0; i < count; i++) parser.consume(buffer[i]);
                            }
                        }
                    } finally {
                        stream.close();
                    }
                }
            };
            SessionMessageStream controller = new SessionMessageStream(transport, (kind, data) -> {
                if (!job.active() || !sessionCurrent(start, expected)) return;
                Map<String, Object> envelope = new LinkedHashMap<>();
                envelope.put("key", "chat");
                envelope.put("ownerID", start.owner());
                envelope.put("expectedHost", expected.publicValue());
                if (kind == SessionMessageStream.OutputKind.EVENT) {
                    envelope.put("data", data);
                    sendEvent("runtime.event", envelope);
                } else if (kind == SessionMessageStream.OutputKind.READY) {
                    envelope.put("type", "reconnected");
                    sendEvent("runtime.event", envelope);
                } else {
                    sendEvent("runtime.disconnected", envelope);
                }
            });
            // An external stop must also flip the controller's own cancellation flag, so
            // the in-flight attempt closes instead of waiting out its readiness deadline.
            job.attach(controller::cancel);
            job.thread = new Thread(() -> {
                try {
                    controller.run(mode);
                } finally {
                    synchronized (stateLock) { chatStreams.finished(start); }
                }
            }, "yuri-nsh-chat-stream");
            job.thread.setDaemon(true);
            previous = chatStreams.install(start, job);
            job.thread.start();
        }
        if (previous != null) previous.cancel();
    }

    private boolean sessionCurrent(ChatStreamRegistry.Start start, RuntimeHostScope expected) {
        synchronized (stateLock) {
            return chatStreams.isCurrent(start) && authority.matches(expected, selectedID());
        }
    }

    private boolean current(String token, String key, RuntimeHostScope expected) {
        synchronized (stateLock) {
            if (!token.equals(streamTokens.get(key))) return false;
            HostLease.Scope recorded = streamScopes.get(key);
            if (recorded == null || !recorded.equals(expected.toLeaseScope())) return false;
        }
        ConnectionEditorConnection selected = store.selected();
        return authority.isForeground() && selected != null && selected.id.equals(expected.hostID);
    }

    // ----------------------------------------------------------------- connect

    private Object connect(Object input) throws Exception {
        requireForeground();
        Map<String, Object> args = RuntimeBridgeJson.object(input);
        if (args == null) args = new LinkedHashMap<>();
        Object editingIDValue = args.get("id");
        Object editingVersionValue = args.get("version");
        String editingID = editingIDValue instanceof String ? (String) editingIDValue : null;
        String editingVersion = editingVersionValue instanceof String ? (String) editingVersionValue : null;
        if (editingID != null) {
            if (editingVersion == null || editingID.isEmpty() || editingVersion.isEmpty()) {
                throw new ConnectionEditorFailure(ConnectionEditorFailure.INVALID);
            }
            store.validateReplacement(editingID, editingVersion, args);
        } else if (args.containsKey("id") || args.containsKey("version")) {
            throw new ConnectionEditorFailure(ConnectionEditorFailure.INVALID);
        }
        final int attempt;
        final int scope;
        synchronized (stateLock) {
            connectionAttempt += 1;
            attempt = connectionAttempt;
            scope = generation;
        }
        String pairing = args.get("pairingLink") instanceof String ? (String) args.get("pairingLink") : "";
        String token = args.get("token") instanceof String ? (String) args.get("token") : "";
        String label = args.get("label") instanceof String ? (String) args.get("label") : "";
        String url;
        ConnectionEditorRelay relay = null;
        RelayTunnel pairingTunnel = null;
        boolean invalidated = false;
        try {
            if (!pairing.isEmpty()) {
                if (pairing.length() > 16384) throw new RuntimeBridgeFailure("invalid_pairing", "无效的配对链接");
                PairingPayload payload = PairingPayload.parse(pairing);
                PairingProbeWinner winner = selectPairingCandidate(payload, attempt, scope);
                ConnectionEditorConnection chosen = winner.connection;
                pairingTunnel = winner.tunnel;
                url = chosen.url;
                relay = chosen.relay;
                // Probe candidates before redeeming. A lost redemption response is ambiguous
                // and is never retried automatically.
                Map<String, Object> redeem = new LinkedHashMap<>();
                redeem.put("pairingId", payload.pairingId);
                redeem.put("secret", payload.secret);
                redeem.put("clientKind", "mobile");
                redeem.put("clientLabel", clientLabel());
                redeem.put("devicePlatform", "android");
                redeem.put("appVersion", appVersion);
                HostLease.JsonResponse response = exchange(
                    makeRequest("/api/client-auth/pairing/redeem", chosen, "POST", redeem, true), chosen,
                    pairingTunnel, attempt, scope);
                if (response.status == 410) {
                    throw new RuntimeBridgeFailure("pairing_expired", "配对链接已过期，请在 Host 重新生成");
                }
                Map<String, Object> body = RuntimeBridgeJson.object(response.body);
                Object credential = body == null ? null : body.get("clientToken");
                if (response.status != 200 || !(credential instanceof String) || ((String) credential).isEmpty()) {
                    throw new RuntimeBridgeFailure("pairing_failed", "配对失败 (" + response.status + ")，请确认链接未失效");
                }
                token = (String) credential;
                Map<String, Object> server = body == null ? null : RuntimeBridgeJson.object(body.get("server"));
                Object serverLabel = server == null ? null : server.get("label");
                String trimmedServerLabel = serverLabel instanceof String ? ((String) serverLabel).trim() : "";
                if (!payload.label.isEmpty()) label = payload.label;
                else if (!trimmedServerLabel.isEmpty()) label = trimmedServerLabel;
            } else {
                url = ConnectionEditorRecords.origin(string(input, "url"));
                Object password = args.get("password");
                if (password instanceof String && !((String) password).isEmpty()) {
                    ConnectionEditorConnection temporary = new ConnectionEditorConnection("", "", url, "", 0, null, null, null, null);
                    Map<String, Object> session = new LinkedHashMap<>();
                    session.put("password", password);
                    session.put("issueClientToken", Boolean.TRUE);
                    session.put("trustDevice", Boolean.TRUE);
                    session.put("clientKind", "mobile");
                    session.put("clientLabel", clientLabel());
                    session.put("devicePlatform", "android");
                    session.put("appVersion", appVersion);
                    HostLease.JsonResponse response = exchange(
                        makeRequest("/auth/session", temporary, "POST", session, true), temporary, null, attempt, scope);
                    Map<String, Object> body = RuntimeBridgeJson.object(response.body);
                    Object credential = body == null ? null : body.get("clientToken");
                    if (response.status != 200 || !(credential instanceof String) || ((String) credential).isEmpty()) {
                        throw new RuntimeBridgeFailure("unlock_failed", "设备解锁失败 (" + response.status + ")");
                    }
                    token = (String) credential;
                }
                ConnectionEditorConnection candidate = new ConnectionEditorConnection("", label, url, token, 0, relay, null, null, null);
                HostLease.JsonResponse settings = exchange(
                    makeRequest("/api/config/settings", candidate, "GET", null, false), candidate, pairingTunnel, attempt, scope);
                checkAttempt(attempt, scope);
                if (settings.status != 200) {
                    throw new RuntimeBridgeFailure("host_unavailable", "无法访问设备 (" + settings.status + ")，请检查连接授权");
                }
            }
            checkAttempt(attempt, scope);
            // Persist only after validation succeeds; a failed write keeps the previous selection.
            if (editingID != null && editingVersion != null) {
                String finalLabel = args.get("label") instanceof String ? (String) args.get("label") : label;
                store.replace(editingID, editingVersion, url, token, finalLabel, relay);
            } else {
                store.save(url, token, label, relay);
            }
            ConnectionEditorConnection selected = store.selected();
            invalidated = editingID == null || (selected != null && selected.id.equals(editingID));
            if (invalidated) {
                stop();
                // Adopt the already-established E2EE Relay tunnel so the first post-pairing
                // refresh reuses it instead of tearing down and re-handshaking.
                if (pairingTunnel != null && relay != null) {
                    boolean adopted = false;
                    synchronized (stateLock) {
                        if (!destroyed) {
                            ConnectionEditorConnection current = store.selected();
                            if (current != null && relay.equals(current.relay) && !tunnels.containsKey(relay.scope())) {
                                tunnels.put(relay.scope(), pairingTunnel);
                                pairingTunnels.remove(pairingTunnel);
                                adopted = true;
                            }
                        }
                    }
                    if (adopted) pairingTunnel = null;
                }
            }
        } finally {
            closePairingTunnel(pairingTunnel);
        }
        retryAuthorizationRetirementsBlocking();
        Map<String, Object> value = snapshot();
        value.put("runtimeInvalidated", invalidated);
        return value;
    }

    private static final class PairingCandidate {
        final ConnectionEditorConnection connection;
        final ConnectionEditorRelay relay;

        PairingCandidate(ConnectionEditorConnection connection, ConnectionEditorRelay relay) {
            this.connection = connection;
            this.relay = relay;
        }
    }

    private static final class PairingProbeWinner {
        final ConnectionEditorConnection connection;
        final RelayTunnel tunnel;

        PairingProbeWinner(ConnectionEditorConnection connection, RelayTunnel tunnel) {
            this.connection = connection;
            this.tunnel = tunnel;
        }
    }

    private PairingProbeWinner selectPairingCandidate(PairingPayload payload, int attempt, int scope) throws Exception {
        List<PairingCandidate> directList = new ArrayList<>();
        List<PairingCandidate> relayList = new ArrayList<>();
        for (Map<String, Object> candidate : payload.candidates) {
            if ("relay".equals(candidate.get("type"))) {
                Object address = candidate.get("relayUrl");
                Object server = candidate.get("serverId");
                Object key = candidate.get("hostEncPubJwk");
                Map<String, Object> jwk = RuntimeBridgeJson.object(key);
                if (!(address instanceof String) || !(server instanceof String) || jwk == null) {
                    throw new RuntimeBridgeFailure("invalid_pairing", "无效的 Relay 配对信息");
                }
                Map<String, String> flattened = new LinkedHashMap<>();
                for (Map.Entry<String, Object> entry : jwk.entrySet()) {
                    if (!(entry.getValue() instanceof String)) throw new RuntimeBridgeFailure("invalid_pairing", "无效的 Relay 配对信息");
                    flattened.put(entry.getKey(), (String) entry.getValue());
                }
                String canonical = ConnectionEditorRelay.canonicalAddress((String) address);
                ConnectionEditorRelay configuration = new ConnectionEditorRelay(canonical, (String) server, flattened);
                // Routing placeholder only; the Relay never dials an HTTP origin.
                ConnectionEditorConnection temporary = new ConnectionEditorConnection("", "", "https://relay.invalid", "", 0,
                    configuration, null, null, null);
                relayList.add(new PairingCandidate(temporary, configuration));
            } else {
                Object type = candidate.get("type");
                Object address = candidate.get("url");
                if (!("lan".equals(type) || "tunnel".equals(type)) || !(address instanceof String)) continue;
                String endpoint = ConnectionEditorRecords.origin((String) address);
                ConnectionEditorConnection temporary = new ConnectionEditorConnection("", "", endpoint, "", 0,
                    null, null, null, null);
                directList.add(new PairingCandidate(temporary, null));
            }
        }
        if (directList.isEmpty() && relayList.isEmpty()) {
            throw new RuntimeBridgeFailure("pairing_unreachable", "所有配对地址均无法连接，请检查 Host 与网络后重试");
        }
        if (relayList.isEmpty()) {
            return probeDirectChain(directList, payload.expectedServer, attempt, scope, null, () -> false);
        }
        if (directList.isEmpty()) {
            return probeRelayChain(relayList, payload.expectedServer, attempt, scope, null, () -> false);
        }

        // Race direct and Relay with a short headstart so reachable LAN wins without dialing
        // Relay, while a silently blackholed LAN IP falls back to Relay in ~1.2s instead of 20s.
        final Object raceLock = new Object();
        final PairingProbeWinner[] winner = new PairingProbeWinner[1];
        final Exception[] directFailure = new Exception[1];
        final Exception[] relayFailure = new Exception[1];
        final boolean[] directDone = new boolean[1];
        final boolean[] relayDone = new boolean[1];
        final boolean[] cancelled = new boolean[1];
        final java.util.concurrent.atomic.AtomicReference<java.net.Socket> directSocket = new java.util.concurrent.atomic.AtomicReference<>();
        final java.util.concurrent.atomic.AtomicReference<RelayTunnel> relayTunnel = new java.util.concurrent.atomic.AtomicReference<>();
        BooleanSupplier isCancelled = () -> {
            synchronized (raceLock) { return cancelled[0] || winner[0] != null; }
        };

        Runnable directTask = () -> {
            try {
                PairingProbeWinner result = probeDirectChain(directList, payload.expectedServer, attempt, scope, directSocket, isCancelled);
                boolean won = false;
                synchronized (raceLock) {
                    if (!cancelled[0] && winner[0] == null) {
                        winner[0] = result;
                        won = true;
                    }
                    directDone[0] = true;
                    raceLock.notifyAll();
                }
                if (won) closePairingTunnel(relayTunnel.getAndSet(null));
            } catch (Exception failure) {
                synchronized (raceLock) {
                    directFailure[0] = failure;
                    directDone[0] = true;
                    raceLock.notifyAll();
                }
            }
        };

        Runnable relayTask = () -> {
            long startAt = System.currentTimeMillis() + PAIRING_RELAY_HEADSTART_MS;
            synchronized (raceLock) {
                while (!cancelled[0] && winner[0] == null && !directDone[0]) {
                    long remaining = startAt - System.currentTimeMillis();
                    if (remaining <= 0) break;
                    try { raceLock.wait(remaining); } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        relayDone[0] = true;
                        raceLock.notifyAll();
                        return;
                    }
                }
                if (cancelled[0] || winner[0] != null) {
                    relayDone[0] = true;
                    raceLock.notifyAll();
                    return;
                }
            }
            try {
                PairingProbeWinner result = probeRelayChain(relayList, payload.expectedServer, attempt, scope, relayTunnel, isCancelled);
                boolean won = false;
                synchronized (raceLock) {
                    if (!cancelled[0] && winner[0] == null) {
                        winner[0] = result;
                        won = true;
                    }
                    relayDone[0] = true;
                    raceLock.notifyAll();
                }
                if (won) {
                    relayTunnel.compareAndSet(result.tunnel, null);
                    closeSocket(directSocket.getAndSet(null));
                } else {
                    closePairingTunnel(result.tunnel);
                }
            } catch (Exception failure) {
                synchronized (raceLock) {
                    relayFailure[0] = failure;
                    relayDone[0] = true;
                    raceLock.notifyAll();
                }
            }
        };

        if (!submit(directTask) || !submit(relayTask)) {
            synchronized (raceLock) {
                cancelled[0] = true;
                raceLock.notifyAll();
            }
            closeSocket(directSocket.getAndSet(null));
            closePairingTunnel(relayTunnel.getAndSet(null));
            throw RuntimeHostScopeFailure.stale();
        }

        try {
            synchronized (raceLock) {
                while (winner[0] == null && !(directDone[0] && relayDone[0])) {
                    try {
                        checkAttempt(attempt, scope);
                    } catch (RuntimeHostScopeFailure stale) {
                        cancelled[0] = true;
                        raceLock.notifyAll();
                        throw stale;
                    }
                    try { raceLock.wait(200); } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        cancelled[0] = true;
                        raceLock.notifyAll();
                        throw RuntimeHostScopeFailure.stale();
                    }
                }
                cancelled[0] = true;
                raceLock.notifyAll();
            }
        } finally {
            closeSocket(directSocket.getAndSet(null));
            RelayTunnel winnerTunnel = winner[0] == null ? null : winner[0].tunnel;
            RelayTunnel activeRelay = relayTunnel.getAndSet(null);
            if (activeRelay != null && activeRelay != winnerTunnel) closePairingTunnel(activeRelay);
        }

        if (winner[0] != null) {
            try {
                checkAttempt(attempt, scope);
            } catch (Exception failure) {
                closePairingTunnel(winner[0].tunnel);
                throw failure;
            }
            return winner[0];
        }
        checkAttempt(attempt, scope);
        if (directFailure[0] instanceof RuntimeHostScopeFailure) throw directFailure[0];
        if (relayFailure[0] instanceof RuntimeHostScopeFailure) throw relayFailure[0];
        if (relayFailure[0] != null) throw relayFailure[0];
        if (directFailure[0] != null) throw directFailure[0];
        throw new RuntimeBridgeFailure("pairing_unreachable", "所有配对地址均无法连接，请检查 Host 与网络后重试");
    }

    private PairingProbeWinner probeDirectChain(List<PairingCandidate> candidates, String expectedServer, int attempt, int scope,
                                                java.util.concurrent.atomic.AtomicReference<java.net.Socket> activeSocket,
                                                BooleanSupplier cancelled) throws Exception {
        Exception lastFailure = null;
        for (PairingCandidate candidate : candidates) {
            if (cancelled.getAsBoolean()) throw RuntimeHostScopeFailure.stale();
            checkAttempt(attempt, scope);
            try {
                Request request = makeRequest("/health", candidate.connection, "GET", null, false);
                request.timeoutMs = PAIRING_DIRECT_PROBE_TIMEOUT_MS;
                RuntimeBridgeHttp.Response raw = readDirect(request, RESPONSE_LIMIT, socket -> {
                    if (activeSocket != null) activeSocket.set(socket);
                    if (cancelled.getAsBoolean()) closeSocket(socket);
                });
                boolean plain = responseKind(request.path, raw.status, raw.header("content-type"));
                HostLease.JsonResponse health = decoded(raw.data, raw.status, plain);
                checkAttempt(attempt, scope);
                if (health.status != 200) {
                    throw new RuntimeBridgeFailure("host_unavailable", "Host 健康检查失败 (" + health.status + ")");
                }
                if (expectedServer != null) {
                    Map<String, Object> object = RuntimeBridgeJson.object(health.body);
                    Object server = object == null ? null : object.get("serverId");
                    if (!expectedServer.equals(server)) {
                        throw new RuntimeBridgeFailure("host_mismatch", "Host 身份与配对链接不一致");
                    }
                }
                return new PairingProbeWinner(candidate.connection, null);
            } catch (Exception failure) {
                if (activeSocket != null) activeSocket.set(null);
                if (cancelled.getAsBoolean()) throw RuntimeHostScopeFailure.stale();
                checkAttempt(attempt, scope);
                if (failure instanceof RuntimeHostScopeFailure) throw failure;
                lastFailure = failure;
            }
        }
        if (lastFailure != null) throw lastFailure;
        throw new RuntimeBridgeFailure("pairing_unreachable", "所有配对地址均无法连接，请检查 Host 与网络后重试");
    }

    private PairingProbeWinner probeRelayChain(List<PairingCandidate> candidates, String expectedServer, int attempt, int scope,
                                               java.util.concurrent.atomic.AtomicReference<RelayTunnel> activeTunnel,
                                               BooleanSupplier cancelled) throws Exception {
        Exception lastFailure = null;
        for (PairingCandidate candidate : candidates) {
            if (cancelled.getAsBoolean()) throw RuntimeHostScopeFailure.stale();
            checkAttempt(attempt, scope);
            RelayTunnel transport = new RelayTunnel(candidate.relay.relayUrl, candidate.relay.serverId, candidate.relay.hostEncPubJwk);
            pairingTunnels.add(transport);
            if (activeTunnel != null) activeTunnel.set(transport);
            if (destroyed || cancelled.getAsBoolean()) {
                closePairingTunnel(transport);
                if (activeTunnel != null) activeTunnel.compareAndSet(transport, null);
                throw RuntimeHostScopeFailure.stale();
            }
            try {
                Request request = makeRequest("/health", candidate.connection, "GET", null, false);
                request.timeoutMs = PAIRING_RELAY_PROBE_TIMEOUT_MS;
                HostLease.JsonResponse health = exchange(request, candidate.connection, transport, attempt, scope);
                // Relay Host gate (authorizeRelayRequest) may return 403 for unauthenticated /health
                // while the E2EE handshake with pinned hostEncPubJwk already proved Host identity.
                if (health.status != 200 && health.status != 403) {
                    throw new RuntimeBridgeFailure("host_unavailable", "Host 健康检查失败 (" + health.status + ")");
                }
                if (health.status == 200 && expectedServer != null) {
                    Map<String, Object> object = RuntimeBridgeJson.object(health.body);
                    Object server = object == null ? null : object.get("serverId");
                    if (!expectedServer.equals(server)) {
                        throw new RuntimeBridgeFailure("host_mismatch", "Host 身份与配对链接不一致");
                    }
                }
                return new PairingProbeWinner(candidate.connection, transport);
            } catch (Exception failure) {
                closePairingTunnel(transport);
                if (activeTunnel != null) activeTunnel.compareAndSet(transport, null);
                if (cancelled.getAsBoolean()) throw RuntimeHostScopeFailure.stale();
                checkAttempt(attempt, scope);
                if (failure instanceof RuntimeHostScopeFailure) throw failure;
                lastFailure = failure;
            }
        }
        if (lastFailure != null) throw lastFailure;
        throw new RuntimeBridgeFailure("pairing_unreachable", "所有配对地址均无法连接，请检查 Host 与网络后重试");
    }

    private HostLease.JsonResponse exchange(Request request, ConnectionEditorConnection connection, RelayTunnel tunnel,
                                            int attempt, int scope) throws Exception {
        checkAttempt(attempt, scope);
        HostLease.JsonResponse response = executeJSON(request, connection, tunnel);
        checkAttempt(attempt, scope);
        return response;
    }

    private void checkAttempt(int attempt, int scope) throws RuntimeHostScopeFailure {
        boolean foreground = authority.isForeground();
        synchronized (stateLock) {
            if (!foreground || attempt != connectionAttempt || scope != generation) throw RuntimeHostScopeFailure.stale();
        }
    }

    private String clientLabel() { return "Yuri Native Android"; }

    private static String readAppVersion(Activity activity) {
        try {
            return activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0).versionName;
        } catch (Exception failure) {
            return "0.1.0";
        }
    }

    private void closePairingTunnel(RelayTunnel tunnel) {
        if (tunnel == null) return;
        pairingTunnels.remove(tunnel);
        tunnel.close();
    }

    private static final class PairingPayload {
        final String pairingId;
        final String secret;
        final String expectedServer;
        final String label;
        final List<Map<String, Object>> candidates = new ArrayList<>();

        private PairingPayload(String pairingId, String secret, String expectedServer, String label) {
            this.pairingId = pairingId;
            this.secret = secret;
            this.expectedServer = expectedServer;
            this.label = label;
        }

        static PairingPayload parse(String link) throws Exception {
            RuntimeHostUri.Parts parts = RuntimeHostUri.parse(link);
            if (parts == null || !"yuri".equals(parts.scheme) || !"connect".equals(parts.host) || parts.query == null) {
                throw new RuntimeBridgeFailure("invalid_pairing", "无效的配对链接");
            }
            String version = null;
            String encoded = null;
            for (String[] item : queryItems(parts.query)) {
                if ("v".equals(item[0])) version = item[1];
                if ("p".equals(item[0])) encoded = item[1];
            }
            if (!"2".equals(version) || encoded == null) throw new RuntimeBridgeFailure("invalid_pairing", "无效的配对链接");
            String base64 = encoded.replace('-', '+').replace('_', '/');
            int padding = (4 - base64.length() % 4) % 4;
            for (int i = 0; i < padding; i++) base64 += "=";
            byte[] data;
            try { data = java.util.Base64.getDecoder().decode(base64); }
            catch (IllegalArgumentException failure) { throw new RuntimeBridgeFailure("invalid_pairing", "无效的配对内容"); }
            Map<String, Object> payload = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(data, java.nio.charset.StandardCharsets.UTF_8)));
            Double payloadVersion = payload == null ? null : RuntimeBridgeJson.number(payload.get("v"));
            List<Object> rawCandidates = payload == null ? null : RuntimeBridgeJson.array(payload.get("candidates"));
            Object pairingId = payload == null ? null : payload.get("pairingId");
            Object secret = payload == null ? null : payload.get("secret");
            if (payloadVersion == null || payloadVersion != 2 || rawCandidates == null || rawCandidates.isEmpty()
                    || rawCandidates.size() > 16 || !(pairingId instanceof String) || ((String) pairingId).isEmpty()
                    || !(secret instanceof String) || ((String) secret).isEmpty()) {
                throw new RuntimeBridgeFailure("invalid_pairing", "无效的配对内容");
            }
            Object expiry = payload.get("expiresAt");
            if (expiry instanceof String) {
                Instant date = null;
                try { date = Instant.parse((String) expiry); }
                catch (Exception ignored) {
                    try { date = OffsetDateTime.parse((String) expiry).toInstant(); } catch (Exception alsoIgnored) { date = null; }
                }
                if (date != null && !date.isAfter(Instant.now())) {
                    throw new RuntimeBridgeFailure("pairing_expired", "配对链接已过期，请在 Host 重新生成");
                }
            }
            List<Map<String, Object>> ordered = new ArrayList<>();
            List<Integer> positions = new ArrayList<>();
            for (int index = 0; index < rawCandidates.size(); index++) {
                Map<String, Object> candidate = RuntimeBridgeJson.object(rawCandidates.get(index));
                if (candidate == null) continue;
                ordered.add(candidate);
                positions.add(index);
            }
            String expectedServer = null;
            for (Map<String, Object> candidate : ordered) {
                if ("relay".equals(candidate.get("type")) && candidate.get("serverId") instanceof String) {
                    expectedServer = (String) candidate.get("serverId");
                    break;
                }
            }
            final List<Map<String, Object>> source = ordered;
            final List<Integer> originalIndexes = positions;
            Integer[] order = new Integer[source.size()];
            for (int i = 0; i < order.length; i++) order[i] = i;
            java.util.Arrays.sort(order, (left, right) -> {
                boolean leftRelay = "relay".equals(source.get(left).get("type"));
                boolean rightRelay = "relay".equals(source.get(right).get("type"));
                if (leftRelay != rightRelay) return leftRelay ? 1 : -1;
                Integer leftPriority = RuntimeBridgeJson.integer(source.get(left).get("priority"));
                Integer rightPriority = RuntimeBridgeJson.integer(source.get(right).get("priority"));
                int l = leftPriority == null ? 100 : leftPriority;
                int r = rightPriority == null ? 100 : rightPriority;
                if (l != r) return Integer.compare(l, r);
                return Integer.compare(originalIndexes.get(left), originalIndexes.get(right));
            });
            Object rawLabel = payload.get("label");
            String trimmedLabel = rawLabel instanceof String ? ((String) rawLabel).trim() : "";
            PairingPayload parsed = new PairingPayload((String) pairingId, (String) secret, expectedServer, trimmedLabel);
            for (Integer position : order) parsed.candidates.add(source.get(position));
            return parsed;
        }
    }

    // ----------------------------------------------------------------- passkey management

    /**
     * Native management has a separate full UI-session cookie owner. It never promotes a
     * client bearer, never uses Relay and never alters Host scope classification.
     */
    private PasskeyTransport passkeyTransport(HostAdmission admission) throws Exception {
        final ConnectionEditorConnection connection = admission.connection;
        if (connection.relay != null) throw new PasskeyFailure(PasskeyFailure.LOCKED);
        final RuntimeHostScope expected = admission.expectedHost;
        final java.util.function.BooleanSupplier current = () -> {
            try {
                checkHost(connection, admission.generation, expected);
                return true;
            } catch (RuntimeBridgeFailure failure) {
                return false;
            }
        };
        final String key = connection.id + "\n"
            + (connection.authorizationID == null ? "legacy" : connection.authorizationID);
        final PasskeyManagementSession session;
        synchronized (stateLock) {
            checkHost(connection, admission.generation, expected);
            PasskeyManagementSession existing = passkeySessions.get(key);
            if (existing == null) {
                java.net.URI origin = java.net.URI.create(connection.url.replaceAll("/+$", ""));
                existing = new PasskeyManagementSession(origin, current,
                    request -> passkeyExecute(connection, request));
                passkeySessions.put(key, existing);
            }
            session = existing;
        }
        return new PasskeyTransport() {
            private boolean cleaned;

            @Override public java.net.URI origin() { return session.origin(); }

            @Override public boolean isCurrent() { return current.getAsBoolean(); }

            @Override public PasskeyTransport.Response request(String path, String method, Map<String, Object> body) throws Exception {
                PasskeyManagementSession.Response response = session.request(path, method, body);
                return new PasskeyTransport.Response(response.status, response.body);
            }

            @Override public void bind(Map<String, Object> options, String ceremony) throws Exception {
                session.bind(options, ceremony);
            }

            @Override public void complete(String ceremony, String credential) throws Exception {
                session.complete(ceremony, credential);
            }

            @Override public void cancel(String ceremony) { session.cancel(ceremony); }

            @Override public void reset() throws Exception {
                if (!cleaned) {
                    if (!session.resetAcknowledged()) throw new PasskeyFailure(PasskeyFailure.RESET);
                    // Before the first committed cleanup the captured lease must still be valid;
                    // retries never remove a newly authorized connection.
                    if (!current.getAsBoolean()) throw new PasskeyFailure(PasskeyFailure.CANCELLED);
                    store.remove(connection.id);
                    cleaned = true;
                    synchronized (stateLock) { passkeySessions.remove(key); }
                    session.retire();
                    stop();
                }
                if (connection.authorizationID != null) {
                    retireAuthorization(new ConnectionEditorRetirement(connection.id, connection.authorizationID));
                }
                for (ConnectionEditorRetirement pending : store.pendingAuthorizationRetirements()) {
                    if (pending.connectionID.equals(connection.id) && pending.authorizationID.equals(connection.authorizationID)) {
                        throw new PasskeyFailure(PasskeyFailure.CLEANUP);
                    }
                }
            }

            @Override public void onRetire(Runnable cleanup) { session.observeRetirement(cleanup); }
        };
    }

    private PasskeyManagementSession.Response passkeyExecute(ConnectionEditorConnection connection,
                                                             PasskeyManagementSession.Request request) throws Exception {
        RuntimeBridgeHttp.Response response = readDirect(request.url, request.method, request.headers,
            request.body, 1024 * 1024, 20000, null);
        Map<String, Object> body;
        if (response.data.length == 0) body = new LinkedHashMap<>();
        else {
            body = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(
                new String(response.data, java.nio.charset.StandardCharsets.UTF_8)));
            if (body == null) throw new PasskeyFailure(PasskeyFailure.RESPONSE);
        }
        return new PasskeyManagementSession.Response(response.status, response.headerValues(), body);
    }

    // ----------------------------------------------------------------- transport

    private static final class Request {
        String url;
        String path;
        String query;
        String method = "GET";
        final Map<String, String> headers = new LinkedHashMap<>();
        byte[] body;
        long timeoutMs = 20000;
    }

    private Request makeRequest(String path, ConnectionEditorConnection connection, String method, Object body,
                                boolean authentication) throws RuntimeBridgeFailure {
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(path);
        if (parts == null || parts.scheme != null || parts.authority || parts.host != null || parts.fragment != null) {
            throw new RuntimeBridgeFailure("invalid_path", "无效的 Host API 路径");
        }
        String decoded = RuntimeHostUri.percentDecode(parts.path);
        if (decoded == null || decoded.indexOf('\\') >= 0 || decoded.indexOf('%') >= 0 || decoded.indexOf("//") >= 0) {
            throw new RuntimeBridgeFailure("invalid_path", "无效的 Host API 路径");
        }
        for (String segment : decoded.split("/", -1)) {
            if (".".equals(segment) || "..".equals(segment)) throw new RuntimeBridgeFailure("invalid_path", "无效的 Host API 路径");
        }
        boolean allowed = decoded.startsWith("/api/") || "/health".equals(decoded)
            || (authentication && "/auth/session".equals(decoded))
            || (authentication && "/api/client-auth/pairing/redeem".equals(decoded))
            || (authentication && "/auth/url-token".equals(decoded));
        if (!allowed) throw new RuntimeBridgeFailure("invalid_path", "无效的 Host API 路径");
        if (!authentication && (decoded.startsWith("/api/client-auth") || "/api/auth".equals(decoded)
                || decoded.startsWith("/api/auth/"))) {
            throw new RuntimeBridgeFailure("invalid_path", "无效的 Host API 路径");
        }
        RuntimeHostUri.Parts origin = RuntimeHostUri.parse(connection.url);
        if (origin == null || origin.host == null) throw new RuntimeBridgeFailure("invalid_path", "无效的 Host API 路径");
        Request request = new Request();
        request.path = parts.path;
        request.query = parts.query;
        request.method = method;
        if ("POST".equals(method) && "/api/quota/magpie/refresh".equals(decoded)) {
            request.timeoutMs = 40000;
        } else if ("POST".equals(method) && decoded.matches("(?:/api/hosts/[^/]+)?/api/session/[^/]+/generate")) {
            request.timeoutMs = 0;
        }
        StringBuilder url = new StringBuilder();
        url.append(origin.scheme).append("://").append(origin.host);
        if (origin.port != null) url.append(':').append(origin.port);
        url.append(RuntimeHostUri.encodeForWire(parts.path));
        if (parts.query != null) url.append('?').append(RuntimeHostUri.encodeForWire(parts.query));
        request.url = url.toString();
        request.headers.put("Accept", "application/json");
        if ("GET".equals(method) && decoded.matches("/api/session/[^/]+/message")) {
            request.headers.put("X-Yuri-Message-Projection", "compact-tool-output-v1");
        }
        if (connection.token == null || RuntimeHostText.utf8Length(connection.token) > 8192
                || !RuntimeHostText.printableAscii(connection.token)) {
            throw new RuntimeBridgeFailure("invalid_credential", "无效的设备访问凭据");
        }
        if (!connection.token.isEmpty()) request.headers.put("Authorization", "Bearer " + connection.token);
        if (body != null) {
            try {
                request.body = RuntimeBridgeJson.stringify(body).getBytes(java.nio.charset.StandardCharsets.UTF_8);
            } catch (RuntimeBridgeFailure failure) {
                throw new RuntimeBridgeFailure("invalid_body", "无效的请求内容");
            }
            request.headers.put("Content-Type", "application/json");
        }
        return request;
    }

    private static String route(Request request) {
        return request.path + (request.query == null ? "" : "?" + request.query);
    }

    private void warmupSelectedRelay() {
        if (!authority.isForeground()) return;
        ConnectionEditorConnection selected = store.selected();
        if (selected == null || selected.relay == null) return;
        try {
            tunnelFor(selected.relay).warmup();
        } catch (Exception ignored) {
            // Best-effort pre-connect only.
        }
    }

    private RelayTunnel tunnelFor(ConnectionEditorRelay relay) throws Exception {
        String key = relay.scope();
        synchronized (stateLock) {
            if (destroyed) throw RuntimeHostScopeFailure.stale();
            RelayTunnel existing = tunnels.get(key);
            if (existing != null) return existing;
            RelayTunnel tunnel = new RelayTunnel(relay.relayUrl, relay.serverId, relay.hostEncPubJwk);
            tunnels.put(key, tunnel);
            return tunnel;
        }
    }

    private SessionMessageStream.UrlToken mintUrlToken(ConnectionEditorConnection connection, RelayTunnel tunnel,
                                                       long timeoutMs) throws Exception {
        Request mint = makeRequest("/auth/url-token", connection, "POST", null, true);
        long started = System.nanoTime() / 1_000_000L;
        RelayTunnel.Response response = tunnel.request("/auth/url-token", "POST", mint.headers, null,
            Math.max(1, timeoutMs / 1000));
        Object body;
        try {
            body = RuntimeBridgeJson.parse(new String(response.body, java.nio.charset.StandardCharsets.UTF_8));
        } catch (RuntimeBridgeFailure failure) {
            throw new RuntimeBridgeFailure("token_failed");
        }
        long now = System.nanoTime() / 1_000_000L;
        return SessionMessageStream.urlToken(response.status, response.headers, body, connection.token, started, now);
    }

    private String mintSocketUrlToken(ConnectionEditorConnection connection, RelayTunnel tunnel,
                                      long timeoutMs) throws Exception {
        Request mint = makeRequest("/auth/url-token", connection, "POST", null, true);
        long started = System.nanoTime() / 1_000_000L;
        RelayTunnel.Response response = tunnel.request("/auth/url-token", "POST", mint.headers, null,
            Math.max(1, timeoutMs / 1000));
        Object body;
        try {
            body = RuntimeBridgeJson.parse(new String(response.body, java.nio.charset.StandardCharsets.UTF_8));
        } catch (RuntimeBridgeFailure failure) {
            throw new RuntimeBridgeFailure("token_failed");
        }
        long now = System.nanoTime() / 1_000_000L;
        return SessionMessageStream.socketUrlToken(response.status, response.headers, body, connection.token,
            started, now, System.currentTimeMillis());
    }

    private HostLease.JsonResponse executeJSON(Request request, ConnectionEditorConnection connection,
                                               RelayTunnel candidate) throws Exception {
        if (connection.relay != null) {
            RelayTunnel tunnel = candidate != null ? candidate : tunnelFor(connection.relay);
            RelayTunnel.Response response = tunnel.request(route(request), request.method, request.headers, request.body,
                request.timeoutMs == 0 ? 0 : Math.max(1, request.timeoutMs / 1000));
            boolean plain = responseKind(request.path, response.status, response.header("content-type"));
            return decoded(response.body, response.status, plain);
        }
        RuntimeBridgeHttp.Response response = readDirect(request, RESPONSE_LIMIT, null);
        boolean plain = responseKind(request.path, response.status, response.header("content-type"));
        return decoded(response.data, response.status, plain);
    }

    private static boolean responseKind(String path, int status, String contentType) throws RuntimeBridgeFailure {
        String type = contentType == null ? null : contentType.split(";")[0].trim().toLowerCase(Locale.ROOT);
        boolean plainText = "/api/fs/read".equals(path) && "text/plain".equals(type);
        boolean allowed = "application/json".equals(type) || plainText || status == 204 || status == 205;
        if (!allowed) throw new RuntimeBridgeFailure("unexpected_response", "Host 返回了非预期数据，请检查地址与服务版本");
        return plainText;
    }

    private static HostLease.JsonResponse decoded(byte[] data, int status, boolean plainText) throws RuntimeBridgeFailure {
        if (plainText) {
            try {
                String value = java.nio.charset.StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                    .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
                    .decode(java.nio.ByteBuffer.wrap(data)).toString();
                return new HostLease.JsonResponse(status, value);
            } catch (Exception failure) {
                throw new RuntimeBridgeFailure("invalid_text", "文件不是有效的 UTF-8 文本");
            }
        }
        if (data.length == 0) return new HostLease.JsonResponse(status, null);
        try {
            return new HostLease.JsonResponse(status, RuntimeBridgeJson.parse(
                new String(data, java.nio.charset.StandardCharsets.UTF_8)));
        } catch (RuntimeBridgeFailure failure) {
            throw new RuntimeBridgeFailure("unexpected_response", "Host 返回了非预期数据，请检查地址与服务版本");
        }
    }

    // ----------------------------------------------------------------- admission

    private static final class HostAdmission {
        final ConnectionEditorConnection connection;
        final int generation;
        final RuntimeHostScope expectedHost;

        HostAdmission(ConnectionEditorConnection connection, int generation, RuntimeHostScope expectedHost) {
            this.connection = connection;
            this.generation = generation;
            this.expectedHost = expectedHost;
        }
    }

    /**
     * Synchronous transaction: no state change can occur between validating the caller's
     * lease and copying the exact connection, credential and generation used for I/O.
     */
    private HostAdmission admit(RuntimeHostScope expected, boolean required) throws RuntimeHostScopeFailure {
        synchronized (stateLock) {
            ConnectionEditorConnection selected = store.selected();
            RuntimeHostScope accepted = authority.admit(expected, selected == null ? null : selected.id, required);
            if (selected == null) throw RuntimeHostScopeFailure.unavailable();
            return new HostAdmission(selected.copy(), generation, accepted);
        }
    }

    private void requireForeground() throws RuntimeHostScopeFailure {
        if (!authority.isForeground()) throw RuntimeHostScopeFailure.background();
    }

    private String selectedID() {
        ConnectionEditorConnection selected = store.selected();
        return selected == null ? null : selected.id;
    }

    private void checkHost(ConnectionEditorConnection connection, int scope) throws RuntimeBridgeFailure {
        checkHost(connection, scope, null);
    }

    private void checkHost(ConnectionEditorConnection connection, int scope, RuntimeHostScope expected)
            throws RuntimeBridgeFailure {
        boolean foreground = authority.isForeground();
        int currentGeneration;
        synchronized (stateLock) { currentGeneration = generation; }
        ConnectionEditorConnection selected = store.selected();
        boolean same = selected != null && selected.id.equals(connection.id) && selected.url.equals(connection.url)
            && selected.token.equals(connection.token)
            && (selected.relay == null ? connection.relay == null : selected.relay.equals(connection.relay))
            && (selected.authorizationID == null ? connection.authorizationID == null
                : selected.authorizationID.equals(connection.authorizationID));
        if (!foreground || scope != currentGeneration || !same) throw new RuntimeBridgeFailure(RuntimeHostScopeFailure.STALE);
        if (expected != null && !authority.matches(expected, selected.id)) {
            throw new RuntimeBridgeFailure(RuntimeHostScopeFailure.STALE);
        }
    }

    /** Host validity check for background TTS ticket renewal without requiring foreground activity. */
    private void checkHostForBackgroundSpeech(ConnectionEditorConnection connection, int expectedHostEpoch)
            throws RuntimeBridgeFailure {
        int currentHostEpoch;
        synchronized (stateLock) {
            if (destroyed) throw new RuntimeBridgeFailure(RuntimeHostScopeFailure.STALE);
            currentHostEpoch = hostEpoch;
        }
        ConnectionEditorConnection selected = store.selected();
        boolean same = selected != null && selected.id.equals(connection.id) && selected.url.equals(connection.url)
            && selected.token.equals(connection.token)
            && (selected.relay == null ? connection.relay == null : selected.relay.equals(connection.relay))
            && (selected.authorizationID == null ? connection.authorizationID == null
                : selected.authorizationID.equals(connection.authorizationID));
        if (expectedHostEpoch != currentHostEpoch || !same) {
            throw new RuntimeBridgeFailure(RuntimeHostScopeFailure.STALE);
        }
    }

    /** Called under stateLock, together with any authority change. */
    private RetiredResources detachResources(boolean preserveAppearance, boolean keepTunnels) {
        generation += 1;
        voiceSettingsFlight = null;
        remoteCatalogBody = null;
        remoteCatalogHostId = null;
        remoteCatalogFlight = null;
        connectionAttempt += 1;
        List<Runnable> speechRetirements = List.of();
        if (!preserveAppearance) {
            hostEpoch += 1;
            if (!speechHostRetireCallbacks.isEmpty()) {
                speechRetirements = new ArrayList<>(speechHostRetireCallbacks);
                speechHostRetireCallbacks.clear();
            }
            SpeechPlaybackBridge.clearForegroundInvalidation();
        }
        List<StreamJob> jobs = new ArrayList<>(streams.values());
        jobs.addAll(openStreams);
        openStreams.clear();
        streams.clear();
        streamTokens.clear();
        streamScopes.clear();
        StreamJob chat = chatStreams.retire();
        if (chat != null) jobs.add(chat);
        List<Lease> retired = new ArrayList<>(leases);
        leases.clear();
        List<RelayTunnel> tunnelsToClose = new ArrayList<>();
        if (!keepTunnels) {
            tunnelsToClose.addAll(tunnels.values());
            tunnels.clear();
        }
        List<PasskeyManagementSession> management = new ArrayList<>(passkeySessions.values());
        passkeySessions.clear();
        var listener = onInvalidate;
        Runnable invalidation = null;
        if (listener != null) {
            if (preserveAppearance) {
                invalidation = () -> {
                    SpeechPlaybackBridge.beginForegroundInvalidation();
                    listener.accept(true);
                    new android.os.Handler(android.os.Looper.getMainLooper())
                        .post(SpeechPlaybackBridge::endForegroundInvalidation);
                };
            } else {
                invalidation = () -> listener.accept(false);
            }
        }
        return new RetiredResources(jobs, retired, tunnelsToClose, management, guiNetworkLeases,
                speechRetirements, invalidation);
    }

    private record RetiredResources(List<StreamJob> jobs, List<Lease> leases, List<RelayTunnel> tunnels,
                                    List<PasskeyManagementSession> management, GuiNetworkLeases guiNetworkLeases,
                                    List<Runnable> speechRetirements, Runnable invalidation) {
        void close() {
            guiNetworkLeases.revoke();
            for (RelayTunnel tunnel : tunnels) tunnel.close();
            for (PasskeyManagementSession session : management) session.retire();
            for (StreamJob job : jobs) job.cancel();
            for (Lease lease : leases) lease.retire();
            for (Runnable cleanup : speechRetirements) {
                try { cleanup.run(); } catch (RuntimeException ignored) { /* isolation */ }
            }
            if (invalidation != null) invalidation.run();
        }
    }

    // ----------------------------------------------------------------- helpers

    private interface Work { Object run() throws Exception; }

    private void async(NshHostReply reply, Work work) {
        if (!submit(() -> complete(reply, work))) reply.reject(RuntimeHostScopeFailure.BACKGROUND);
    }

    private boolean submit(Runnable work) {
        if (destroyed) return false;
        try {
            worker.execute(work);
            return true;
        } catch (RejectedExecutionException closed) {
            return false;
        }
    }

    private FutureTask<Void> submit(CompletableFuture<?> result, Runnable work) {
        FutureTask<Void> task = new FutureTask<>(work, null);
        if (!submit(task)) result.completeExceptionally(RuntimeHostScopeFailure.stale());
        return task;
    }

    private void complete(NshHostReply reply, Work work) {
        try {
            if (destroyed) throw RuntimeHostScopeFailure.background();
            Object value = work.run();
            if (!destroyed) reply.resolve(value);
        } catch (Throwable failure) {
            if (!destroyed) reply.reject(message(failure));
        }
    }

    /** Never forward Host/URLs/credential text: only our own codes and neutral messages. */
    private static String message(Throwable failure) {
        if (failure instanceof RuntimeHostScopeFailure) return ((RuntimeHostScopeFailure) failure).code;
        if (failure instanceof ConnectionEditorFailure) return ((ConnectionEditorFailure) failure).code;
        if (failure instanceof RuntimeBridgeFailure) return failure.getMessage();
        if (failure instanceof RelayTunnelFailure) return failure.getMessage();
        if (failure instanceof InterruptedException) return "请求已取消";
        return "Host 请求失败，请检查网络与地址";
    }

    private static String string(Object input, String key) throws RuntimeBridgeFailure {
        Map<String, Object> fields = RuntimeBridgeJson.object(input);
        Object value = fields == null ? null : fields.get(key);
        if (!(value instanceof String) || ((String) value).isEmpty()) {
            throw new RuntimeBridgeFailure("missing_parameter", "缺少参数：" + key);
        }
        return (String) value;
    }

    private static SessionMessageStream.Mode mode(Object value) {
        if (!(value instanceof String)) return null;
        switch ((String) value) {
            case "auto": return SessionMessageStream.Mode.AUTO;
            case "ws": return SessionMessageStream.Mode.WS;
            case "sse": return SessionMessageStream.Mode.SSE;
            default: return null;
        }
    }

    private static boolean validStreamOwner(String value) {
        return value != null && RuntimeHostText.identifier(value) && !value.isEmpty();
    }

    private static boolean isRemoteStreamKey(String value) {
        String prefix = "remote-global:";
        return value.startsWith(prefix) && validStreamOwner(value.substring(prefix.length()));
    }

    private static Map<String, Object> scopeMap(HostLease.Scope scope) {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("hostID", scope.hostID);
        value.put("lease", scope.lease);
        return value;
    }

    /** Lowercase-keyed copy so callers can read Content-Type, X-Speech-Pitch, etc. */
    private static Map<String, String> normalizeHeaders(Map<String, String> headers) {
        Map<String, String> values = new LinkedHashMap<>();
        if (headers == null) return values;
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() == null || entry.getValue() == null) continue;
            String key = entry.getKey().toLowerCase(Locale.ROOT);
            if (!values.containsKey(key)) values.put(key, entry.getValue());
        }
        return values;
    }

    private static String header(Map<String, String> headers, String name) {
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (name.equalsIgnoreCase(entry.getKey())) return entry.getValue();
        }
        return null;
    }

    private static List<String[]> queryItems(String query) throws RuntimeBridgeFailure {
        List<String[]> items = new ArrayList<>();
        if (query == null || query.isEmpty()) return items;
        for (String entry : query.split("&")) {
            int split = entry.indexOf('=');
            String name = split < 0 ? entry : entry.substring(0, split);
            String raw = split < 0 ? "" : entry.substring(split + 1);
            String decodedName = RuntimeHostUri.percentDecode(name);
            String decodedValue = RuntimeHostUri.percentDecode(raw);
            if (decodedName == null || decodedValue == null) throw new RuntimeBridgeFailure("invalid_path", "无效的 Host API 路径");
            items.add(new String[] {decodedName, decodedValue});
        }
        return items;
    }

    private static boolean isPasskeyManagement(String path, String method) {
        if ("/auth/passkey/status".equals(path)) return "GET".equals(method);
        if ("/auth/passkey/register/options".equals(path) || "/auth/passkey/register/verify".equals(path)
                || "/api/auth/reset".equals(path)) {
            return "POST".equals(method);
        }
        if ("/api/passkeys".equals(path)) return "GET".equals(method);
        if (path.startsWith("/api/passkeys/") && "DELETE".equals(method)) {
            return RuntimeHostText.identifier(path.substring("/api/passkeys/".length()));
        }
        return false;
    }
}
