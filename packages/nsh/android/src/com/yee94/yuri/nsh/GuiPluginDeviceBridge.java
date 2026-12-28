package com.yee94.yuri.nsh;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Port of iOS `GuiPluginDeviceBridge` and its policy.
 *
 * Android counterparts: `ACTION_VIEW` intents, `ClipboardManager`, `Toast`, and
 * the system document picker for text and PDF exports. PNG long images go to
 * the gallery on Android 10+, with the document picker as the Android 9 fallback.
 */
final class GuiPluginDeviceBridge {
    static final String INVALID = "GUI_PLUGIN_INVALID_INPUT";
    static final String UNSUPPORTED = "GUI_PLUGIN_UNSUPPORTED";
    static final String ABORTED = "GUI_PLUGIN_ABORTED";
    static final String UNAVAILABLE = "GUI_PLUGIN_UNAVAILABLE";
    static final String BUSY = "EXPORT_BUSY";
    static final String SAVE_FAILED = "EXPORT_SAVE_FAILED";

    static final int SAVE_LIMIT = 32 * 1024 * 1024;

    interface Current { boolean current(); }

    interface Progress { void event(Map<String, Object> value); }

    private final Activity activity;
    private final android.webkit.WebView preview;
    private final Current current;
    private final Progress progress;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String, Toast> toasts = new LinkedHashMap<>();
    private final Map<String, String> keys = new LinkedHashMap<>();
    private final List<String> order = new ArrayList<>();
    private final Map<String, Runnable> timers = new LinkedHashMap<>();
    private volatile boolean stopped = false;
    private volatile YuriViewExportRenderer renderer;
    private final AtomicBoolean saving = new AtomicBoolean();

    GuiPluginDeviceBridge(Activity activity, android.webkit.WebView preview, Current current, Progress progress) {
        this.activity = activity;
        this.preview = preview;
        this.current = current;
        this.progress = progress == null ? value -> { } : progress;
    }

    private void check() throws ResourceFailure {
        if (stopped || !current.current() || activity.isFinishing()) throw new ResourceFailure(ABORTED);
    }

    // ------------------------------------------------------------------ policy

    static String filename(Object value) throws ResourceFailure {
        String name = ResourceJson.text(value);
        if (name == null || name.trim().isEmpty() || ResourceWebPreviewScope.utf8Length(name) > 240
                || name.equals(".") || name.equals("..") || name.contains("/") || name.contains("\\")
                || RuntimeHostText.hasControl(name)) throw new ResourceFailure(INVALID);
        return name;
    }

    static String external(Object value) throws ResourceFailure {
        String url = ResourceJson.text(value);
        if (url == null || ResourceWebPreviewScope.utf8Length(url) > 8192) throw new ResourceFailure(INVALID);
        for (int index = 0; index < url.length(); index++) {
            char character = url.charAt(index);
            if (character <= 32 || character == 127) throw new ResourceFailure(INVALID);
        }
        if (url.contains("\\")) throw new ResourceFailure(INVALID);
        ResourceWebPreviewScope.UrlParts parts = ResourceWebPreviewScope.UrlParts.parse(url);
        if (parts == null || !(parts.scheme.equals("http") || parts.scheme.equals("https") || parts.scheme.equals("mailto"))
                || parts.userInfo != null) throw new ResourceFailure(INVALID);
        String host = parts.host == null ? "" : parts.host.toLowerCase(java.util.Locale.ROOT);
        // Host-local links belong to the scoped resource resolver, never the system browser.
        if (host.equals("localhost") || host.equals("127.0.0.1") || host.equals("0.0.0.0")
                || host.equals("::1") || host.equals("[::1]")) throw new ResourceFailure(UNSUPPORTED);
        if (!parts.scheme.equals("mailto") && host.isEmpty()) throw new ResourceFailure(INVALID);
        return url;
    }

    static String text(Object value, int limit) throws ResourceFailure {
        String text = ResourceJson.text(value);
        if (text == null || ResourceWebPreviewScope.utf8Length(text) > limit) throw new ResourceFailure(INVALID);
        return text;
    }

    static String text(Object value) throws ResourceFailure { return text(value, SAVE_LIMIT); }

    static final class ToastModel {
        final String text;
        final double seconds;
        final boolean persistent;

        ToastModel(String text, double seconds, boolean persistent) {
            this.text = text;
            this.seconds = seconds;
            this.persistent = persistent;
        }
    }

