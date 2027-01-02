package com.yee94.yuri.nsh;

import android.app.Activity;
import android.net.NetworkCapabilities;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.View;

import com.longbridge.nsh.NshView;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * One registry for every Host bridge, plus the few helpers the bridges share:
 * main-thread replies, dp conversion and a small deterministic JSON codec.
 *
 * Bridges owned by this file's owner are constructed directly; the runtime,
 * resource, terminal, desktop, voice, passkey and notification bridges belong to
 * the other files of this package and are adopted through their uniform
 * (Activity, HostLeaseProvider, NshView) shape. Bridge classes without the small
 * `Bridge` interface are reached reflectively, so one missing optional lifecycle
 * method can never turn into a silent success.
 */
public final class NativeHandlers {
    /** The uniform bridge shape of CONTRACT.md. */
    public interface Bridge {
        void install();

        void invalidate();
    }

    /** Bridges that care about the activity's foreground state. */
    public interface Foreground {
        void setForeground(boolean foreground);
    }

    /** Bridges that receive picker/export activity results. */
    public interface ActivityResultSink {
        boolean onActivityResult(int requestCode, int resultCode, Intent data);
    }

    private static final String TAG = "YuriNsh";
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private final Activity activity;
    private final NshView view;
    private final HostLeaseProvider leases;
    private final List<Bridge> bridges = new ArrayList<>();
    private final List<ActivityResultSink> sinks = new ArrayList<>();
    private Object runtime;
    private AppearanceBridge appearance;
    private NotificationBridge notifications;
    private SpeechPlaybackBridge speech;
    private VoiceRecognitionBridge voice;
    private AsrDirectBridge asrDirect;
    private ResourceBridge resources;
    private ResourceWebPreviewBridge webPreview;
    private GuiPluginPreviewBridge guiPreview;
    private TerminalBridge terminal;
    private RemoteDesktopBridge remoteDesktop;
    private PasskeyBridge passkeys;
    private AuthorizationCacheCleanupBridge cacheCleanup;
    private boolean installed;
    private AttachmentBridge attachments;
    private boolean invalidated;
    private boolean shuttingDown;
    private boolean foreground = true;

    public NativeHandlers(Activity activity, NshView view) {
        this.activity = activity;
        this.view = view;
        this.leases = new LateLeases();
    }

