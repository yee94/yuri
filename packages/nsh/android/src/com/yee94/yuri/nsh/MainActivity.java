package com.yee94.yuri.nsh;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.hardware.display.DisplayManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.Display;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowManager;
import android.window.SplashScreenView;

import com.longbridge.nsh.NshView;
import com.longbridge.nsh.AndroidGlass;
import com.longbridge.nsh.GlassMenuMorph;
import com.longbridge.nsh.VivoFusionBar;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * The Android shell: one NshView, the runtime, and every Host bridge
 * (iOS main.swift). UIKit navigation/tab appearance has no Android
 * counterpart: NSH renders its own chrome inside the view.
 */
public final class MainActivity extends Activity {
    private static final String TAG = "YuriNsh";
    private static final float TEXT_DENSITY = 0.98f;
    private NshView nsh;
    private RuntimeBridge runtime;
    private SwarmNetworkBridge swarmBridge;
    private NativeHandlers handlers;
    private AlertDialog runtimeFailure;
    private boolean reloading;
    private final DeepLinkInbox deepLinkInbox = new DeepLinkInbox();
    private boolean visible;
    private boolean pickerReturning;
    private final Handler main = new Handler(Looper.getMainLooper());
    private DisplayManager displayManager;
    private boolean displayVoting;
    private final Runnable updateDisplayMode = this::voteForDisplayMode;
    private final View.OnAttachStateChangeListener displayAttachListener = new View.OnAttachStateChangeListener() {
        @Override public void onViewAttachedToWindow(View view) { scheduleDisplayModeUpdate(); }
        @Override public void onViewDetachedFromWindow(View view) {}
    };
    private final DisplayManager.DisplayListener displayListener = new DisplayManager.DisplayListener() {
        @Override public void onDisplayAdded(int displayId) {}
        @Override public void onDisplayRemoved(int displayId) {}

        @Override public void onDisplayChanged(int displayId) {
            Display display = getWindow().getDecorView().getDisplay();
            if (display == null || display.getDisplayId() == displayId) scheduleDisplayModeUpdate();
        }
    };
    private static final long SCROLL_SETTLE_MS = 120;
    private long lastScroll;
    private boolean scrolling;
    private final ViewTreeObserver.OnScrollChangedListener scrollListener = this::onGlassScroll;
    private final Runnable settleGlass = this::settleGlass;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        configureLaunchWindow();
        nsh = new NshView(this);
        retainPickerPresentation();
        applyTextDensity(getResources().getConfiguration());
        nsh.setErrorListener(this::showFailure);
        setContentView(nsh);
        nsh.getViewTreeObserver().addOnScrollChangedListener(scrollListener);
        DraftStorage.install(nsh, getNoBackupFilesDir());
        NativeSwitch.install(nsh);
        AndroidGlass.Provider glass = AndroidGlass.provider(nsh);
        boolean origin = glass == AndroidGlass.Provider.ORIGIN_OS;
        boolean motion = glass != null && (getIntent() == null || getIntent().getBooleanExtra("yuri.glassMotion", true));
        GlassMenuMorph.setEnabled(motion);
        nsh.setParams(Map.of("draftStorage", true, "nativeSwitch", true, "runtimeReload", true,
                "androidGlass", glass != null, "glassMotion", motion, "headerBlur", AndroidGlass.supportsHeaderBlur(glass),
                "glassSlider", motion && AndroidGlass.supportsSlider(glass, nsh),
                "glassFusion", origin && motion && VivoFusionBar.install(nsh),
                "menuMorph", motion && AndroidGlass.supportsMenuMorph(glass, nsh)));
        nsh.handle("deepLink.ready", (input, reply) -> {
            reply.resolve(true);
            main.post(() -> {
                deepLinkInbox.markReady();
                deliverLinkIfReady();
            });
        });
        nsh.handle("runtime.reload", (input, reply) -> {
            if (reloading || runtimeFailure != null || isFinishing() || isDestroyed()) {
                reply.reject("reload_unavailable");
                return;
            }
            reloading = true;
            reply.resolve(true);
            // Unwind the JS-to-native call before tearing down NshView and recreating the Activity.
            main.post(() -> {
                if (isFinishing() || isDestroyed()) return;
                visible = false;
                deepLinkInbox.setVisible(false);
                deepLinkInbox.clearLogin();
                main.removeCallbacks(settleGlass);
                if (!deepLinkInbox.hasPendingLink() && getIntent() != null) setIntent(new Intent(getIntent()).setData(null));
                recreate();
            });
        });
        handlers = new NativeHandlers(this, nsh);
        try {
            SwarmNetworkBridge.BuiltInProfile builtInProfile = loadBundledTandemProfile();
            swarmBridge = new SwarmNetworkBridge(getFilesDir(), builtInProfile);
            swarmBridge.install(nsh);
            swarmBridge.setForeground(true);
            runtime = new RuntimeBridge(this, new ConnectionStore(this));
            runtime.install(nsh);
            runtime.setForeground(true);
            handlers.install(runtime, runtime);
            handlers.wireSwarmRemoteDesktop(swarmBridge);
        } catch (Exception error) {
            Log.w(TAG, "runtime unavailable", error);
            handlers.install(null, null);
            showFailure();
        }
        if (!loadApplicationBundle()) showFailure();
        receive(getIntent());
    }

    @SuppressWarnings("deprecation")
    private void configureLaunchWindow() {
        Window window = getWindow();
        // NSH consumes the insets itself. On older Android versions opt into the same
        // full-window coordinate space the system splash and Android 15 already use.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                window.setDecorFitsSystemWindows(false);
            } else {
                View decor = window.getDecorView();
                decor.setSystemUiVisibility(decor.getSystemUiVisibility()
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Hand off the centered mark on the first app frame without shifting the window.
            getSplashScreen().setOnExitAnimationListener(SplashScreenView::remove);
        }
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
    }

    private void retainPickerPresentation() {
        try {
            NshView.class.getMethod("setHostPresentation", java.util.function.BooleanSupplier.class)
                    .invoke(nsh, (java.util.function.BooleanSupplier) () -> ForegroundHold.held() || pickerReturning || (visible && ForegroundHold.windowHeld()));
        } catch (ReflectiveOperationException error) {
            Log.w(TAG, "System picker lifecycle requires the Yuri Android SDK", error);
        }
    }

    private boolean loadApplicationBundle() {
        // NSH 0.11+ natively reads nsh/assets/nsh-updater.json and runs downloaded OTA packages on trial.
        return nsh.loadAssetBundle("nsh");
    }

    @Override
    public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (nsh != null) applyTextDensity(configuration);
        if (handlers != null) handlers.onConfigurationChanged();
        scheduleDisplayModeUpdate();
    }

    @Override
    public void onMultiWindowModeChanged(boolean inMultiWindowMode, Configuration configuration) {
        super.onMultiWindowModeChanged(inMultiWindowMode, configuration);
        scheduleDisplayModeUpdate();
    }

    @Override
    public void onPictureInPictureModeChanged(boolean inPictureInPictureMode, Configuration configuration) {
        super.onPictureInPictureModeChanged(inPictureInPictureMode, configuration);
        scheduleDisplayModeUpdate();
    }

    private void scheduleDisplayModeUpdate() {
        if (!displayVoting) return;
        main.removeCallbacks(updateDisplayMode);
        main.post(updateDisplayMode);
    }

    private void voteForDisplayMode() {
        if (!displayVoting) return;
        Display display = getWindow().getDecorView().getDisplay();
        boolean multiWindow = isInMultiWindowMode();
        boolean pictureInPicture = isInPictureInPictureMode();
        if (display == null || multiWindow || pictureInPicture) {
            setDisplayMode(0);
            return;
        }
        Display.Mode current = display.getMode();
        Display.Mode[] supported = display.getSupportedModes();
        DisplayModePolicy.Mode[] candidates = new DisplayModePolicy.Mode[supported.length];
        for (int i = 0; i < supported.length; i++) {
            Display.Mode mode = supported[i];
            candidates[i] = new DisplayModePolicy.Mode(mode.getModeId(), mode.getPhysicalWidth(),
                mode.getPhysicalHeight(), mode.getRefreshRate());
        }
        setDisplayMode(DisplayModePolicy.selectPreferredModeId(current.getPhysicalWidth(), current.getPhysicalHeight(),
            candidates, multiWindow, pictureInPicture));
    }

    private void setDisplayMode(int modeId) {
        Window window = getWindow();
        WindowManager.LayoutParams attributes = window.getAttributes();
        if (attributes.preferredDisplayModeId == modeId) return;
        attributes.preferredDisplayModeId = modeId;
        window.setAttributes(attributes);
    }

    private void applyTextDensity(Configuration configuration) {
        // Compose the local baseline with the device preference. Host typography is resolved in TSX.
        nsh.setFontScale(configuration.fontScale * TEXT_DENSITY);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        NotificationBridge.receiveTap(intent);
        receive(intent);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (handlers == null || !handlers.onRequestPermissionsResult(requestCode, permissions, grantResults)) {
            super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        displayVoting = true;
        getWindow().getDecorView().addOnAttachStateChangeListener(displayAttachListener);
        displayManager = getSystemService(DisplayManager.class);
        if (displayManager != null) displayManager.registerDisplayListener(displayListener, main);
        scheduleDisplayModeUpdate();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (runtimeFailure != null) return;
        visible = true;
        deepLinkInbox.setVisible(true);
        if (handlers != null) handlers.setForeground(true);
        if (runtime != null) {
            runtime.setForeground(true);
            runtime.retryAuthorizationRetirements();
        }
        if (swarmBridge != null) swarmBridge.setForeground(true);
        deliverLinkIfReady();
    }

    @Override
    protected void onPause() {
        visible = false;
        deepLinkInbox.setVisible(false);
        pickerReturning = false;
        main.removeCallbacks(settleGlass);
        publishGlassScroll(false);
        if (!ForegroundHold.held()) {
            if (handlers != null) handlers.setForeground(false);
            if (runtime != null) runtime.setForeground(false);
            if (swarmBridge != null) swarmBridge.setForeground(false);
        }
        super.onPause();
    }

    @Override
    protected void onStop() {
        displayVoting = false;
        getWindow().getDecorView().removeOnAttachStateChangeListener(displayAttachListener);
        if (displayManager != null) displayManager.unregisterDisplayListener(displayListener);
        displayManager = null;
        main.removeCallbacks(updateDisplayMode);
        setDisplayMode(0);
        QrScanner.cancel(this);
        super.onStop();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        boolean returningFromPicker = ForegroundHold.held() && !hasWindowFocus();
        if (handlers != null && handlers.onActivityResult(requestCode, resultCode, data)) {
            // The result can arrive before onResume and before the window regains focus.
            pickerReturning |= returningFromPicker;
        } else {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) pickerReturning = false;
    }

    @Override
    protected void onDestroy() {
        deepLinkInbox.clearLogin();
        if (runtimeFailure != null) runtimeFailure.dismiss();
        if (nsh != null) nsh.getViewTreeObserver().removeOnScrollChangedListener(scrollListener);
        if (handlers != null) handlers.shutdown();
        if (swarmBridge != null) swarmBridge.shutdown();
        if (runtime != null) runtime.shutdown();
        if (nsh != null) nsh.destroy();
        super.onDestroy();
    }

    private void onGlassScroll() {
        if (!visible) return;
        lastScroll = SystemClock.uptimeMillis();
        if (scrolling) return;
        publishGlassScroll(true);
        main.postDelayed(settleGlass, SCROLL_SETTLE_MS);
    }

    private void settleGlass() {
        long remaining = lastScroll + SCROLL_SETTLE_MS - SystemClock.uptimeMillis();
        if (remaining > 0) main.postDelayed(settleGlass, remaining);
        else publishGlassScroll(false);
    }

    private void publishGlassScroll(boolean value) {
        if (scrolling == value || nsh == null) return;
        scrolling = value;
        nsh.send("appearance.glassScroll", value);
    }

    private void showFailure() {
        showFailure(null);
    }

    private void showFailure(String message) {
        if (message != null && !message.isEmpty()) {
            Log.e(TAG, "runtime failure: " + message);
        }
        main.post(() -> {
            if (runtimeFailure != null || isFinishing() || isDestroyed()) return;
            visible = false;
            deepLinkInbox.setVisible(false);
            deepLinkInbox.clearLogin();
            main.removeCallbacks(settleGlass);
            if (handlers != null) handlers.setForeground(false);
            if (runtime != null) runtime.setForeground(false);
            String[] copy = runtimeFailureLabels();
            runtimeFailure = new AlertDialog.Builder(this)
                .setTitle(copy[0])
                .setCancelable(false)
                .setPositiveButton(copy[1], (dialog, which) -> {
                    // A handled launch URL must not be delivered again on Activity recreation.
                    if (!deepLinkInbox.hasPendingLink() && getIntent() != null) setIntent(new Intent(getIntent()).setData(null));
                    recreate();
                })
                .show();
        });
    }

    private SwarmNetworkBridge.BuiltInProfile loadBundledTandemProfile() {
        try (InputStream bytes = getAssets().open("TandemBuildProfile.json")) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[1024];
            for (int count; (count = bytes.read(chunk)) != -1; ) buffer.write(chunk, 0, count);
            return SwarmNetworkBridge.parseBuiltInProfileJson(new String(buffer.toByteArray(), StandardCharsets.UTF_8));
        } catch (Exception missingProfile) {
            return null;
        }
    }

    private String[] runtimeFailureLabels() {
        Locale locale = getResources().getConfiguration().getLocales().get(0);
        String language = locale.getLanguage();
        if ("zh".equals(language)) {
            language = "Hant".equals(locale.getScript()) || Set.of("TW", "HK", "MO").contains(locale.getCountry()) ? "zh-Hant" : "zh-Hans";
        } else if ("pt".equals(language)) {
            language = "pt-BR";
        }
        try (InputStream bytes = getAssets().open("RuntimeRecovery.json")) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[1024];
            for (int count; (count = bytes.read(chunk)) != -1; ) buffer.write(chunk, 0, count);
            JSONObject copy = new JSONObject(new String(buffer.toByteArray(), StandardCharsets.UTF_8));
            JSONArray labels = copy.optJSONArray(language);
            if (labels == null) labels = copy.getJSONArray("en");
            return new String[] { labels.getString(0), labels.getString(1) };
        } catch (Exception missingCopy) {
            return new String[] { "Yuri encountered an error", "Reload Yuri" };
        }
    }

    /** External Yuri links are buffered in memory until visible and ready; legacy connect is rejected. */
    private void receive(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) return;
        Uri url = intent.getData();
        String scheme = url.getScheme();
        if (scheme == null || !Set.of("yuri", "openchamber", "openchambery").contains(scheme.toLowerCase(Locale.ROOT))
            || url.toString().length() > 16384) {
            return;
        }
        if (!deepLinkInbox.receive(url.toString())) return;
        deliverLinkIfReady();
    }

    private void deliverLinkIfReady() {
        if (isFinishing() || isDestroyed() || nsh == null) return;
        String link = deepLinkInbox.takeReady();
        if (link == null) return;
        // Clear launch URI immediately so Activity recreation or reload never replays a login ticket.
        if (getIntent() != null && getIntent().getData() != null) {
            setIntent(new Intent(getIntent()).setData(null));
        }
        nsh.send("navigation.link", Map.of("url", link));
    }
}