    static ToastModel toast(Map<String, Object> input) throws ResourceFailure {
        if (input.containsKey("icon") || input.containsKey("actions")) throw new ResourceFailure(UNSUPPORTED);
        Set<String> allowed = new HashSet<>(java.util.Arrays.asList("title", "description", "variant", "duration", "persistent"));
        if (!allowed.containsAll(input.keySet())) throw new ResourceFailure(INVALID);
        String title = ResourceJson.text(input.get("title"));
        if (title == null || ResourceWebPreviewScope.utf8Length(title) > 16384) throw new ResourceFailure(INVALID);
        Object description = input.get("description");
        if (description != null && !(description instanceof String)) throw new ResourceFailure(INVALID);
        Object variant = input.get("variant");
        if (variant != null && !(variant instanceof String)) throw new ResourceFailure(INVALID);
        String variantValue = variant == null ? "default" : (String) variant;
        if (!java.util.Arrays.asList("default", "success", "error", "loading").contains(variantValue)) throw new ResourceFailure(INVALID);
        Object persistent = input.get("persistent");
        if (persistent != null && !(persistent instanceof Boolean)) throw new ResourceFailure(INVALID);
        Double duration = input.containsKey("duration") ? ResourceJson.number(input.get("duration")) : 5000d;
        if (duration == null || !Double.isFinite(duration) || duration < 0) throw new ResourceFailure(INVALID);
        String descriptionValue = (String) description;
        if (descriptionValue != null && ResourceWebPreviewScope.utf8Length(descriptionValue) > 16384) throw new ResourceFailure(INVALID);
        return new ToastModel(title + (descriptionValue == null ? "" : "\n" + descriptionValue),
                duration / 1000d, Boolean.TRUE.equals(persistent));
    }

    static String toastIdentity(String owner, Map<String, Object> input) throws ResourceFailure {
        if (owner.isEmpty() || ResourceWebPreviewScope.utf8Length(owner) > 128) throw new ResourceFailure(INVALID);
        ToastModel model = toast(input);
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("owner", owner);
        value.put("title", input.get("title"));
        value.put("description", input.get("description"));
        value.put("duration", model.seconds);
        value.put("persistent", model.persistent);
        value.put("variant", input.get("variant") == null ? "default" : input.get("variant"));
        return ResourceJson.stringify(value, true);
    }

    // -------------------------------------------------------------- synchronous

    Object synchronous(String method, Map<String, Object> input) throws ResourceFailure {
        check();
        if (method.equals("openExternal")) {
            if (!input.keySet().equals(new HashSet<>(java.util.Arrays.asList("url")))) throw new ResourceFailure(INVALID);
            String url = external(input.get("url"));
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            activity.startActivity(intent);
            return true;
        }
        if (method.equals("toast.show")) {
            if (!input.keySet().equals(new HashSet<>(java.util.Arrays.asList("owner", "toast")))) throw new ResourceFailure(INVALID);
            String owner = ResourceJson.text(input.get("owner"));
            Map<String, Object> toast = ResourceJson.object(input.get("toast"));
            if (owner == null || toast == null) throw new ResourceFailure(INVALID);
            ToastModel model = toast(toast);
            String key = toastIdentity(owner, toast);
            String existing = keys.get(key);
            if (existing == null && toasts.size() >= 32) throw new ResourceFailure(UNAVAILABLE);
            String id = existing == null ? UUID.randomUUID().toString() : existing;
            if (existing == null) {
                Toast created = Toast.makeText(activity, model.text, Toast.LENGTH_LONG);
                toasts.put(id, created);
                keys.put(key, id);
                order.add(id);
                reflow();
                created.show();
            }
            Runnable previous = timers.remove(id);
            if (previous != null) main.removeCallbacks(previous);
            if (!model.persistent) {
                Runnable dismiss = () -> dismissToast(id);
                timers.put(id, dismiss);
                main.postDelayed(dismiss, Math.min((long) (model.seconds * 1000), Integer.MAX_VALUE));
            }
            return id;
        }
        if (method.equals("toast.dismiss")) {
            if (!input.keySet().equals(new HashSet<>(java.util.Arrays.asList("id")))) throw new ResourceFailure(INVALID);
            String id = ResourceJson.text(input.get("id"));
            if (id == null) throw new ResourceFailure(INVALID);
            dismissToast(id);
            return true;
        }
        throw new ResourceFailure(UNSUPPORTED);
    }

    private void reflow() {
        Set<String> visible = new HashSet<>(order.subList(Math.max(0, order.size() - 3), order.size()));
        for (Map.Entry<String, Toast> entry : new ArrayList<>(toasts.entrySet())) {
            if (!visible.contains(entry.getKey())) dismissToast(entry.getKey());
        }
    }