    public void wireSwarmRemoteDesktop(SwarmNetworkBridge swarmBridge) {
        if (swarmBridge == null || remoteDesktop == null) return;
        final RemoteDesktopBridge desktopOwner = remoteDesktop;
        desktopOwner.setSwarmNetworkObserver(caps -> {
            String type = caps == null ? "none" : caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? "wifi"
                : caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? "cellular"
                : caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? "wired" : "other";
            swarmBridge.onDefaultNetworkChanged(caps != null, type, caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN));
        });
        desktopOwner.setSwarmTransportFactory(rawTarget -> {
            SwarmRemoteDesktopTransport.TargetSpec target = SwarmRemoteDesktopTransport.parseTarget(rawTarget);
            if (target == null) throw RemoteDesktopFailure.of("invalid_message");
            return SwarmRemoteDesktopTransport.createTransport(target, () -> {
                SwarmNetworkBridge.CredentialSnapshot snap = swarmBridge.currentCredentialSnapshot();
                if (snap == null) return null;
                var credential = new SwarmRemoteDesktopTransport.Credential(
                    snap.caller, snap.deviceSeed, snap.callerGrant, snap.directoryUrl,
                    snap.allowLan, snap.allowRelay
                );
                credential.transit = swarmBridge.desktopRelay(target.deviceId, target.instanceId, target.offerId, target.generation, target.revision);
                return credential;
            });
        });
        swarmBridge.setOnSessionRetired(() -> post(desktopOwner::invalidate));
    }

    /**
     * Adopts the runtime first, then every bridge. Safe to call once.
     * `leaseSource` is RuntimeBridge's HostLeaseProvider; null means no Host is
     * reachable and the lease-based bridges report that explicitly.
     */
    public void install(Object runtime, HostLeaseProvider leaseSource) {
        if (installed) return;
        installed = true;
        this.runtime = runtime;
        if (leaseSource != null) ((LateLeases) leases).set(leaseSource);
        if (runtime != null) {
            attachInvalidation(runtime);
        } else {
            Log.w(TAG, "runtime bridge unavailable: host calls will report runtime_unavailable");
        }
        appearance = new AppearanceBridge(activity, leases, view);
        appearance.install();
        add(new DiagnosticsBridge(activity, leases, view));
        add(new ScheduleDateBridge(activity, leases, view));
        add(new NavigationBridge(activity, leases, view));
        add(new FeedbackLayoutBridge(activity, leases, view));
        add(new DatePickerBridge(activity, leases, view));
        add(new ChatHeaderCollapseBridge(activity, leases, view));
        add(new SheetPresentationBridge(activity, leases, view));
        add(new NewSessionPickerBridge(activity, leases, view));
        add(new NativeInputMetadataBridge(activity, leases, view));
        add(new NativeComposerSpellcheckBridge(activity, leases, view));
        add(new ComposerInlineChipBridge(activity, leases, view));
        SendRowSnapshotBridge.install(view);
        attachments = new AttachmentBridge(activity, leases, view);
        add(attachments);
        terminal = new TerminalBridge(activity, leases, view);
        add(reflective(terminal));
        remoteDesktop = new RemoteDesktopBridge(activity, leases, view);
        add(reflective(remoteDesktop));
        RemoteDesktopSurface.install(view);
        passkeys = new PasskeyBridge(activity, leases, view);
        passkeys.install();
        notifications = new NotificationBridge(activity, leases, view);
        if (runtime instanceof RuntimeBridge) {
            final RuntimeBridge bridge = (RuntimeBridge) runtime;
            notifications.setStreamConfigProvider(bridge::notificationStreamConfig);
        }
        add(notifications);
        if (runtime instanceof RuntimeBridge) {
            cacheCleanup = new AuthorizationCacheCleanupBridge(activity, (RuntimeBridge) runtime, view);
            cacheCleanup.install();
        }
        speech = new SpeechPlaybackBridge(activity, leases, view);
        add(reflective(speech));
        voice = new VoiceRecognitionBridge(activity, leases, view);
        voice.setBeforeCapture(speech::invalidate);
        voice.install();
        asrDirect = new AsrDirectBridge(activity, view);
        asrDirect.setBeforeCapture(speech::invalidate);
        asrDirect.install();
        wireResources();
        if (runtime instanceof RuntimeBridge bridge && cacheCleanup != null) {
            final AuthorizationCacheCleanupBridge cleanupOwner = cacheCleanup;
            final NotificationBridge notificationOwner = notifications;
            final ResourceBridge resourceOwner = resources;
            bridge.setOnAuthorizationRetired((connectionID, authorizationID) -> {
                post(cleanupOwner::requestSweep);
                cleanupOwner.requireCompletion(connectionID, authorizationID);
                if (resourceOwner != null) resourceOwner.retireAuthorization(connectionID, authorizationID);
                if (notificationOwner != null) notificationOwner.retireAuthorization(connectionID, authorizationID);
            });
            bridge.retryAuthorizationRetirements();
        }
        for (Bridge bridge : bridges) bridge.install();
        if (runtime != null) setForeground(foreground);
    }

    /**
     * Resource preview components plus the staged browser bundle for GUI plugin
     * preview. The bundle is copied out of APK assets because the GUI owner reads
     * an app-private directory; a partially staged directory is replaced, never
     * merged.
     */
    private void wireResources() {
        resources = new ResourceBridge(activity, leases, view);
        webPreview = new ResourceWebPreviewBridge(activity, leases, view);
        resources.setOnClearCache(webPreview::clearCache);
        if (runtime instanceof RuntimeBridge bridge) {
            webPreview.setNetworkAcquirer(bridge::acquireGuiNetwork);
        }
        webPreview.setInitialFile((lease, path, expectedHost) -> {
            Map<String, Object> original = resources.htmlInitial(lease, path, expectedHost);
            return new ResourceWebPreviewScope.ResourceWebPreviewResponse(200,
                (String) original.get("mime"), (byte[]) original.get("data"), null);
        });
        ResourceHTMLComponents.installView(view, webPreview);
        ResourceHTMLComponents.installPresentationAnchor(view, resources);
        ResourceSVGImageComponent.install(view, resources.svgResolver());
        ResourceRasterImageComponent.install(view, resources.rasterResolver());

        guiPreview = new GuiPluginPreviewBridge(activity, leases, view);
        try {
            GuiPluginPreviewBridge.Resources guiResources = new GuiPluginPreviewBridge.Resources(
                stagedGuiPreview(), new java.io.File(activity.getFilesDir(), "gui-plugin-storage"));
            GuiPluginPreviewBridge.RemoteCaptureProvider capture = (expectedHost, target, directory) -> {
                // The runtime owns the GUI read lane; the app-owned Resources keep
                // assets, storage, context and labels exactly as before.
                GuiPluginPreviewBridge.Capture io = runtime instanceof RuntimeBridge
                    ? ((RuntimeBridge) runtime).guiPluginPreviewCapture(expectedHost, target, directory) : null;
                if (io == null) throw ResourceFailure.unavailable();
                try {
                    GuiPluginPreviewBridge.Capture captured = guiResources.capture(expectedHost, io.isCurrent, io.resource, io.readGui, io.partition);
                    captured.isHostResourceURL = io.isHostResourceURL;
                    captured.acquireNetwork = () -> ((RuntimeBridge) runtime).acquireGuiNetwork(expectedHost, target);
                    captured.retire = io.retire;
                    return captured;
                } catch (Exception failure) {
                    io.retire.run();
                    throw failure;
                }
            };
            guiPreview.setCaptureProvider(expectedHost -> capture.capture(expectedHost, null, null));
            guiPreview.setRemoteCaptureProvider(capture);
        } catch (Exception error) {
            Log.w(TAG, "GUI plugin preview bundle unavailable", error);
        }
        resources.install();
        webPreview.install();
        guiPreview.install();
    }

    /** Stage the current APK's trusted browser assets before installing its bridge. */
    private java.io.File stagedGuiPreview() throws java.io.IOException {
        java.io.File target = new java.io.File(activity.getFilesDir(), "gui-plugin-preview");
        java.io.File manifest = new java.io.File(target, "manifest.json");
        if (manifest.isFile()) {
            try (java.io.InputStream packaged = activity.getAssets().open("gui-plugin-preview/manifest.json");
                 java.io.InputStream installed = new java.io.FileInputStream(manifest)) {
                if (java.util.Arrays.equals(GuiPluginPreviewBridge.readAll(packaged, 256 * 1024),
                        GuiPluginPreviewBridge.readAll(installed, 256 * 1024))) return target;
            } catch (Exception mismatch) {
                // A missing or invalid extracted manifest must be staged again.
            }
        }
        java.io.File staging = new java.io.File(activity.getFilesDir(), "gui-plugin-preview.staging");
        delete(staging);
        copyAssetTree("gui-plugin-preview", staging);
        if (!new java.io.File(staging, "manifest.json").isFile()) throw new java.io.IOException("gui_plugin_bundle_missing");
        delete(target);
        if (!staging.renameTo(target)) throw new java.io.IOException("gui_plugin_bundle_replace");
        return target;
    }

    private void copyAssetTree(String asset, java.io.File directory) throws java.io.IOException {
        String[] children = activity.getAssets().list(asset);
        if (children == null || children.length == 0) {
            if (!directory.getParentFile().isDirectory() && !directory.getParentFile().mkdirs()) throw new java.io.IOException("gui_plugin_dir");
            try (java.io.InputStream input = activity.getAssets().open(asset);
                 java.io.OutputStream output = new java.io.FileOutputStream(directory)) {
                byte[] buffer = new byte[8192];
                int count;
                while ((count = input.read(buffer)) > 0) output.write(buffer, 0, count);
            }
            return;
        }
        if (!directory.isDirectory() && !directory.mkdirs()) throw new java.io.IOException("gui_plugin_dir");
        for (String child : children) copyAssetTree(asset + "/" + child, new java.io.File(directory, child));
    }

    private static void delete(java.io.File file) {
        java.io.File[] children = file.listFiles();
        if (children != null) for (java.io.File child : children) delete(child);
        file.delete();
    }

    private void add(Bridge bridge) {
        bridges.add(bridge);
        if (bridge instanceof ActivityResultSink) sinks.add((ActivityResultSink) bridge);
    }

    /** Shutdown: retire every bridge, then release the speech owner's audio resources. */
    public void shutdown() {
        if (invalidated) return;
        shuttingDown = true;
        if (voice != null) voice.shutdown();
        if (asrDirect != null) asrDirect.shutdown();
        invalidate();
        invalidated = true;
        if (terminal != null) terminal.shutdown();
        if (remoteDesktop != null) remoteDesktop.shutdown();
        if (passkeys != null) passkeys.invalidate();
        if (cacheCleanup != null) cacheCleanup.invalidate();
        if (resources != null) resources.shutdown();
        if (webPreview != null) webPreview.shutdown();
        if (guiPreview != null) guiPreview.shutdown();
        if (attachments != null) attachments.shutdown();
        if (notifications != null) notifications.detach();
        if (speech != null) {
            try {
                speech.release();
            } catch (RuntimeException error) {
                Log.w(TAG, "speech release failed", error);
            }
        }
    }

    public void invalidate() {
        invalidate(false);
    }

    private void invalidate(boolean preserveAppearance) {
        if (invalidated) return;
        if (appearance != null) {
            if (preserveAppearance) appearance.retireRevision();
            else appearance.invalidate();
        }
        if (voice != null) voice.retireStaleCapture();
        if (asrDirect != null) asrDirect.invalidate();
        if (resources != null) resources.invalidate();
        if (webPreview != null) webPreview.invalidate();
        if (guiPreview != null) guiPreview.invalidate();
        for (Bridge bridge : bridges) {
            try {
                bridge.invalidate();
            } catch (RuntimeException error) {
                Log.w(TAG, "bridge invalidation failed", error);
            }
        }
    }

    void onConfigurationChanged() {
        if (appearance != null) appearance.updateStatusBar();
    }

    public void setForeground(boolean value) {
        foreground = value;
        if (voice != null) voice.setForeground(value);
        if (asrDirect != null) asrDirect.setForeground(value);
        if (webPreview != null) webPreview.setForeground(value);
        if (guiPreview != null) guiPreview.setForeground(value);
        if (passkeys != null) passkeys.setForeground(value);
        for (Bridge bridge : bridges) {
            if (bridge instanceof Foreground) {
                try {
                    ((Foreground) bridge).setForeground(value);
                } catch (RuntimeException error) {
                    Log.w(TAG, "foreground change failed", error);
                }
            }
        }
        call(runtime, "setForeground", new Class<?>[] { boolean.class }, value);
    }

    /** MainActivity.onRequestPermissionsResult handoff for the notification owner. */
    public boolean onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        boolean owned = VoiceRecognitionPermissions.dispatch(requestCode, permissions, grantResults);
        if (QrScanner.onRequestPermissionsResult(requestCode, grantResults)) owned = true;
        if (notifications != null && notifications.onRequestPermissionsResult(requestCode, grantResults)) owned = true;
        return owned;
    }

    public boolean onActivityResult(int requestCode, int resultCode, Intent data) {
        android.net.Uri uri = data == null ? null : data.getData();
        if (ResourceBridge.SaveRequest.deliver(requestCode, uri)) return true;
        if (ResourceBridge.ShareRequest.deliver(requestCode, resultCode)) return true;
        if (GuiPluginDeviceBridge.DocumentTarget.deliver(requestCode, resultCode == Activity.RESULT_OK ? uri : null)) return true;
        for (ActivityResultSink sink : sinks) {
            try {
                if (sink.onActivityResult(requestCode, resultCode, data)) return true;
            } catch (RuntimeException error) {
                Log.w(TAG, "activity result failed", error);
            }
        }
        return false;
    }

    private void attachInvalidation(Object target) {
        if (target instanceof RuntimeBridge bridge) {
            bridge.setOnInvalidate(preserveAppearance -> post(() -> {
                if (!activity.isDestroyed() && !shuttingDown) invalidate(preserveAppearance);
            }));
            return;
        }
        Runnable cleanup = () -> post(() -> {
            if (!activity.isDestroyed() && !shuttingDown) invalidate();
        });
        for (String name : new String[] { "setOnInvalidate", "setInvalidateListener" }) {
            if (call(target, name, new Class<?>[] { Runnable.class }, cleanup)) return;
        }
    }

    private static Bridge reflective(Object target) {
        Method install = method(target.getClass(), "install");
        Method invalidate = method(target.getClass(), "invalidate");
        Method foreground = method(target.getClass(), "setForeground", boolean.class);
        return new ReflectedBridge(target, install, invalidate, foreground);
    }

    private static final class ReflectedBridge implements Bridge, Foreground {
        private final Object target;
        private final Method install;
        private final Method invalidate;
        private final Method foreground;

        ReflectedBridge(Object target, Method install, Method invalidate, Method foreground) {
            this.target = target;
            this.install = install;
            this.invalidate = invalidate;
            this.foreground = foreground;
        }

        @Override
        public void install() {
            invoke(install, target);
        }

        @Override
        public void invalidate() {
            invoke(invalidate, target);
        }

        @Override
        public void setForeground(boolean value) {
            if (foreground == null) return;
            try {
                foreground.invoke(target, value);
            } catch (ReflectiveOperationException error) {
                Log.w(TAG, "foreground change failed", error);
            }
        }
    }

    private static Method method(Class<?> type, String name, Class<?>... parameters) {
        try {
            return type.getMethod(name, parameters);
        } catch (NoSuchMethodException absent) {
            try {
                Method value = type.getDeclaredMethod(name, parameters);
                value.setAccessible(true);
                return value;
            } catch (NoSuchMethodException missing) {
                return null;
            }
        }
    }

    private static void invoke(Method method, Object target) {
        if (method == null) return;
        try {
            method.invoke(target);
        } catch (ReflectiveOperationException error) {
            Log.w(TAG, "bridge method failed: " + (method.getName()), error);
        }
    }

    private static boolean call(Object target, String name, Class<?>[] signature, Object argument) {
        if (target == null) return false;
        try {
            target.getClass().getMethod(name, signature).invoke(target, argument);
            return true;
        } catch (ReflectiveOperationException absent) {
            return false;
        }
    }

    /** Posts to the UI thread; replies must never run on a worker thread. */
    public static void post(Runnable work) {
        if (Looper.myLooper() == Looper.getMainLooper()) work.run();
        else MAIN.post(work);
    }

    public static float density(View view) {
        return view.getResources().getDisplayMetrics().density;
    }

    public static int dp(View view, float value) {
        return Math.round(value * density(view));
    }

    /** The ancestor whose direct children are the paired containers and this registration's host. */
    public static View ownerOf(View registration) {
        if (!(registration.getParent() instanceof View)) return null;
        View host = (View) registration.getParent();
        return host.getParent() instanceof View ? (View) host.getParent() : null;
    }

    public static View hostOf(View registration) {
        return registration.getParent() instanceof View ? (View) registration.getParent() : null;
    }

    /** Collects views of `kind` under `root`, skipping the registration's own host subtree. */
    public static void collect(View root, View skip, Class<?> kind, List<View> out) {
        if (root == skip) return;
        if (kind.isInstance(root)) out.add(root);
        if (root instanceof android.view.ViewGroup) {
            android.view.ViewGroup group = (android.view.ViewGroup) root;
            for (int index = 0; index < group.getChildCount(); index++) collect(group.getChildAt(index), skip, kind, out);
        }
    }

    public static boolean isDescendant(View node, View ancestor) {
        View current = node;
        while (current != null) {
            if (current == ancestor) return true;
            current = current.getParent() instanceof View ? (View) current.getParent() : null;
        }
        return false;
    }

    /** A zero-size, non-interactive registration view that reports attach/layout changes. */
    public static final class RegistrationView extends View {
        Runnable changed;

        public RegistrationView(android.content.Context context) {
            super(context);
            setAccessibilityDelegate(null);
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            setClickable(false);
            setFocusable(false);
        }

        @Override
        protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            if (changed != null) changed.run();
        }

        @Override
        protected void onDetachedFromWindow() {
            super.onDetachedFromWindow();
            if (changed != null) changed.run();
        }

        @Override
        protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
            super.onLayout(changed, left, top, right, bottom);
            if (this.changed != null) this.changed.run();
        }
    }

    /**
     * Late-bound provider shared by every bridge. It also forwards the attachment
     * runtime, so AttachmentBridge's {@code instanceof AttachmentRuntime} check is
     * true for the one runtime instance MainActivity owns.
     */
    private static final class LateLeases implements HostLeaseProvider, AttachmentRuntime {
        private volatile HostLeaseProvider delegate;

        void set(HostLeaseProvider value) {
            delegate = value;
        }

        @Override
        public HostLease capture(HostLease.Scope expected) throws Exception {
            HostLeaseProvider provider = delegate;
            if (provider == null) throw new IllegalStateException("runtime_unavailable");
            return provider.capture(expected);
        }

        @Override public HostLease captureVoice(HostLease.Scope expected, Object remote) throws Exception {
            HostLeaseProvider provider = delegate;
            if (provider == null) throw new IllegalStateException("runtime_unavailable");
            return provider.captureVoice(expected, remote);
        }

        private AttachmentRuntime attachments() throws Exception {
            HostLeaseProvider provider = delegate;
            if (!(provider instanceof AttachmentRuntime)) {
                throw new RuntimeBridgeFailure("attachment_runtime_unavailable");
            }
            return (AttachmentRuntime) provider;
        }

        @Override
        public void validateAttachmentHost(HostLease.Scope expected) throws Exception {
            attachments().validateAttachmentHost(expected);
        }

        @Override
        public Map<String, Object> uploadPlain(HostLease.Scope expected, byte[] data, String name, String mime)
                throws Exception {
            return attachments().uploadPlain(expected, data, name, mime);
        }

        @Override
        public Map<String, Object> uploadPlain(HostLease.Scope expected, byte[] data, String name, String mime, Object remoteTarget)
                throws Exception {
            return attachments().uploadPlain(expected, data, name, mime, remoteTarget);
        }

        @Override
        public AttachmentRuntime.Operation contactOperation(HostLease.Scope expected, String assistantID,
                Integer expectedGeneration, String requestID, AttachmentReceiptJournal.DraftContext context,
                AttachmentReceiptJournal journal) throws Exception {
            return attachments().contactOperation(expected, assistantID, expectedGeneration, requestID, context,
                journal);
        }

        @Override
        public AttachmentRuntime.Operation restoreOperation(AttachmentReceiptJournal.Record saved,
                HostLease.Scope expected, AttachmentReceiptJournal journal) throws Exception {
            return attachments().restoreOperation(saved, expected, journal);
        }
    }

}