    private void dismissToast(String id) {
        Runnable timer = timers.remove(id);
        if (timer != null) main.removeCallbacks(timer);
        Toast toast = toasts.remove(id);
        if (toast != null) toast.cancel();
        keys.values().removeIf(id::equals);
        order.remove(id);
    }

    // ------------------------------------------------------------------ requests

    Object request(String method, Map<String, Object> input) throws Exception {
        check();
        if (method.equals("capabilities")) {
            return exportCapabilities();
        }
        if (method.equals("cancel")) {
            YuriViewExportRenderer active = renderer;
            if (active != null && active.taskId().equals(ResourceJson.text(input.get("taskId")))) {
                active.cancel();
                closePicker(active);
            }
            return status("cancelled");
        }
        if (method.equals("copy")) {
            if (!input.keySet().equals(new HashSet<>(java.util.Arrays.asList("text")))) throw new ResourceFailure(INVALID);
            String text = text(input.get("text"));
            check();
            ClipboardManager clipboard = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
            clipboard.setPrimaryClip(ClipData.newPlainText("text", text));
            return true;
        }
        boolean textSave = method.equals("save");
        boolean pdf = method.equals("exportPDF");
        if (!textSave && !pdf && !method.equals("exportLongImage")) throw new ResourceFailure(UNSUPPORTED);
        if (!saving.compareAndSet(false, true)) throw new ResourceFailure(BUSY);
        File folder = new File(activity.getCacheDir(), "gui-device-" + UUID.randomUUID());
        try {
            if (!folder.mkdirs() && !folder.isDirectory()) throw new ResourceFailure(SAVE_FAILED);
            if (textSave) return saveText(input, folder);
            YuriViewExportRenderer.Request export = new YuriViewExportRenderer.Request(input, pdf);
            YuriViewExportRenderer created = new YuriViewExportRenderer(export, folder, (stage, completed, total) -> {
                if (stopped) return;
                Map<String, Object> event = event(export.taskId, stage);
                if (completed != null) event.put("completed", completed);
                if (total != null) event.put("total", total);
                progress.event(event);
            });
            renderer = created;
            checkSave(created);
            File file = created.render(activity, preview);
            checkSave(created);
            progress.event(event(export.taskId, "saving"));
            if (!pdf && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                saveGallery(file, created);
                return status("saved");
            }
            Uri target = picker(export.filename, pdf ? "application/pdf" : "image/png", created);
            if (target == null) return status("cancelled");
            saveDocument(file, target, created);
            return status("saved");
        } finally {
            renderer = null;
            ResourceBridge.deleteTree(folder);
            saving.set(false);
        }
    }

    static Map<String, Object> exportCapabilities() {
        return Map.of("version", 1, "exportPDF", true, "exportLongImage", true, "livePreview", true,
                "limits", YuriViewExportRenderer.Request.limits());
    }

    private boolean saveText(Map<String, Object> input, File folder) throws Exception {
        if (!input.keySet().equals(Set.of("name", "content"))) throw new ResourceFailure(INVALID);
        String name = filename(input.get("name"));
        String content = text(input.get("content"));
        File file = new File(folder, name);
        try (FileOutputStream output = new FileOutputStream(file)) {
            output.write(content.getBytes(StandardCharsets.UTF_8));
            output.getFD().sync();
        } catch (IOException failure) {
            throw new ResourceFailure(SAVE_FAILED);
        }
        Uri target = picker(name, "application/octet-stream", null);
        if (target == null) return false;
        saveDocument(file, target, null);
        return true;
    }

    private static Map<String, Object> status(String value) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("status", value);
        return result;
    }

    private static Map<String, Object> event(String taskId, String stage) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("taskId", taskId);
        result.put("stage", stage);
        return result;
    }

    private Uri picker(String name, String mime, YuriViewExportRenderer export) throws Exception {
        DocumentTarget target = new DocumentTarget(this, export);
        main.post(() -> {
            try {
                checkSave(export);
                if (DocumentTarget.pending != null) throw new ResourceFailure(BUSY);
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(mime);
                intent.putExtra(Intent.EXTRA_TITLE, name);
                intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                DocumentTarget.pending = target;
                target.hold = new ForegroundHold.Token();
                activity.startActivityForResult(intent, DocumentTarget.REQUEST_CODE);
            } catch (Exception failure) {
                target.release();
                target.result.completeExceptionally(failure instanceof RuntimeException ? new ResourceFailure(SAVE_FAILED) : failure);
            }
        });
        try {
            return target.result.join();
        } catch (CompletionException failure) {
            throw ResourceWebPreviewScope.asException(ResourceWebPreviewScope.unwrap(failure));
        }
    }

    private void closePicker(YuriViewExportRenderer export) {
        main.post(() -> {
            DocumentTarget target = DocumentTarget.pending;
            if (target == null || target.bridge != this || (export != null && target.export != export)) return;
            target.result.complete(null);
            try { activity.finishActivity(DocumentTarget.REQUEST_CODE); }
            catch (RuntimeException failure) { target.release(); }
            if (activity.isFinishing() || activity.isDestroyed()) target.release();
        });
    }

    private void checkSave(YuriViewExportRenderer export) throws Exception {
        if (export != null) export.checkCancelled();
        check();
    }

    private void saveDocument(File file, Uri target, YuriViewExportRenderer export) throws Exception {
        if (!"content".equals(target.getScheme())) throw new ResourceFailure(SAVE_FAILED);
        try {
            copyTo(file, target, export);
        } catch (Exception failure) {
            deleteDestination(target);
            throw failure;
        }
    }

    private void saveGallery(File file, YuriViewExportRenderer export) throws Exception {
        ContentValues values = new ContentValues();
        values.put(MediaStore.Images.Media.DISPLAY_NAME, file.getName());
        values.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
        values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Yuri");
        values.put(MediaStore.Images.Media.IS_PENDING, 1);
        var resolver = activity.getContentResolver();
        Uri target;
        try { target = resolver.insert(MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values); }
        catch (RuntimeException failure) { throw new ResourceFailure(SAVE_FAILED); }
        if (target == null) throw new ResourceFailure(SAVE_FAILED);
        try {
            copyTo(file, target, export);
            checkSave(export);
            ContentValues done = new ContentValues();
            done.put(MediaStore.Images.Media.IS_PENDING, 0);
            if (resolver.update(target, done, null, null) != 1) throw new ResourceFailure(SAVE_FAILED);
        } catch (Exception failure) {
            deleteDestination(target);
            if (failure instanceof RuntimeException) throw new ResourceFailure(SAVE_FAILED);
            throw failure;
        }
    }

    private void deleteDestination(Uri target) {
        try { activity.getContentResolver().delete(target, null, null); }
        catch (RuntimeException ignored) { /* Keep the original save result. */ }
    }

    private void copyTo(File file, Uri target, YuriViewExportRenderer export) throws Exception {
        checkSave(export);
        try (var input = new java.io.FileInputStream(file);
                var output = activity.getContentResolver().openOutputStream(target, "wt")) {
            if (output == null) throw new ResourceFailure(SAVE_FAILED);
            byte[] buffer = new byte[64 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) {
                checkSave(export);
                output.write(buffer, 0, count);
            }
            output.flush();
        } catch (IOException | RuntimeException failure) {
            throw new ResourceFailure(SAVE_FAILED);
        }
        checkSave(export);
    }

    void stop() {
        stopped = true;
        for (String id : new ArrayList<>(toasts.keySet())) dismissToast(id);
        YuriViewExportRenderer active = renderer;
        if (active != null) active.cancel();
        closePicker(null);
    }

    /** Reply envelope shared by the prompt and message channels. */
    static Map<String, Object> reply(boolean ok, Object value, String code) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("ok", ok);
        if (ok) result.put("value", value);
        else {
            Map<String, Object> error = new LinkedHashMap<>();
            error.put("code", code == null ? "GUI_PLUGIN_FAILED" : code);
            result.put("error", error);
        }
        return result;
    }

    /** System document picker result, routed back by MainActivity.onActivityResult. */
    static final class DocumentTarget {
        static final int REQUEST_CODE = 0x5953;
        static DocumentTarget pending;
        final CompletableFuture<Uri> result = new CompletableFuture<>();
        final GuiPluginDeviceBridge bridge;
        final YuriViewExportRenderer export;
        ForegroundHold.Token hold;

        DocumentTarget(GuiPluginDeviceBridge bridge, YuriViewExportRenderer export) {
            this.bridge = bridge;
            this.export = export;
        }

        void release() {
            if (pending == this) pending = null;
            if (hold != null) { hold.release(); hold = null; }
        }

        static boolean deliver(int requestCode, Uri uri) {
            if (requestCode != REQUEST_CODE) return false;
            DocumentTarget target = pending;
            if (target != null) {
                target.release();
                if (!target.result.complete(uri) && uri != null && "content".equals(uri.getScheme())) {
                    CompletableFuture.runAsync(() -> target.bridge.deleteDestination(uri));
                }
            }
            return true;
        }
    }
}
