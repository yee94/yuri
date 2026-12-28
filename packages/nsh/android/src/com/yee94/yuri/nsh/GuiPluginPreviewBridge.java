package com.yee94.yuri.nsh;

import android.app.Activity;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.ContextThemeWrapper;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.longbridge.nsh.NshComponent;
import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import java.util.function.Predicate;

/**
 * Port of iOS `GuiPluginPreviewBridge` (with `GuiPluginPreviewScope`, intent,
 * assets, storage, context and the ownership gate).
 *
 * The entry document gets a native message port targeted to its exact WebView
 * origin. A promise shim adapts it to the shared browser bundle. Storage/device prompts use
 * `onJsPrompt` exactly where iOS uses `runJavaScriptTextInputPanelWithPrompt`.
 *
 * The lossless pull lane (`openGui` / `chunk`) is not wired on Android yet: only
 * the buffered `readGui` lane is offered, and an `openGui`-only capture reports
 * `unsupported` instead of pretending to stream.
 */
public final class GuiPluginPreviewBridge {
    static final String ENTRY = GuiPluginPreviewScope.ENTRY;
    static final int REPLY_LIMIT = GuiPluginRuntime.REPLY_LIMIT;

    static final class Response {
        final int status;
        final String mime;
        final byte[] data;
        final Map<String, String> headers;

        Response(int status, String mime, byte[] data, Map<String, String> headers) {
            this.status = status;
            this.mime = mime == null ? "" : mime;
            this.data = data == null ? new byte[0] : data;
            this.headers = headers == null ? new LinkedHashMap<>() : headers;
        }
    }

    interface Current { boolean isCurrent(RuntimeHostScope expected); }

    interface AssetRead { Response read(String path, int limit) throws Exception; }

    interface GuiReader { CompletableFuture<Response> read(RuntimeHostScope expected, Request request, int limit); }

    interface CaptureProvider { Capture capture(RuntimeHostScope expectedHost) throws Exception; }
    interface RemoteCaptureProvider { Capture capture(RuntimeHostScope expectedHost, Object target, String directory) throws Exception; }

    static final class Intent {
        enum Kind { FILE, CATALOG, PAGE }

        final String owner;
        final RuntimeHostScope expectedHost;
        final Kind kind;
        final boolean inventoryOnly;
        final String key;
        final boolean explicitKind;
        final String sessionID;
        final String directory;
        final String path;
        final Context context;
        final String inlineOwner;
        final Object remote;

        private Intent(String owner, RuntimeHostScope expectedHost, Kind kind, boolean inventoryOnly, String key,
                boolean explicitKind, String sessionID, String directory, String path, Context context, String inlineOwner, Object remote) {
            this.owner = owner;
            this.expectedHost = expectedHost;
            this.kind = kind;
            this.inventoryOnly = inventoryOnly;
            this.key = key;
            this.explicitKind = explicitKind;
            this.sessionID = sessionID;
            this.directory = directory;
            this.path = path;
            this.context = context;
            this.inlineOwner = inlineOwner;
            this.remote = remote;
        }

        static String[] identity(Object input) throws ResourceFailure {
            Map<String, Object> args = ResourceJson.object(input);
            String owner = args == null ? null : ResourceJson.text(args.get("owner"));
            if (owner == null || owner.isEmpty() || ResourceWebPreviewScope.utf8Length(owner) > 128
                    || !owner.matches("^[a-zA-Z0-9_-]+$")) throw ResourceFailure.invalid();
            return new String[] { null, owner };
        }

        static Intent parse(Object input) throws ResourceFailure {
            Map<String, Object> args = ResourceJson.object(input);
            String owner = identity(input)[1];
            Set<String> fields = new HashSet<>(args.keySet());
            fields.removeAll(Set.of("directory", "expectedHost", "owner", "context", "kind", "remote"));
            boolean explicitKind = args.containsKey("kind");
            String mode = ResourceJson.text(args.getOrDefault("kind", "file"));
            if (mode == null) throw ResourceFailure.invalid();
            String directory = ResourceJson.text(args.get("directory"));
            if (args.containsKey("directory") && (directory == null || !valid(directory))) throw ResourceFailure.invalid();
            Kind kind;
            boolean inventoryOnly = false;
            String path = null, sessionID = null, key = null;
            switch (mode) {
                case "file":
                    kind = Kind.FILE;
                    path = ResourceJson.text(args.get("path"));
                    if (directory == null || path == null || !valid(path) || !Set.of("path", "sessionId", "inlineOwner").containsAll(fields)) {
                        throw ResourceFailure.invalid();
                    }
                    if (args.containsKey("sessionId")) {
                        sessionID = ResourceJson.text(args.get("sessionId"));
                        if (sessionID == null || sessionID.isEmpty() || sessionID.length() > 1024 || RuntimeHostText.hasControl(sessionID)) {
                            throw ResourceFailure.invalid();
                        }
                    }
                    break;
                case "catalog":
                    kind = Kind.CATALOG;
                    if (!fields.equals(Set.of("inventoryOnly")) || !(args.get("inventoryOnly") instanceof Boolean)) {
                        throw ResourceFailure.invalid();
                    }
                    inventoryOnly = Boolean.TRUE.equals(args.get("inventoryOnly"));
                    break;
                case "page":
                    kind = Kind.PAGE;
                    if (!fields.equals(Set.of("key"))) throw ResourceFailure.invalid();
                    key = ResourceJson.text(args.get("key"));
                    appPluginId(key);
                    break;
                default:
                    throw ResourceFailure.invalid();
                }
            RuntimeHostScope expected = ResourceBridge.scope(args.get("expectedHost"));
            Context context = args.containsKey("context") ? Context.parse(args.get("context"), expected) : null;
            String inlineOwner = ResourceJson.text(args.get("inlineOwner"));
            if (args.containsKey("inlineOwner") && (inlineOwner == null || !inlineOwner.matches("[a-zA-Z0-9_-]{1,128}"))) throw ResourceFailure.invalid();
            Object remote = args.get("remote");
            if (args.containsKey("remote") && (kind != Kind.FILE || ResourceJson.object(remote) == null)) throw ResourceFailure.invalid();
            return new Intent(owner, expected, kind, inventoryOnly, key, explicitKind, sessionID, directory, path, context, inlineOwner, remote);
        }

        private static boolean valid(String value) {
            if (value.isEmpty() || ResourceWebPreviewScope.utf8Length(value) > 8192 || RuntimeHostText.hasControl(value)) return false;
            if (!value.matches("(?i)^[a-z][a-z0-9+.-]*:.*")) return true;
            return value.toLowerCase(java.util.Locale.ROOT).startsWith("file:") || value.matches("(?i)^[a-z]:[/\\\\].*");
        }

        Map<String, Object> json() {
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("expectedHost", expectedHost.publicValue());
            value.put("owner", owner);
            if (directory != null) value.put("directory", directory);
            if (explicitKind) value.put("kind", kind.name().toLowerCase(java.util.Locale.ROOT));
            if (kind == Kind.FILE) value.put("path", path);
            if (kind == Kind.CATALOG) value.put("inventoryOnly", inventoryOnly);
            if (kind == Kind.PAGE) value.put("key", key);
            if (sessionID != null) value.put("sessionId", sessionID);
            return value;
        }
    }

    private static String appPluginId(String key) throws ResourceFailure {
        if (key == null || key.length() > 8192) throw ResourceFailure.invalid();
        List<Object> pair = ResourceJson.array(ResourceJson.parse(key));
        if (pair == null || pair.size() != 2 || !ResourceJson.stringify(pair, false).equals(key)) throw ResourceFailure.invalid();
        String plugin = ResourceJson.text(pair.get(0)), page = ResourceJson.text(pair.get(1));
        if (plugin == null || plugin.isEmpty() || plugin.length() > 1024 || RuntimeHostText.hasControl(plugin)
                || page == null || page.length() > 128 || page.matches("[\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]*")) {
            throw ResourceFailure.invalid();
        }
        return plugin;
    }

    static Map<String, Object> readCatalog(Map<String, Object> args, Intent intent) throws ResourceFailure {
        List<Object> apps = ResourceJson.array(args.get("apps"));
        Long count = ResourceJson.integer(args.get("enabledPluginCount"), 0, 9_007_199_254_740_991L);
        Set<String> keySet = new HashSet<>(args.keySet());
        keySet.remove("providerIcons");
        boolean validKeys = keySet.equals(Set.of("name", "expectedHost", "apps", "enabledPluginCount"))
                || keySet.equals(Set.of("name", "expectedHost", "apps", "enabledPluginCount", "fileExtensions"));
        if (intent.kind != Intent.Kind.CATALOG || !validKeys
                || !"catalog".equals(args.get("name")) || !intent.expectedHost.equals(ResourceBridge.scope(args.get("expectedHost")))
                || apps == null || count == null || intent.inventoryOnly && !apps.isEmpty()) throw ResourceFailure.invalid();
        Set<String> keys = new HashSet<>(), plugins = new HashSet<>();
        for (Object item : apps) {
            Map<String, Object> app = ResourceJson.object(item);
            if (app == null || !(app.keySet().equals(Set.of("key", "pluginId", "title"))
                    || app.keySet().equals(Set.of("key", "pluginId", "title", "icon")))
                    || !(app.get("title") instanceof String) || app.containsKey("icon") && !(app.get("icon") instanceof String)) {
                throw ResourceFailure.invalid();
            }
            String key = ResourceJson.text(app.get("key"));
            String plugin = appPluginId(key);
            if (!plugin.equals(app.get("pluginId")) || !keys.add(key)) throw ResourceFailure.invalid();
            plugins.add(plugin);
        }
        if (plugins.size() > count) throw ResourceFailure.invalid();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("apps", apps);
        result.put("enabledPluginCount", count);
        if (args.containsKey("providerIcons")) {
            List<Object> icons = ResourceJson.array(args.get("providerIcons"));
            if (intent.inventoryOnly || count == 0 || icons == null || icons.size() > 64) throw ResourceFailure.invalid();
            int bytes = 0;
            for (Object item : icons) {
                Map<String, Object> icon = ResourceJson.object(item);
                if (icon == null || !icon.keySet().equals(Set.of("providerID", "dark", "light"))) throw ResourceFailure.invalid();
                for (Object field : icon.values()) {
                    if (!(field instanceof String) || (bytes += ((String) field).length()) > 384 * 1024) throw ResourceFailure.invalid();
                }
            }
            result.put("providerIcons", icons);
        }
        if (args.containsKey("fileExtensions")) {
            List<Object> rawExtensions = ResourceJson.array(args.get("fileExtensions"));
            if (rawExtensions == null || rawExtensions.size() > 512
                    || intent.inventoryOnly && !rawExtensions.isEmpty()
                    || !rawExtensions.isEmpty() && count == 0) throw ResourceFailure.invalid();
            Set<String> seenExt = new HashSet<>();
            List<String> extensions = new ArrayList<>(rawExtensions.size());
            for (Object item : rawExtensions) {
                String ext = ResourceJson.text(item);
                if (ext == null || ext.length() > 128
                        || !ext.matches("^[a-z0-9][a-z0-9_+-]{0,63}(\\.[a-z0-9][a-z0-9_+-]{0,63})*$")
                        || !seenExt.add(ext)) throw ResourceFailure.invalid();
                extensions.add(ext);
            }
            result.put("fileExtensions", extensions);
        }
        return result;
    }

    static final class Labels {
        final String loading, failed, back, close, retry;
        String source, preview;

        Labels(String loading, String failed, String back, String close, String retry, String source, String preview) {
            this.loading = loading;
            this.failed = failed;
            this.back = back;
            this.close = close;
            this.retry = retry;
            this.source = source;
            this.preview = preview;
        }
    }

    static final class Bootstrap {
        final String runtimeKey, locale, mode, themeCSS, preferenceKey;

        Bootstrap(String runtimeKey, String locale, String mode, String themeCSS, String preferenceKey) {
            this.runtimeKey = runtimeKey;
            this.locale = locale;
            this.mode = mode;
            this.themeCSS = themeCSS;
            this.preferenceKey = preferenceKey;
        }

        Map<String, Object> json() {
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("runtimeKey", runtimeKey);
            value.put("locale", locale);
            value.put("mode", mode);
            value.put("themeCSS", themeCSS);
            value.put("preferenceKey", preferenceKey);
            return value;
        }
    }

    /** Operation-owner data, independently checked against native admission. */
    static final class Context {
        static final List<String> LOCALES = Arrays.asList("en", "zh-CN", "zh-TW", "ja", "ko", "fr", "es", "pl", "pt-BR", "uk");
        static final Set<String> LABEL_KEYS = new HashSet<>(Arrays.asList(
                "loading", "failed", "back", "close", "retry", "source", "preview"));
        final String runtimeKey, preferenceKey, locale, mode, themeCSS;
        final Labels labels;

        private Context(String runtimeKey, String preferenceKey, String locale, String mode, String themeCSS, Labels labels) {
            this.runtimeKey = runtimeKey;
            this.preferenceKey = preferenceKey;
            this.locale = locale;
            this.mode = mode;
            this.themeCSS = themeCSS;
            this.labels = labels;
        }

        static String runtimeKey(String hostID) { return "nsh:" + hostID; }

        static String preferenceKey(String runtimeKey) {
            String identity = Base64.getUrlEncoder().withoutPadding()
                    .encodeToString(runtimeKey.getBytes(StandardCharsets.UTF_8));
            return "yuri.inst." + identity + ".gui-plugins.disabled";
        }

        static Context parse(Object input, RuntimeHostScope expectedHost) throws ResourceFailure {
            Map<String, Object> args = ResourceJson.object(input);
            if (args == null || !args.keySet().equals(new HashSet<>(Arrays.asList(
                    "runtimeKey", "preferenceKey", "locale", "mode", "themeCSS", "labels")))) throw ResourceFailure.invalid();
            String runtimeKey = ResourceJson.text(args.get("runtimeKey"));
            if (runtimeKey == null || !runtimeKey.equals(runtimeKey(expectedHost.hostID))
                    || ResourceWebPreviewScope.utf8Length(runtimeKey) > 2048) throw ResourceFailure.invalid();
            String preferenceKey = ResourceJson.text(args.get("preferenceKey"));
            if (preferenceKey == null || !preferenceKey.equals(preferenceKey(runtimeKey))) throw ResourceFailure.invalid();
            String locale = ResourceJson.text(args.get("locale"));
            if (locale == null || !LOCALES.contains(locale)) throw ResourceFailure.invalid();
            String mode = ResourceJson.text(args.get("mode"));
            if (mode == null || !(mode.equals("light") || mode.equals("dark"))) throw ResourceFailure.invalid();
            String css = ResourceJson.text(args.get("themeCSS"));
            if (css == null || css.trim().isEmpty() || ResourceWebPreviewScope.utf8Length(css) > 512 * 1024
                    || css.indexOf('\0') >= 0 || css.matches("(?is).*</(script|style)\\b.*")) throw ResourceFailure.invalid();
            Map<String, Object> rawLabels = ResourceJson.object(args.get("labels"));
            if (rawLabels == null || !rawLabels.keySet().equals(LABEL_KEYS)) throw ResourceFailure.invalid();
            Map<String, String> values = new LinkedHashMap<>();
            for (String key : LABEL_KEYS) {
                String value = ResourceJson.text(rawLabels.get(key));
                if (value == null || value.trim().isEmpty() || ResourceWebPreviewScope.utf8Length(value) > 2048
                        || RuntimeHostText.hasControl(value)) throw ResourceFailure.invalid();
                values.put(key, value);
            }
            Labels labels = new Labels(values.get("loading"), values.get("failed"), values.get("back"),
                    values.get("close"), values.get("retry"), values.get("source"), values.get("preview"));
            return new Context(runtimeKey, preferenceKey, locale, mode, css, labels);
        }

        Bootstrap bootstrap() { return new Bootstrap(runtimeKey, locale, mode, themeCSS, preferenceKey); }
    }

    /** Native persistent backend for the official synchronous GUI storage API. */
    static final class Storage {
        private final File file;
        private final String preferenceKey;
        private final String runtimeKey;
        private final Map<String, String> values = new LinkedHashMap<>();

        Storage(File directory, String connectionID) throws Exception {
            this(directory, Context.runtimeKey(connectionID), Context.preferenceKey(Context.runtimeKey(connectionID)));
        }

        Storage(File directory, String runtimeKey, String preferenceKey) throws Exception {
            if (!directory.isAbsolute() || runtimeKey.isEmpty() || preferenceKey.isEmpty()) throw ResourceFailure.invalid();
            if (!directory.isDirectory() && !directory.mkdirs() && !directory.isDirectory()) throw ResourceFailure.invalid();
            String name = Base64.getUrlEncoder().withoutPadding().encodeToString(runtimeKey.getBytes(StandardCharsets.UTF_8));
            this.file = new File(directory, name + ".json");
            this.preferenceKey = preferenceKey;
            this.runtimeKey = runtimeKey;
            if (file.exists()) {
                byte[] data = readAll(file, 4 * 1024 * 1024);
                Map<String, Object> stored = ResourceJson.object(ResourceJson.parse(new String(data, StandardCharsets.UTF_8)));
                if (stored == null) throw ResourceFailure.response();
                for (Map.Entry<String, Object> entry : stored.entrySet()) {
                    String value = ResourceJson.text(entry.getValue());
                    if (value == null) throw ResourceFailure.response();
                    values.put(entry.getKey(), value);
                }
            }
        }

        boolean matches(String runtimeKey, String preferenceKey) {
            return this.runtimeKey.equals(runtimeKey) && this.preferenceKey.equals(preferenceKey);
        }

        synchronized Object transact(Object input) throws Exception {
            Map<String, Object> args = ResourceJson.object(input);
            String method = args == null ? null : ResourceJson.text(args.get("method"));
            if (method == null) throw ResourceFailure.invalid();
            if (method.equals("keys")) {
                List<String> keys = new ArrayList<>(values.keySet());
                java.util.Collections.sort(keys);
                return keys;
            }
            if (method.equals("clear")) {
                commit(new LinkedHashMap<>());
                return true;
            }
            String key = ResourceJson.text(args.get("key"));
            if (key == null) throw ResourceFailure.invalid();
            if (!key.equals(preferenceKey)) {
                String prefix = "yuri.gui-plugin.";
                if (!key.startsWith(prefix)) throw ResourceFailure.invalid();
                Object identity = ResourceJson.parse(key.substring(prefix.length()));
                List<Object> parts = ResourceJson.array(identity);
                if (parts == null || parts.isEmpty() || !runtimeKey.equals(ResourceJson.text(parts.get(0)))) {
                    throw ResourceFailure.invalid();
                }
            }
            if (method.equals("get")) return values.containsKey(key) ? values.get(key) : null;
            Map<String, String> next = new LinkedHashMap<>(values);
            if (method.equals("set")) {
                String value = ResourceJson.text(args.get("value"));
                if (value == null) throw ResourceFailure.invalid();
                next.put(key, value);
            } else if (method.equals("remove")) {
                next.remove(key);
            } else {
                throw ResourceFailure.invalid();
            }
            commit(next);
            return true;
        }

        private void commit(Map<String, String> next) throws Exception {
            byte[] bytes = ResourceJson.stringify(next, true).getBytes(StandardCharsets.UTF_8);
            File temporary = new File(file.getParentFile(), file.getName() + ".tmp");
            try (FileOutputStream output = new FileOutputStream(temporary)) {
                output.write(bytes);
                output.getFD().sync();
            }
            if (!temporary.renameTo(file)) {
                //noinspection ResultOfMethodCallIgnored
                temporary.delete();
                throw ResourceFailure.response();
            }
            values.clear();
            values.putAll(next);
        }
    }

    /**
     * Native Host-scoped cache for GUI plugin bundle code (keyed by runtimeKey + pluginID).
     * Persists only `{ token, code }` — never plugin `options` — and transparently attaches
     * `X-Yuri-Gui-Revision` / materializes `X-Yuri-Gui-Code: cached` replies.
     */
    static final class BundleCodeCache {
        static final class Entry {
            final String token;
            final String code;

            Entry(String token, String code) {
                this.token = token;
                this.code = code;
            }
        }

        private static final int MAX_ENTRIES = 32;
        private static final int MAX_CODE_BYTES = 16 * 1024 * 1024;
        private final File directory;
        private final String runtimeKey;
        private final Map<String, Entry> memory = new LinkedHashMap<>();

        BundleCodeCache(File directory, String hostID) throws Exception {
            if (directory == null || !directory.isAbsolute() || hostID == null || hostID.isEmpty()) {
                throw ResourceFailure.invalid();
            }
            if (!directory.isDirectory() && !directory.mkdirs()) throw ResourceFailure.response();
            this.directory = directory;
            this.runtimeKey = Context.runtimeKey(hostID);
        }

        private static boolean validToken(String value) {
            return value != null && value.matches("^[a-f0-9]{64}$");
        }

        private static String sha256Hex(String input) throws Exception {
            byte[] digest = java.security.MessageDigest.getInstance("SHA-256")
                    .digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder(digest.length * 2);
            for (byte b : digest) out.append(String.format("%02x", b & 0xff));
            return out.toString();
        }

        private File fileFor(String pluginID) throws Exception {
            return new File(directory, sha256Hex(runtimeKey + "\0" + pluginID) + ".json");
        }

        synchronized Entry read(String pluginID) {
            if (pluginID == null || pluginID.isEmpty() || pluginID.length() > 1024) return null;
            Entry hit = memory.get(pluginID);
            if (hit != null) return hit;
            try {
                File file = fileFor(pluginID);
                if (!file.isFile()) return null;
                byte[] data = readAll(file, MAX_CODE_BYTES + 4096);
                Map<String, Object> root = ResourceJson.object(ResourceJson.parse(new String(data, StandardCharsets.UTF_8)));
                if (root == null || !root.keySet().equals(Set.of("token", "code"))) return null;
                String token = ResourceJson.text(root.get("token"));
                String code = ResourceJson.text(root.get("code"));
                if (!validToken(token) || code == null || code.isEmpty()) return null;
                Entry entry = new Entry(token, code);
                if (memory.size() >= MAX_ENTRIES) memory.remove(memory.keySet().iterator().next());
                memory.put(pluginID, entry);
                return entry;
            } catch (Exception ignored) {
                return null;
            }
        }

        synchronized void write(String pluginID, String token, String code) {
            if (pluginID == null || pluginID.isEmpty() || pluginID.length() > 1024
                    || !validToken(token) || code == null || code.isEmpty()
                    || ResourceWebPreviewScope.utf8Length(code) > MAX_CODE_BYTES) return;
            Entry entry = new Entry(token, code);
            if (memory.size() >= MAX_ENTRIES && !memory.containsKey(pluginID)) {
                memory.remove(memory.keySet().iterator().next());
            }
            memory.put(pluginID, entry);
            try {
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("code", code);
                payload.put("token", token);
                byte[] bytes = ResourceJson.stringify(payload, true).getBytes(StandardCharsets.UTF_8);
                File target = fileFor(pluginID);
                File temporary = new File(directory, target.getName() + ".tmp");
                try (FileOutputStream output = new FileOutputStream(temporary)) {
                    output.write(bytes);
                    output.getFD().sync();
                }
                if (!temporary.renameTo(target)) {
                    //noinspection ResultOfMethodCallIgnored
                    temporary.delete();
                }
            } catch (Exception ignored) {
                // Disk persistence is best-effort; memory entry remains authoritative.
            }
        }

        static String pluginID(Request request) {
            if (request == null || !"GET".equals(request.method)) return null;
            int question = request.route.indexOf('?');
            if (question < 0) return null;
            String path = request.route.substring(0, question);
            if (!"/api/plugin/gui".equals(path)) return null;
            String found = null;
            for (ResourceWebPreviewScope.QueryPair pair : ResourceWebPreviewScope.queryPairs(request.route.substring(question + 1))) {
                if ("id".equals(pair.name)) {
                    if (pair.value.isEmpty() || found != null) return null;
                    found = pair.value;
                }
            }
            return found;
        }

        static Request withRevisionHeader(Request request, String token) {
            Map<String, String> headers = new LinkedHashMap<>(request.headers);
            headers.remove("x-yuri-gui-revision");
            if (validToken(token)) headers.put("x-yuri-gui-revision", token);
            return new Request(request.method, request.route, headers, request.body);
        }

        static Response materialize(String pluginID, Entry cached, Response response, BundleCodeCache cache) {
            if (response == null || response.status != 200) return response;
            String codeHeader = response.headers.get("x-yuri-gui-code");
            String token = response.headers.get("x-yuri-gui-revision");
            Map<String, Object> parsed = ResourceJson.object(ResourceJson.parse(new String(response.data, StandardCharsets.UTF_8)));
            if (parsed == null) return "cached".equals(codeHeader) ? null : response;
            boolean isEnvelope = ResourceJson.object(parsed.get("location")) != null && ResourceJson.object(parsed.get("data")) != null;
            Map<String, Object> bundle = isEnvelope ? ResourceJson.object(parsed.get("data")) : parsed;
            if (bundle == null) return "cached".equals(codeHeader) ? null : response;
            String code = ResourceJson.text(bundle.get("code"));
            String revision = ResourceJson.text(bundle.get("revision"));
            Map<String, Object> options = ResourceJson.object(bundle.get("options"));
            if (code == null || revision == null || options == null) {
                return "cached".equals(codeHeader) ? null : response;
            }
            if ("cached".equals(codeHeader)) {
                if (cached == null || !validToken(token) || !token.equals(cached.token) || !code.isEmpty()) return null;
                Map<String, Object> rebuiltBundle = new LinkedHashMap<>(bundle);
                rebuiltBundle.put("code", cached.code);
                Map<String, Object> rebuilt;
                if (isEnvelope) {
                    rebuilt = new LinkedHashMap<>(parsed);
                    rebuilt.put("data", rebuiltBundle);
                } else {
                    rebuilt = rebuiltBundle;
                }
                byte[] data = ResourceJson.stringify(rebuilt, false).getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new LinkedHashMap<>(response.headers);
                headers.put("x-yuri-gui-code", "full");
                String mime = response.mime.isEmpty() ? "application/json; charset=utf-8" : response.mime;
                return new Response(200, mime, data, headers);
            }
            if (validToken(token) && !code.isEmpty() && cache != null) {
                cache.write(pluginID, token, code);
            }
            return response;
        }
    }

    /**
     * Stale-while-revalidate answers for the two GUI bootstrap reads (same contract as iOS
     * `GuiPluginResponseCache`). The inventory projection (only id/features.gui/state.status)
     * persists per Host; full `/api/plugin/gui` responses carry plugin options and stay in memory
     * for this process only. Every served hit is revalidated with the Host in the background.
     */
    static final class ResponseCache {
        private static final long REVALIDATE_AFTER_MS = 30_000L;
        private static final int MAX_INVENTORY_BYTES = 1024 * 1024;
        private final File directory;
        private final Map<String, Response> responses = new HashMap<>();
        private final Map<String, Long> validatedAt = new HashMap<>();
        private final Map<String, Integer> validatedEpoch = new HashMap<>();
        private int refreshEpoch = 0;

        ResponseCache(File directory) throws Exception {
            if (directory == null || !directory.isAbsolute()) throw ResourceFailure.invalid();
            if (!directory.isDirectory() && !directory.mkdirs()) throw ResourceFailure.response();
            this.directory = directory;
        }

        static String key(Request request) {
            if (request == null || !"GET".equals(request.method) || (request.body != null && request.body.length > 0)
                    || request.headers.containsKey("x-opencode-workspace")) return null;
            String scope = request.headers.getOrDefault("x-opencode-directory", "");
            if ("/api/plugin".equals(request.route)) return "inventory\0" + scope;
            String pluginID = BundleCodeCache.pluginID(request);
            return pluginID == null ? null : "gui\0" + scope + "\0" + pluginID;
        }

        private File fileFor(String key) throws Exception {
            return new File(directory, BundleCodeCache.sha256Hex(key) + ".json");
        }

        synchronized Response cached(String key) {
            Response hit = responses.get(key);
            if (hit != null || !key.startsWith("inventory\0")) return hit;
            try {
                File file = fileFor(key);
                if (!file.isFile()) return null;
                byte[] data = readAll(file, MAX_INVENTORY_BYTES);
                byte[] projected = inventoryProjection(data);
                if (projected == null || !Arrays.equals(projected, data)) return null;
                Response response = inventoryResponse(projected);
                responses.put(key, response);
                return response;
            } catch (Exception ignored) {
                return null;
            }
        }

        static int activeGuiCount(byte[] data) {
            if (data == null) return -1;
            Object parsed = ResourceJson.parse(new String(data, StandardCharsets.UTF_8));
            List<Object> items = ResourceJson.array(parsed);
            if (items == null) {
                Map<String, Object> envelope = ResourceJson.object(parsed);
                if (envelope != null) items = ResourceJson.array(envelope.get("data"));
            }
            if (items == null) return -1;
            int count = 0;
            for (Object entry : items) {
                Map<String, Object> item = ResourceJson.object(entry);
                if (item == null) continue;
                Map<String, Object> features = ResourceJson.object(item.get("features"));
                Map<String, Object> state = ResourceJson.object(item.get("state"));
                if (features != null && Boolean.TRUE.equals(features.get("gui"))
                        && state != null && "active".equals(ResourceJson.text(state.get("status")))) {
                    count++;
                }
            }
            return count;
        }

        /**
         * Ephemeral catalog WebViews and empty-inventory file checks tear down before background
         * revalidation finishes; refresh those synchronously when the revalidation window is open.
         */
        synchronized boolean shouldRevalidateSynchronously(String key, Response hit, Intent.Kind kind) {
            if (hit == null) return false;
            if (refreshEpoch > 0 && validatedEpoch.getOrDefault(key, 0) < refreshEpoch) return true;
            if (!shouldRevalidate(key)) return false;
            if (kind == Intent.Kind.CATALOG) return true;
            return key.startsWith("inventory\0") && activeGuiCount(hit.data) == 0;
        }

        /** Forces the next read of every cached entry to revalidate synchronously while keeping persisted code intact. */
        synchronized void invalidateFreshness() {
            refreshEpoch += 1;
            validatedAt.clear();
        }

        /** Revalidates a served hit at most once per window so repeated opens never fan out to the Relay. */
        synchronized boolean shouldRevalidate(String key) {
            Long last = validatedAt.get(key);
            return last == null || System.currentTimeMillis() - last > REVALIDATE_AFTER_MS;
        }

        /** Stores the authoritative response and reports whether a served value changed. */
        synchronized boolean store(String key, Response response) {
            Response previous = responses.get(key);
            validatedAt.put(key, System.currentTimeMillis());
            validatedEpoch.put(key, refreshEpoch);
            boolean inventory = key.startsWith("inventory\0");
            byte[] projected = response.status == 200 && inventory ? inventoryProjection(response.data) : null;
            if (response.status != 200 || (inventory && (projected == null || projected.length > MAX_INVENTORY_BYTES))) {
                responses.remove(key);
                if (inventory) try { //noinspection ResultOfMethodCallIgnored
                    fileFor(key).delete(); } catch (Exception ignored) { }
                return previous != null;
            }
            Response next = response;
            if (inventory) {
                next = inventoryResponse(projected);
                try {
                    File target = fileFor(key);
                    File temporary = new File(directory, target.getName() + ".tmp");
                    try (FileOutputStream output = new FileOutputStream(temporary)) {
                        output.write(projected);
                        output.getFD().sync();
                    }
                    if (!temporary.renameTo(target)) { //noinspection ResultOfMethodCallIgnored
                        temporary.delete(); }
                } catch (Exception ignored) {
                    // Disk persistence is best-effort; the memory entry still serves this process.
                }
            }
            responses.put(key, next);
            if (previous == null) return false;
            return !Arrays.equals(previous.data, next.data) || !previous.headers.equals(next.headers);
        }

        private static Response inventoryResponse(byte[] data) {
            return new Response(200, "application/json; charset=utf-8", data, new LinkedHashMap<>());
        }

        /** Keeps exactly the fields `readGuiPluginInventory` consumes; anything else never reaches disk. */
        static byte[] inventoryProjection(byte[] data) {
            Object parsed = ResourceJson.parse(new String(data, StandardCharsets.UTF_8));
            List<Object> list = ResourceJson.array(parsed);
            if (list == null) {
                Map<String, Object> envelope = ResourceJson.object(parsed);
                if (envelope != null) list = ResourceJson.array(envelope.get("data"));
            }
            if (list == null) return null;
            List<Object> items = new ArrayList<>();
            for (Object entry : list) {
                Map<String, Object> item = ResourceJson.object(entry);
                Map<String, Object> features = item == null ? null : ResourceJson.object(item.get("features"));
                Map<String, Object> state = item == null ? null : ResourceJson.object(item.get("state"));
                String id = item == null ? null : ResourceJson.text(item.get("id"));
                String status = state == null ? null : ResourceJson.text(state.get("status"));
                if (id == null || id.isEmpty() || features == null || status == null) return null;
                Map<String, Object> projected = new LinkedHashMap<>();
                projected.put("features", Map.of("gui", Boolean.TRUE.equals(features.get("gui"))));
                projected.put("id", id);
                projected.put("state", Map.of("status", status));
                items.add(projected);
            }
            return ResourceJson.stringify(items, true).getBytes(StandardCharsets.UTF_8);
        }
    }

    /** Host-lease scoped inventory cache to avoid spinning up a WebView when 0 GUI plugins are enabled. */
    static final class HostHintCache {
        private static final long TTL_MS = 30_000L;
        private String hostID;
        private String lease;
        private int enabledGuiPluginCount = -1;
        private long recordedAtMs = 0L;

        synchronized boolean hasConfirmedZeroEnabledPlugins(RuntimeHostScope scope, long nowMs) {
            if (scope == null || enabledGuiPluginCount != 0) return false;
            if (!scope.hostID.equals(hostID) || !scope.lease.equals(lease)) return false;
            return nowMs - recordedAtMs <= TTL_MS;
        }

        synchronized void record(RuntimeHostScope scope, int count, long nowMs) {
            if (scope == null) return;
            this.hostID = scope.hostID;
            this.lease = scope.lease;
            this.enabledGuiPluginCount = Math.max(0, count);
            this.recordedAtMs = nowMs;
        }

        synchronized void invalidate() {
            this.hostID = null;
            this.lease = null;
            this.enabledGuiPluginCount = -1;
            this.recordedAtMs = 0L;
        }
    }

    /** Immutable, bounded snapshot of explicitly staged application assets. */
    static final class Assets {
        private final Map<String, Response> entries = new LinkedHashMap<>();

        Assets(File stagedDirectory) throws Exception {
            this(stagedDirectory, manifest(stagedDirectory));
        }

        private static Map<String, Object[]> manifest(File stagedDirectory) throws Exception {
            File file = new File(stagedDirectory, "manifest.json");
            byte[] data = readAll(file, 131072);
            Map<String, Object> root = ResourceJson.object(ResourceJson.parse(new String(data, StandardCharsets.UTF_8)));
            if (root == null || !Long.valueOf(1).equals(ResourceJson.integer(root.get("version"), 0, 1))
                    || !GuiPluginPreviewScope.ENTRY.equals(ResourceJson.text(root.get("entry")))) throw ResourceFailure.invalid();
            Map<String, Object> assets = ResourceJson.object(root.get("assets"));
            if (assets == null) throw ResourceFailure.invalid();
            Map<String, Object[]> types = new LinkedHashMap<>();
            for (Map.Entry<String, Object> entry : assets.entrySet()) {
                Map<String, Object> value = ResourceJson.object(entry.getValue());
                String mime = value == null ? null : ResourceJson.text(value.get("mime"));
                if (mime == null) throw ResourceFailure.invalid();
                types.put(entry.getKey(), new Object[] { mime, value.get("bytes"), value.get("sha256") });
            }
            return types;
        }

        Assets(File directory, Map<String, Object[]> manifest) throws Exception {
            String entryMime = manifest.containsKey(GuiPluginPreviewScope.ENTRY)
                    ? (String) manifest.get(GuiPluginPreviewScope.ENTRY)[0] : null;
            if (entryMime == null || !entryMime.split(";", 2)[0].equals("text/html")
                    || manifest.isEmpty() || manifest.size() > 256) throw ResourceFailure.invalid();
            String root = directory.getCanonicalPath();
            long total = 0;
            for (Map.Entry<String, Object[]> entry : manifest.entrySet()) {
                String path = entry.getKey();
                String mime = (String) entry.getValue()[0];
                if (!GuiPluginPreviewScope.assetPath(path) || mime.isEmpty() || mime.indexOf('\r') >= 0 || mime.indexOf('\n') >= 0) {
                    throw ResourceFailure.invalid();
                }
                File file = new File(root, path.substring(1)).getCanonicalFile();
                if (!file.getPath().startsWith(root + File.separator)) throw ResourceFailure.invalid();
                byte[] data = readAll(file, GuiPluginPreviewScope.LIMIT);
                Long declaredBytes = ResourceJson.integer(entry.getValue()[1], 0, Long.MAX_VALUE);
                String declaredSha = ResourceJson.text(entry.getValue()[2]);
                if (declaredBytes != null && declaredBytes != data.length) throw ResourceFailure.response();
                if (declaredSha != null && !declaredSha.equals(ResourceBridge.sha256Hex(data))) throw ResourceFailure.response();
                if (data.length > GuiPluginPreviewScope.LIMIT
                        || data.length > GuiPluginPreviewScope.TOTAL_LIMIT - total) throw ResourceFailure.limit();
                total += data.length;
                entries.put(path, new Response(200, mime, data, new LinkedHashMap<>()));
            }
        }

        Response read(String path, int limit) throws ResourceFailure {
            Response response = entries.get(path);
            if (limit <= 0 || limit > GuiPluginPreviewScope.LIMIT || response == null) throw ResourceFailure.unavailable();
            if (response.data.length > limit) throw ResourceFailure.limit();
            return response;
        }
    }

    /** Exact presentation tickets, including opening and native dismissal. */
    static final class Ownership {
        static final class Ticket {
            final Intent intent;
            final Capture captured;
            final CompletableFuture<Void> closed = new CompletableFuture<>();
            boolean closing = false;

            Ticket(Intent intent, Capture captured) {
                this.intent = intent;
                this.captured = captured;
            }
        }

        Ticket active;
        private final Map<String, Set<String>> closedOwners = new HashMap<>();
        private final Set<String> overflowScopes = new HashSet<>();

        private static String key(RuntimeHostScope scope) { return scope.hostID + ":" + scope.lease; }

        private synchronized void keepCurrentProof(RuntimeHostScope scope) {
            Set<String> keep = new HashSet<>();
            keep.add(key(scope));
            if (active != null) keep.add(key(active.intent.expectedHost));
            closedOwners.keySet().retainAll(keep);
            overflowScopes.retainAll(keep);
        }

        private synchronized void remember(RuntimeHostScope scope, String owner) {
            String scopeKey = key(scope);
            Set<String> owners = closedOwners.get(scopeKey);
            if (owners != null && owners.contains(owner)) return;
            if (owners != null && owners.size() >= 4096) {
                overflowScopes.add(scopeKey);
                return;
            }
            if (owners == null) {
                owners = new HashSet<>();
                closedOwners.put(scopeKey, owners);
            }
            owners.add(owner);
        }

        synchronized Ticket begin(Object input, CaptureProvider provider, boolean requireContext) throws Exception {
            Intent intent = Intent.parse(input);
            if (requireContext && intent.context == null) throw ResourceFailure.unavailable();
            if (active != null) throw ResourceFailure.busy();
            Capture captured = provider.capture(intent.expectedHost);
            try {
                if (!captured.expectedHost.equals(intent.expectedHost) || !captured.isCurrent.isCurrent(intent.expectedHost)
                        || !captured.resource.isCurrent()) throw ResourceFailure.stale();
                if (intent.context != null) captured = captured.applying(intent.context);
                keepCurrentProof(intent.expectedHost);
                Set<String> owners = closedOwners.get(key(intent.expectedHost));
                if (overflowScopes.contains(key(intent.expectedHost)) || owners != null && owners.contains(intent.owner)) {
                    throw ResourceFailure.stale();
                }
                Ticket ticket = new Ticket(intent, captured);
                active = ticket;
                return ticket;
            } catch (Exception failure) {
                captured.retire.run();
                throw failure;
            }
        }

        synchronized boolean matches(Ticket ticket) { return active == ticket && !ticket.closing; }

        synchronized boolean startClosing(Ticket ticket) {
            if (!matches(ticket)) return false;
            remember(ticket.intent.expectedHost, ticket.intent.owner);
            ticket.closing = true;
            return true;
        }

        synchronized boolean retire(Ticket ticket) {
            if (active != ticket) return false;
            active = null;
            return true;
        }

        synchronized Ticket closing(Object input, CaptureProvider provider) throws Exception {
            Map<String, Object> args = ResourceJson.object(input);
            String owner = Intent.identity(input)[1];
            if (args == null || !args.keySet().equals(new HashSet<>(Arrays.asList("expectedHost", "owner")))) {
                throw ResourceFailure.invalid();
            }
            RuntimeHostScope expected = ResourceBridge.scope(args.get("expectedHost"));
            if (active != null && active.intent.expectedHost.equals(expected) && active.intent.owner.equals(owner)) return active;
            keepCurrentProof(expected);
            Set<String> owners = closedOwners.get(key(expected));
            if (owners != null && owners.contains(owner)) return null;
            Capture captured = provider.capture(expected);
            try {
                if (!captured.expectedHost.equals(expected) || !captured.isCurrent.isCurrent(expected) || !captured.resource.isCurrent()) {
                    throw ResourceFailure.stale();
                }
            } finally { captured.retire.run(); }
            remember(expected, owner);
            return null;
        }
    }

    /** What the application supplies: its own trusted content adapter, not a second runtime. */
    static final class Capture {
        final RuntimeHostScope expectedHost;
        final Current isCurrent;
        final ResourceWebPreviewScope.ResourceWebPreviewTransport resource;
        final AssetRead readAsset;
        Labels labels;
        Bootstrap bootstrap;
        Storage storage;
        BundleCodeCache bundleCache;
        ResponseCache responseCache;
        GuiReader readGui;
        GuiNetworkLeases.Acquirer acquireNetwork;
        String partition;
        Predicate<String> isHostResourceURL;
        Runnable retire = () -> {};

        Capture(RuntimeHostScope expectedHost, Current isCurrent,
                ResourceWebPreviewScope.ResourceWebPreviewTransport resource, AssetRead readAsset) {
            this.expectedHost = expectedHost;
            this.isCurrent = isCurrent;
            this.resource = resource;
            this.readAsset = readAsset;
        }

        /** Adds context data only when every identity still matches native admission. */
        Capture applying(Context context) throws ResourceFailure {
            if (!isCurrent.isCurrent(expectedHost) || !resource.isCurrent()
                    || !context.runtimeKey.equals(Context.runtimeKey(expectedHost.hostID))
                    || !context.preferenceKey.equals(Context.preferenceKey(context.runtimeKey))) throw ResourceFailure.stale();
            if (storage == null || !storage.matches(context.runtimeKey, context.preferenceKey)) throw ResourceFailure.unavailable();
            Capture next = new Capture(expectedHost, isCurrent, resource, readAsset);
            next.readGui = readGui;
            next.acquireNetwork = acquireNetwork;
            next.isHostResourceURL = isHostResourceURL;
            next.retire = retire;
            next.storage = storage;
            next.bundleCache = bundleCache;
            next.responseCache = responseCache;
            next.labels = context.labels;
            next.bootstrap = context.bootstrap();
            return next;
        }
    }

    /** App-owned paths enter here once; JS only selects its already admitted Host. */
    static final class Resources {
        private final Assets assets;
        private final File storageDirectory;
        private final File bundleCacheDirectory;
        private String selectedHost;
        private Storage selectedStorage;
        private BundleCodeCache selectedBundleCache;
        private final Map<String, ResponseCache> responseCaches = new HashMap<>();

        Resources(File stagedDirectory, File storageDirectory) throws Exception {
            if (!storageDirectory.isAbsolute()) throw ResourceFailure.invalid();
            this.assets = new Assets(stagedDirectory);
            this.storageDirectory = storageDirectory;
            this.bundleCacheDirectory = new File(storageDirectory, "bundle-code-cache");
        }

        Capture capture(RuntimeHostScope expectedHost, Current isCurrent,
                ResourceWebPreviewScope.ResourceWebPreviewTransport resource, GuiReader readGui) throws Exception {
            return capture(expectedHost, isCurrent, resource, readGui, null);
        }

        Capture capture(RuntimeHostScope expectedHost, Current isCurrent,
                ResourceWebPreviewScope.ResourceWebPreviewTransport resource, GuiReader readGui, String partition) throws Exception {
            if (!isCurrent.isCurrent(expectedHost) || !resource.isCurrent()) throw ResourceFailure.stale();
            String identity = partition == null ? expectedHost.hostID : expectedHost.hostID + ":" + partition;
            Storage storage;
            BundleCodeCache bundleCache;
            if (identity.equals(selectedHost) && selectedStorage != null) {
                storage = selectedStorage;
                bundleCache = selectedBundleCache;
            } else {
                storage = new Storage(partition == null ? storageDirectory : new File(storageDirectory, partition), expectedHost.hostID);
                bundleCache = new BundleCodeCache(partition == null ? bundleCacheDirectory : new File(bundleCacheDirectory, partition), expectedHost.hostID);
                selectedHost = identity;
                selectedStorage = storage;
                selectedBundleCache = bundleCache;
            }
            Capture capture = new Capture(expectedHost, isCurrent, resource,
                    (path, limit) -> {
                        Response stored = assets.read(path, limit);
                        return new Response(stored.status, stored.mime, stored.data, stored.headers);
                    });
            capture.storage = storage;
            capture.bundleCache = bundleCache;
            ResponseCache responseCache = responseCaches.get(identity);
            if (responseCache == null) {
                File root = new File(storageDirectory, "response-cache");
                if (partition != null) root = new File(root, partition);
                responseCache = new ResponseCache(new File(root, BundleCodeCache.sha256Hex(Context.runtimeKey(expectedHost.hostID))));
                if (responseCaches.size() >= 8) responseCaches.clear();
                responseCaches.put(identity, responseCache);
            }
            capture.responseCache = responseCache;
            capture.readGui = readGui;
            return capture;
        }
    }

    static final class Request {
        final String method;
        final String route;
        final Map<String, String> headers;
        final byte[] body;

        private Request(String method, String route, Map<String, String> headers, byte[] body) {
            this.method = method;
            this.route = route;
            this.headers = headers;
            this.body = body;
        }

        static Request parse(Object input) throws ResourceFailure {
            Map<String, Object> args = ResourceJson.object(input);
            if (args == null || !new HashSet<>(Arrays.asList("method", "route", "headers", "body")).containsAll(args.keySet())) {
                throw ResourceFailure.invalid();
            }
            String method = ResourceJson.text(args.get("method"));
            String route = ResourceJson.text(args.get("route"));
            if (method == null || route == null) throw ResourceFailure.invalid();
            if (ResourceWebPreviewScope.utf8Length(route) > 16384 || !route.startsWith("/api/") || route.startsWith("//")
                    || route.contains("\\") || RuntimeHostText.hasControl(route)) throw ResourceFailure.invalid();
            int hash = route.indexOf('#');
            if (hash >= 0) throw ResourceFailure.invalid();
            String path = route;
            String query = null;
            int question = route.indexOf('?');
            if (question >= 0) {
                path = route.substring(0, question);
                query = route.substring(question + 1);
            }
            String decoded = ResourceWebPreviewScope.percentDecode(path);
            if (decoded == null || decoded.contains("\\") || RuntimeHostText.hasControl(decoded)) throw ResourceFailure.invalid();
            Set<String> reads = new HashSet<>(Arrays.asList(
                    "/api/plugin", "/api/plugin/gui", "/api/fs/stat", "/api/fs/read", "/api/fs/list", "/api/fs/find"));
            boolean read = method.equals("GET") && reads.contains(path);
            boolean rpc = method.equals("POST") && path.matches("^/api/rpc/[^/]+/[^/]+$");
            if (!read && !rpc) throw ResourceFailure.unsupported();
            for (String segment : path.split("/", -1)) {
                String value = ResourceWebPreviewScope.percentDecode(segment);
                if (".".equals(value) || "..".equals(value)) throw ResourceFailure.unsupported();
            }
            Set<String> forbidden = new HashSet<>(Arrays.asList(
                    "authorization", "token", "access_token", "api_key", "apikey", "oc_client_token",
                    "yuri_client_token", "yuri_url_token", "yuri_preview_token"));
            for (ResourceWebPreviewScope.QueryPair pair : ResourceWebPreviewScope.queryPairs(query)) {
                if (forbidden.contains(pair.name.toLowerCase(java.util.Locale.ROOT))) throw ResourceFailure.invalid();
                if (RuntimeHostText.hasControl(pair.value)) throw ResourceFailure.invalid();
            }
            Object rawHeaders = args.get("headers");
            Map<String, String> headers = new LinkedHashMap<>();
            if (rawHeaders != null) {
                Map<String, Object> values = ResourceJson.object(rawHeaders);
                if (values == null) throw ResourceFailure.invalid();
                Set<String> allowed = new HashSet<>(Arrays.asList(
                        "accept", "content-type", "x-opencode-directory", "x-opencode-workspace", "x-yuri-gui-revision"));
                for (Map.Entry<String, Object> entry : values.entrySet()) {
                    String name = entry.getKey().toLowerCase(java.util.Locale.ROOT);
                    String value = ResourceJson.text(entry.getValue());
                    if (!allowed.contains(name) || headers.containsKey(name) || value == null
                            || value.indexOf('\r') >= 0 || value.indexOf('\n') >= 0 || value.indexOf('\0') >= 0) {
                        throw ResourceFailure.invalid();
                    }
                    headers.put(name, value);
                }
            }
            byte[] body = null;
            if (args.containsKey("body")) {
                String text = ResourceJson.text(args.get("body"));
                if (read || text == null || ResourceWebPreviewScope.utf8Length(text) > REPLY_LIMIT) throw ResourceFailure.invalid();
                body = text.getBytes(StandardCharsets.UTF_8);
            }
            return new Request(method, route, headers, body);
        }
    }

    /** Captured token-and-transport lease; used by the surface, never by JS. */
    static final class Lease {
        private final ResourceWebPreviewScope.ResourceWebPreviewTransport transport;
        final RuntimeHostScope expectedHost;
        private final Current isCurrent;
        private final GuiReader readGui;
        volatile boolean closed = false;

        Lease(ResourceWebPreviewScope.ResourceWebPreviewTransport transport, RuntimeHostScope expectedHost,
                Current isCurrent, GuiReader readGui) {
            this.transport = transport;
            this.expectedHost = expectedHost;
            this.isCurrent = isCurrent;
            this.readGui = readGui;
        }

        void check() throws ResourceFailure {
            if (closed || !isCurrent.isCurrent(expectedHost) || !transport.isCurrent()) throw ResourceFailure.stale();
        }

        CompletableFuture<Response> read(Request request) throws ResourceFailure {
            check();
            String requestPath = request.route.split("\\?", 2)[0];
            CompletableFuture<Response> source;
            if (request.method.equals("GET") && requestPath.equals("/api/fs/stat") && request.headers.isEmpty()) {
                source = ResourceWebPreviewScope.checked(transport.readFile.read(request.route, GuiPluginPreviewScope.LIMIT))
                        .thenApply(response -> new Response(response.status, response.mime, response.data, null));
            } else {
                if (readGui == null) throw ResourceFailure.unsupported();
                source = readGui.read(expectedHost, request, REPLY_LIMIT);
            }
            CompletableFuture<Response> read = source.thenApply(result -> {
                try {
                    check();
                    if (result.status < 200 || result.status > 599 || result.status >= 300 && result.status < 400
                            || result.data.length > REPLY_LIMIT || result.mime.indexOf('\r') >= 0 || result.mime.indexOf('\n') >= 0) {
                        throw ResourceFailure.response();
                    }
                    return new Response(result.status, result.mime, result.data, GuiPluginRuntime.checkedHeaders(result.headers));
                } catch (ResourceFailure failure) {
                    throw ResourceWebPreviewScope.unchecked(failure);
                }
            });
            read.whenComplete((result, error) -> { if (read.isCancelled()) source.cancel(true); });
            return read;
        }

        void close() { closed = true; }
    }

    private final Activity activity;
    private final HostLeaseProvider leases;
    private final NshView view;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newFixedThreadPool(3, runnable -> {
        Thread thread = new Thread(runnable, "yuri-gui-preview");
        thread.setDaemon(true);
        return thread;
    });
    private final Ownership ownership = new Ownership();
    private final HostHintCache hostHints = new HostHintCache();
    private CaptureProvider provider = expectedHost -> {
        throw ResourceFailure.unavailable();
    };
    private boolean foreground = true;
    private NshHostReply completion;
    private Sheet sheet;
    private Surface surface;
    private SheetContent content;
    private Runnable deadline;

    private static final class Sheet {
        final String id = UUID.randomUUID().toString();
        final Ownership.Ticket ticket;
        Consumer<Throwable> finishClose;

        Sheet(Ownership.Ticket ticket) { this.ticket = ticket; }

        Map<String, Object> event(boolean open) {
            String inlineOwner = ticket.intent.inlineOwner;
            return inlineOwner != null ? Map.of("ticket", id, "open", open, "inlineOwner", inlineOwner)
                    : Map.of("ticket", id, "open", open, "file", ticket.intent.kind == Intent.Kind.FILE);
        }
    }

    public GuiPluginPreviewBridge(Activity activity, HostLeaseProvider leases, NshView view) {
        this.activity = activity;
        this.leases = leases;
        this.view = view;
    }

    /** MainActivity installs the same Runtime capture the other bridges use. */
    public void setCaptureProvider(CaptureProvider provider) { this.provider = provider; }
    private RemoteCaptureProvider remoteProvider;
    public void setRemoteCaptureProvider(RemoteCaptureProvider provider) { remoteProvider = provider; }

    public void install() {
        view.registerComponent("yuri.gui.previewContent", ignored -> new SheetContent());
        view.handle("plugins.preview.present", (data, reply) -> onMain(() -> present(data, reply)));
        view.handle("plugins.preview.close", (data, reply) -> onMain(() -> {
            try {
                Ownership.Ticket ticket = ownership.closing(data, provider);
                if (ticket == null) reply.resolve(true);
                else {
                    dismiss(ticket);
                    ticket.closed.thenRun(() -> reply.resolve(true));
                }
            } catch (Exception failure) {
                reply.reject(ResourceBridge.messageOf(failure));
            }
        }));
        view.handle("plugins.preview.refresh", (data, reply) -> onMain(() -> {
            try {
                Map<String, Object> args = ResourceJson.object(data);
                if (args == null || !args.keySet().equals(Set.of("expectedHost"))) {
                    throw ResourceFailure.invalid();
                }
                RuntimeHostScope expected = ResourceBridge.scope(args.get("expectedHost"));
                if (provider == null) throw ResourceFailure.unavailable();
                Capture captured = provider.capture(expected);
                try {
                    if (!captured.expectedHost.equals(expected) || !captured.isCurrent.isCurrent(expected) || !captured.resource.isCurrent()) {
                        throw ResourceFailure.stale();
                    }
                    hostHints.invalidate();
                    if (captured.responseCache != null) captured.responseCache.invalidateFreshness();
                } finally {
                    captured.retire.run();
                }
                Ownership.Ticket active = ownership.active;
                if (active != null && active.intent.expectedHost.equals(expected) && active.intent.kind != Intent.Kind.CATALOG && surface != null) {
                    surface.refreshLive();
                }
                reply.resolve(true);
            } catch (Exception failure) {
                reply.reject(ResourceBridge.messageOf(failure));
            }
        }));
        view.handle("plugins.preview.sheetClosed", (data, reply) -> onMain(() -> {
            Map<String, Object> args = ResourceJson.object(data);
            String id = args == null ? null : ResourceJson.text(args.get("ticket"));
            if (id == null || !args.keySet().equals(Set.of("ticket"))) {
                reply.reject("invalid");
                return;
            }
            Sheet closed = sheet;
            if (closed != null && closed.ticket.intent.inlineOwner == null && closed.id.equals(id)) {
                sheet = null;
                if (closed.finishClose != null) closed.finishClose.accept(null);
                else terminate(closed.ticket, closedResult(closed.ticket), null);
            }
            reply.resolve(true);
        }));
    }

    private void onMain(Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) action.run();
        else main.post(action);
    }

    public void invalidate() {
        hostHints.invalidate();
        onMain(() -> {
            Ownership.Ticket ticket = ownership.active;
            if (ticket != null) terminate(ticket, null, ResourceFailure.stale());
        });
    }

    public void shutdown() {
        executor.shutdownNow();
        onMain(() -> {
            if (sheet != null && sheet.finishClose != null) sheet.finishClose.accept(ResourceFailure.stale());
        });
    }

    void setForeground(boolean foreground) {
        onMain(() -> {
            this.foreground = foreground;
            if (!foreground) invalidate();
        });
    }

    private void present(Object data, NshHostReply reply) {
        Ownership.Ticket ticket;
        try {
            if (!foreground || executor.isShutdown() || activity.isFinishing() || activity.isDestroyed()) throw ResourceFailure.stale();
            Intent intent = Intent.parse(data);
            if (intent.remote != null && remoteProvider == null) throw ResourceFailure.unsupported();
            CaptureProvider source = intent.remote == null ? provider : scope -> remoteProvider.capture(scope, intent.remote, intent.directory);
            ticket = ownership.begin(data, source, true);
        } catch (Exception failure) {
            reply.reject(ResourceBridge.messageOf(failure));
            return;
        }
        if (ticket.intent.kind == Intent.Kind.FILE && ticket.intent.remote == null
                && hostHints.hasConfirmedZeroEnabledPlugins(ticket.intent.expectedHost, System.currentTimeMillis())) {
            ownership.startClosing(ticket);
            ticket.captured.retire.run();
            ownership.retire(ticket);
            ticket.closed.complete(null);
            reply.resolve(Map.of("closed", true, "matched", false));
            return;
        }
        completion = reply;
        deadline = () -> terminate(ticket, null, ResourceFailure.response());
        main.postDelayed(deadline, ticket.intent.kind == Intent.Kind.FILE ? 120_000L : 30_000L);
        executor.execute(() -> {
            GuiNetworkLeases.Lease acquired = null;
            try {
                Response entry = ticket.captured.readAsset.read(ENTRY, GuiPluginPreviewScope.LIMIT);
                ResourceWebPreviewScope.validate(new ResourceWebPreviewScope.ResourceWebPreviewResponse(entry.status, entry.mime, entry.data), true);
                GuiPluginPreviewScope.NetworkMode mode = GuiPluginPreviewScope.NetworkMode.NONE;
                if (!ticket.intent.inventoryOnly) {
                    if (ticket.captured.acquireNetwork == null) {
                        mode = GuiPluginPreviewScope.NetworkMode.DIRECT;
                    } else {
                        try {
                            acquired = ticket.captured.acquireNetwork.acquire();
                            mode = GuiPluginPreviewScope.NetworkMode.PROXIED;
                        } catch (GuiNetworkLeases.UnsupportedException unsupported) {
                            mode = GuiPluginPreviewScope.NetworkMode.DIRECT;
                        } catch (ResourceFailure failure) {
                            if (RuntimeHostScopeFailure.STALE.equals(failure.code)) throw failure;
                            if (ticket.intent.kind == Intent.Kind.CATALOG) throw ResourceFailure.unavailable();
                            mode = GuiPluginPreviewScope.NetworkMode.NONE;
                        } catch (Exception failure) {
                            if (ticket.intent.kind == Intent.Kind.CATALOG) throw ResourceFailure.unavailable();
                            mode = GuiPluginPreviewScope.NetworkMode.NONE;
                        }
                    }
                }
                final GuiNetworkLeases.Lease readyLease = acquired;
                final GuiPluginPreviewScope.NetworkMode readyMode = mode;
                main.post(() -> prepare(ticket, entry, readyLease, readyMode));
            } catch (Exception failure) {
                if (acquired != null) acquired.release();
                main.post(() -> terminate(ticket, null, failure));
            }
        });
        // A chosen app page opens its sheet at once; SheetContent shows the loading banner until the surface exists.
        if (ticket.intent.kind == Intent.Kind.PAGE) show(ticket);
    }

    private void prepare(Ownership.Ticket ticket, Response entry, GuiNetworkLeases.Lease networkLease,
            GuiPluginPreviewScope.NetworkMode networkMode) {
        if (!ownership.matches(ticket)) {
            if (networkLease != null) networkLease.release();
            return;
        }
        Capture captured = ticket.captured;
        Current current = expected -> ownership.matches(ticket) && captured.isCurrent.isCurrent(expected)
                && captured.resource.isCurrent();
        try {
            if (!current.isCurrent(ticket.intent.expectedHost)) throw ResourceFailure.stale();
            if (captured.readGui == null) throw ResourceFailure.unsupported();
            surface = new Surface(ticket, entry, current, networkLease, networkMode);
            surface.load();
            if (content != null) content.attachContent();
        } catch (Exception failure) {
            if (surface == null && networkLease != null) networkLease.release();
            terminate(ticket, null, failure);
        }
    }

    private void show(Ownership.Ticket ticket) {
        if (!ownership.matches(ticket) || sheet != null) return;
        Sheet requested = new Sheet(ticket);
        sheet = requested;
        clearDeadline();
        if (view.send("plugins.preview.sheet", requested.event(true))) {
            deadline = () -> terminate(ticket, null, ResourceFailure.unavailable());
            main.postDelayed(deadline, 5_000L);
        } else {
            sheet = null;
            terminate(ticket, null, ResourceFailure.unavailable());
        }
    }

    private final class SheetContent extends FrameLayout implements NshComponent {
        private String id;
        private View placeholder;

        SheetContent() { super(activity); }

        @Override public View view() { return this; }

        @Override public void setProp(String name, Object value) {
            if (!"ticket".equals(name)) return;
            id = ResourceJson.text(value);
            attachContent();
        }

        @Override protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            attachContent();
        }

        private void attachContent() {
            Sheet requested = sheet;
            Surface mounted = surface;
            if (requested == null || !requested.id.equals(id) || !isAttachedToWindow()
                    || !ownership.matches(requested.ticket)) return;
            content = this;
            if (mounted == null) {
                if (placeholder == null && requested.ticket.intent.kind == Intent.Kind.PAGE) {
                    Capture captured = requested.ticket.captured;
                    boolean dark = captured.bootstrap != null && "dark".equals(captured.bootstrap.mode);
                    placeholder = loadingBanner(getContext(), captured.labels == null ? "" : captured.labels.loading, dark);
                    LayoutParams params = new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
                    params.gravity = Gravity.CENTER;
                    addView(placeholder, params);
                    clearDeadline();
                }
                return;
            }
            if (mounted.getParent() != null) return;
            if (placeholder != null) {
                removeView(placeholder);
                placeholder = null;
            }
            addView(mounted, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
            clearDeadline();
        }

        @Override public void destroy() {
            if (content == this) content = null;
            placeholder = null;
            removeAllViews();
        }
    }

    /** Large app-grid artwork plus one caption, matching the JS `gui-apps-loading` banner. */
    static LinearLayout loadingBanner(android.content.Context context, String caption, boolean dark) {
        float density = context.getResources().getDisplayMetrics().density;
        int muted = dark ? 0xFF8E8E93 : 0xFF8A8A8E;
        LinearLayout banner = new LinearLayout(context);
        banner.setOrientation(LinearLayout.VERTICAL);
        banner.setGravity(Gravity.CENTER);
        banner.setContentDescription(caption);
        View artwork = new View(context);
        artwork.setBackground(new AppsArtwork(muted));
        int size = Math.round(96 * density);
        banner.addView(artwork, new LinearLayout.LayoutParams(size, size));
        TextView label = new TextView(context);
        label.setText(caption);
        label.setTextColor(muted);
        label.setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 15);
        label.setGravity(Gravity.CENTER);
        label.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout.LayoutParams labelParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        labelParams.topMargin = Math.round(16 * density);
        banner.addView(label, labelParams);
        // The system animator scale disables the pulse when the user turns animations off.
        android.animation.ObjectAnimator pulse = android.animation.ObjectAnimator.ofFloat(artwork, View.ALPHA, 1f, .45f);
        pulse.setDuration(900);
        pulse.setRepeatCount(android.animation.ValueAnimator.INFINITE);
        pulse.setRepeatMode(android.animation.ValueAnimator.REVERSE);
        artwork.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View view) { pulse.start(); }
            @Override public void onViewDetachedFromWindow(View view) { pulse.cancel(); view.setAlpha(1f); }
        });
        return banner;
    }

    private static final class AppsArtwork extends android.graphics.drawable.Drawable {
        private final android.graphics.Paint paint = new android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG);
        private final int muted;

        AppsArtwork(int muted) { this.muted = muted; }

        private static int alpha(int color, float alpha) {
            return (Math.round(((color >>> 24) & 0xff) * alpha) << 24) | (color & 0x00ffffff);
        }

        @Override public void draw(android.graphics.Canvas canvas) {
            android.graphics.Rect bounds = getBounds();
            float scale = bounds.width() / 96f;
            float[][] origins = {{14, 14}, {52, 14}, {14, 52}, {52, 52}};
            for (int index = 0; index < origins.length; index++) {
                float left = bounds.left + origins[index][0] * scale, top = bounds.top + origins[index][1] * scale;
                android.graphics.RectF tile = new android.graphics.RectF(left, top, left + 30 * scale, top + 30 * scale);
                if (index == 3) {
                    paint.setStyle(android.graphics.Paint.Style.FILL);
                    paint.setColor(alpha(muted, .35f));
                    canvas.drawRoundRect(tile, 9 * scale, 9 * scale, paint);
                    continue;
                }
                tile.inset(.75f * scale, .75f * scale);
                paint.setStyle(android.graphics.Paint.Style.FILL);
                paint.setColor(alpha(muted, .12f));
                canvas.drawRoundRect(tile, 8.25f * scale, 8.25f * scale, paint);
                paint.setStyle(android.graphics.Paint.Style.STROKE);
                paint.setStrokeWidth(1.5f * scale);
                paint.setColor(alpha(muted, .7f));
                canvas.drawRoundRect(tile, 8.25f * scale, 8.25f * scale, paint);
            }
        }

        @Override public void setAlpha(int alpha) {}
        @Override public void setColorFilter(android.graphics.ColorFilter filter) {}
        @Override public int getOpacity() { return android.graphics.PixelFormat.TRANSLUCENT; }
    }

    private static Object closedResult(Ownership.Ticket ticket) {
        return ticket.intent.kind == Intent.Kind.PAGE ? Map.of("closed", true) : Map.of("closed", true, "matched", true);
    }

    private void dismiss(Ownership.Ticket ticket) {
        if (!ownership.matches(ticket)) return;
        if (sheet == null) {
            terminate(ticket, null, new ResourceFailure("cancelled"));
            return;
        }
        terminate(ticket, closedResult(ticket), null);
    }

    private void clearDeadline() {
        if (deadline != null) main.removeCallbacks(deadline);
        deadline = null;
    }

    private void terminate(Ownership.Ticket ticket, Object result, Throwable failure) {
        if (!ownership.startClosing(ticket)) return;
        clearDeadline();
        Surface closingSurface = surface;
        surface = null;
        Sheet closingSheet = sheet;
        NshHostReply pending = completion;
        completion = null;
        if (failure != null && closingSurface != null) closingSurface.stop();
        Consumer<Throwable> finish = closeFailure -> {
            clearDeadline();
            sheet = null;
            if (failure == null && closingSurface != null) closingSurface.stop();
            ticket.captured.retire.run();
            ownership.retire(ticket);
            ticket.closed.complete(null);
            if (pending != null) {
                Throwable cause = failure != null ? failure : closeFailure;
                if (cause == null) pending.resolve(result);
                else pending.reject(ResourceBridge.messageOf(cause));
            }
        };
        if (closingSheet == null) {
            finish.accept(null);
        } else if (ticket.intent.inlineOwner != null) {
            view.send("plugins.preview.sheet", closingSheet.event(false));
            finish.accept(null);
        } else {
            closingSheet.finishClose = finish;
            if (view.send("plugins.preview.sheet", closingSheet.event(false))) {
                deadline = () -> finish.accept(ResourceFailure.unavailable());
                main.postDelayed(deadline, 5_000L);
            } else finish.accept(ResourceFailure.unavailable());
        }
    }

    // ------------------------------------------------------------------ surface

    /** The isolated plugin document: one WebView, one shim, no application bridge. */
    private final class Surface extends FrameLayout {
        private final Ownership.Ticket ticket;
        private final Capture captured;
        private final Labels labels;
        private final Lease lease;
        private final Response initial;
        private final Current current;
        private final Intent intent;
        private final LinearLayout loading;
        private final TextView failureLabel;
        private final Button retry;
        private final LinearLayout status;
        private volatile WebView web;
        private WebMessagePort port;
        private String entryURL;
        private GuiPluginResourceResolver resolver;
        private GuiPluginDeviceBridge device;
        private volatile GuiNetworkLeases.Lease networkLease;
        private volatile GuiPluginPreviewScope.NetworkMode networkMode;
        private boolean retryingNetwork;
        private volatile boolean stopped;
        private int bytes = 0;
        private int requests = 0;
        private final Map<String, CompletableFuture<Response>> reads = new HashMap<>();
        private final List<CompletableFuture<Response>> revalidations = new ArrayList<>();
        private final Set<String> revalidating = new HashSet<>();

        Surface(Ownership.Ticket ticket, Response initial, Current current,
                GuiNetworkLeases.Lease networkLease, GuiPluginPreviewScope.NetworkMode networkMode) throws ResourceFailure {
            super(activity);
            this.ticket = ticket;
            intent = ticket.intent;
            captured = ticket.captured;
            labels = captured.labels;
            if (captured.bootstrap == null || captured.storage == null || labels == null
                    || labels.source == null || labels.preview == null) throw ResourceFailure.unavailable();
            lease = new Lease(captured.resource, intent.expectedHost, captured.isCurrent, captured.readGui);
            this.initial = initial;
            this.current = current;
            this.networkMode = networkMode;
            attachNetworkLease(networkLease);
            ContextThemeWrapper statusTheme = new ContextThemeWrapper(activity, "dark".equals(captured.bootstrap.mode)
                    ? android.R.style.Theme_Material : android.R.style.Theme_Material_Light);
            status = new LinearLayout(statusTheme);
            status.setOrientation(LinearLayout.VERTICAL);
            status.setGravity(Gravity.CENTER);
            loading = loadingBanner(statusTheme, labels.loading, "dark".equals(captured.bootstrap.mode));
            failureLabel = new TextView(statusTheme);
            failureLabel.setText(labels.failed);
            retry = new Button(statusTheme);
            retry.setText(labels.retry);
            status.addView(loading);
            status.addView(failureLabel);
            status.addView(retry);
            LayoutParams params = new LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            params.gravity = Gravity.CENTER;
            addView(status, params);
            retry.setOnClickListener(ignored -> retryLoad());
        }

        private void attachNetworkLease(GuiNetworkLeases.Lease lease) {
            networkLease = lease;
            if (lease != null) {
                lease.onLost(() -> main.post(() -> {
                    if (stopped || networkLease != lease) return;
                    networkLease = null;
                    networkMode = GuiPluginPreviewScope.NetworkMode.NONE;
                    if (current.isCurrent(intent.expectedHost)
                            && (intent.kind == Intent.Kind.PAGE || intent.kind == Intent.Kind.CATALOG)) {
                        failed();
                    }
                }));
            }
        }

        private GuiPluginPreviewScope.NetworkMode activeNetworkMode() {
            if (intent.inventoryOnly) return GuiPluginPreviewScope.NetworkMode.NONE;
            GuiPluginPreviewScope.NetworkMode mode = networkMode;
            if (mode == GuiPluginPreviewScope.NetworkMode.PROXIED) {
                GuiNetworkLeases.Lease active = networkLease;
                return active != null && active.isActive()
                        ? GuiPluginPreviewScope.NetworkMode.PROXIED : GuiPluginPreviewScope.NetworkMode.NONE;
            }
            return mode;
        }

        private boolean proxiedNetwork() { return activeNetworkMode() == GuiPluginPreviewScope.NetworkMode.PROXIED; }

        private boolean directNetwork() { return activeNetworkMode() == GuiPluginPreviewScope.NetworkMode.DIRECT; }

        private void retryLoad() {
            if (!current.isCurrent(intent.expectedHost)) {
                terminate(ticket, null, ResourceFailure.stale());
                return;
            }
            if (intent.inventoryOnly || captured.acquireNetwork == null || proxiedNetwork() || directNetwork()) {
                load();
                return;
            }
            if (retryingNetwork) return;
            retryingNetwork = true;
            retry.setEnabled(false);
            status.setVisibility(View.VISIBLE);
            loading.setVisibility(View.VISIBLE);
            failureLabel.setVisibility(View.GONE);
            retry.setVisibility(View.GONE);
            executor.execute(() -> {
                GuiNetworkLeases.Lease nextLease = null;
                GuiPluginPreviewScope.NetworkMode nextMode;
                try {
                    nextLease = captured.acquireNetwork.acquire();
                    nextMode = GuiPluginPreviewScope.NetworkMode.PROXIED;
                } catch (GuiNetworkLeases.UnsupportedException unsupported) {
                    nextMode = GuiPluginPreviewScope.NetworkMode.DIRECT;
                } catch (Exception failure) {
                    nextMode = GuiPluginPreviewScope.NetworkMode.NONE;
                }
                final GuiNetworkLeases.Lease readyLease = nextLease;
                final GuiPluginPreviewScope.NetworkMode readyMode = nextMode;
                main.post(() -> {
                    retryingNetwork = false;
                    retry.setEnabled(true);
                    if (stopped || !current.isCurrent(intent.expectedHost)) {
                        if (readyLease != null) readyLease.release();
                        return;
                    }
                    GuiNetworkLeases.Lease previous = networkLease;
                    networkLease = null;
                    if (previous != null) previous.release();
                    networkMode = readyMode;
                    attachNetworkLease(readyLease);
                    load();
                });
            });
        }

        void load() {
            if (!current.isCurrent(intent.expectedHost)) {
                terminate(ticket, null, ResourceFailure.stale());
                return;
            }
            stopDocument();
            synchronized (this) { bytes = 0; requests = 0; }
            String owner = stableOwner(intent.expectedHost);
            String origin = "https://" + owner + ".yuri-plugin.invalid";
            String handshake = UUID.randomUUID().toString();
            entryURL = origin + ENTRY;
            status.setVisibility(android.view.View.VISIBLE);
            loading.setVisibility(android.view.View.VISIBLE);
            failureLabel.setVisibility(android.view.View.GONE);
            retry.setVisibility(android.view.View.GONE);
            float headerHeightDp = intent.kind == Intent.Kind.FILE ? 56f : 0f;
            WebView created = new SheetWebView(getContext(), headerHeightDp);
            WebSettings settings = created.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setDomStorageEnabled(true);
            settings.setDatabaseEnabled(false);
            settings.setCacheMode(WebSettings.LOAD_DEFAULT);
            settings.setSupportMultipleWindows(false);
            settings.setJavaScriptCanOpenWindowsAutomatically(false);
            settings.setMediaPlaybackRequiresUserGesture(true);
            settings.setMixedContentMode(proxiedNetwork()
                    ? WebSettings.MIXED_CONTENT_ALWAYS_ALLOW : WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            created.setWebChromeClient(new WebChromeClient() {
                @Override public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
                    result.confirm(prompt(view, url, message, defaultValue));
                    return true;
                }

                @Override public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                    result.cancel();
                    return true;
                }
            });
            created.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    String url = request.getUrl().toString();
                    if (request.isForMainFrame()) return !url.equals(entryURL);
                    return !permittedFrame(url, origin);
                }

                @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    return intercept(view, request, origin, owner, handshake);
                }

                @Override public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                    if (view == web && request.isForMainFrame()) failed();
                }

                @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                    if (view == web) terminate(ticket, null, ResourceFailure.response());
                    return true;
                }

                @Override public void onPageFinished(WebView view, String url) {
                    if (view != web || !url.equals(entryURL) || port != null || !current.isCurrent(intent.expectedHost)) return;
                    WebMessagePort[] channel = view.createWebMessageChannel();
                    port = channel[0];
                    port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                        @Override public void onMessage(WebMessagePort sender, WebMessage message) {
                            if (sender == port) receive(sender, message.getData());
                        }
                    }, main);
                    view.postWebMessage(new WebMessage(handshake, new WebMessagePort[] {channel[1]}), Uri.parse(origin));
                }
            });
            web = created;
            addView(created, 0, new LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            status.bringToFront();
            created.loadUrl(entryURL);
        }

        private boolean permittedFrame(String url, String origin) {
            if (!current.isCurrent(intent.expectedHost) || intent.inventoryOnly) return false;
            if (url.equals("about:blank") || url.equals("about:srcdoc") || url.startsWith("blob:")) return true;
            if (url.startsWith(origin + "/")) return scopedResource(url.substring(origin.length()));
            if (proxiedNetwork()) return GuiPluginPreviewScope.proxiedHttpOrHttps(url);
            return directNetwork() && GuiPluginPreviewScope.externalHttps(url);
        }

        private boolean scopedResource(String path) {
            return intent.directory != null && (path.startsWith("/__gui/") || path.startsWith("/api/preview/proxy/"));
        }

        private WebResourceResponse intercept(WebView target, WebResourceRequest request, String origin, String owner, String handshake) {
            if (target != web || !current.isCurrent(intent.expectedHost)) return refused("invalid");
            String url = request.getUrl().toString();
            if (!url.startsWith(origin + "/")) {
                if (request.isForMainFrame()) return refused("invalid");
                if (proxiedNetwork() && GuiPluginPreviewScope.proxiedHttpOrHttps(url)) return null;
                return directNetwork() && GuiPluginPreviewScope.externalHttps(url) ? null : refused("invalid");
            }
            if (!"GET".equals(request.getMethod())) return refused("invalid");
            synchronized (this) {
                if (target != web || requests >= 256) return refused("limit");
                requests++;
            }
            String path = url.substring(origin.length());
            int queryAt = path.indexOf('?');
            String route = queryAt >= 0 ? path.substring(0, queryAt) : path;
            try {
                Response response;
                boolean document = route.equals(ENTRY);
                if (request.isForMainFrame() != document || document && !path.equals(ENTRY)) return refused("invalid");
                if (document) response = initial;
                else if (route.startsWith("/assets/")) response = captured.readAsset.read(route, GuiPluginPreviewScope.LIMIT);
                else {
                    if (!scopedResource(route)) return refused("invalid");
                    GuiPluginResourceResolver activeResolver;
                    synchronized (this) {
                        if (target != web) return refused("stale");
                        if (resolver == null) {
                            resolver = new GuiPluginResourceResolver(intent.directory, captured.resource, captured.isHostResourceURL);
                        }
                        activeResolver = resolver;
                    }
                    ResourceWebPreviewScope.ResourceWebPreviewResponse resolved = ResourceWebPreviewScope.checked(activeResolver.read(
                            GuiPluginPreviewScope.SCHEME + "://" + owner + path, owner)).get();
                    response = new Response(resolved.status, resolved.mime, resolved.data, resolved.contentSecurityPolicy == null
                            ? null : Map.of("content-security-policy", resolved.contentSecurityPolicy));
                }
                if (!current.isCurrent(intent.expectedHost)) return refused("stale");
                ResourceWebPreviewScope.validate(
                        new ResourceWebPreviewScope.ResourceWebPreviewResponse(response.status, response.mime, response.data), document);
                synchronized (this) {
                    if (target != web || response.data.length > GuiPluginPreviewScope.TOTAL_LIMIT - bytes) return refused("limit");
                    bytes += response.data.length;
                }
                Map<String, String> headers = GuiPluginPreviewScope.responseHeaders(response, document, activeNetworkMode(), origin);
                if (!document && route.startsWith("/assets/")) {
                    headers.put("Cache-Control", "private, max-age=31536000, immutable");
                }
                byte[] data = document ? injectShim(response.data, handshake) : response.data;
                String[] contentType = response.mime.split(";", 2);
                return new WebResourceResponse(contentType[0], contentType.length == 2 && contentType[1].contains("utf-8") ? "UTF-8" : null,
                        response.status, "OK", headers, new ByteArrayInputStream(data));
            } catch (Exception failure) {
                if (route.equals(ENTRY)) main.post(() -> { if (target == web) failed(); });
                return refused("response");
            }
        }

        private WebResourceResponse refused(String code) {
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Security-Policy", GuiPluginPreviewScope.POLICY);
            headers.put("Cache-Control", "no-store");
            return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", headers, new ByteArrayInputStream(new byte[0]));
        }

        private byte[] injectShim(byte[] entry, String handshake) throws ResourceFailure {
            String html = new String(entry, StandardCharsets.UTF_8);
            int head = html.indexOf("<head>");
            if (head == -1) throw ResourceFailure.response();
            int insert = head + "<head>".length();
            String shim = "<script>(()=>{let serial=0;const pending=new Map();"
                    + "const ready=new Promise(resolve=>{function connect(event){if(event.data!=='" + handshake + "'||event.ports.length!==1)return;"
                    + "removeEventListener('message',connect);const port=event.ports[0];"
                    + "port.onmessage=({data})=>{const {id,ok,value}=JSON.parse(data),entry=pending.get(id);if(!entry)return;pending.delete(id);"
                    + "ok?entry.resolve(value):entry.reject(new Error(value));};resolve(port);}"
                    + "addEventListener('message',connect);});"
                    + "window.webkit={messageHandlers:{guiPluginPreview:{async postMessage(body){const port=await ready;"
                    + "return new Promise((resolve,reject)=>{const id=String(++serial);pending.set(id,{resolve,reject});"
                    + "try{port.postMessage(JSON.stringify({id,body}));}catch(error){pending.delete(id);reject(error);}});}}}};})();</script>";
            return (html.substring(0, insert) + shim + html.substring(insert)).getBytes(StandardCharsets.UTF_8);
        }

        String prompt(WebView view, String url, String message, String defaultValue) {
            if (!(message.equals("yuri.gui.storage.v1") || message.equals("yuri.gui.device.v1"))) return null;
            if (!current.isCurrent(intent.expectedHost) || view != web || !entryURL.equals(url) || defaultValue == null) return null;
            Map<String, Object> request = ResourceJson.object(ResourceJson.parse(defaultValue));
            if (request == null) return null;
            try {
                RuntimeHostScope expected = ResourceBridge.scope(request.get("expectedHost"));
                if (!expected.equals(lease.expectedHost)) throw ResourceFailure.stale();
                lease.check();
                if (message.equals("yuri.gui.device.v1")) {
                    if (intent.inventoryOnly || !request.keySet().equals(Set.of("expectedHost", "method", "input"))) {
                        throw new ResourceFailure(GuiPluginDeviceBridge.INVALID);
                    }
                    String method = ResourceJson.text(request.get("method"));
                    Map<String, Object> payload = ResourceJson.object(request.get("input"));
                    if (method == null || payload == null) throw new ResourceFailure(GuiPluginDeviceBridge.INVALID);
                    try {
                        Object value = device().synchronous(method, payload);
                        return ResourceJson.stringify(GuiPluginDeviceBridge.reply(true, value, null), false);
                    } catch (ResourceFailure failure) {
                        return ResourceJson.stringify(GuiPluginDeviceBridge.reply(false, null, failure.code), false);
                    }
                }
                Map<String, Object> operation = ResourceJson.object(request.get("operation"));
                if (!request.keySet().equals(Set.of("expectedHost", "operation")) || operation == null) throw ResourceFailure.invalid();
                if (intent.inventoryOnly && !(operation.keySet().equals(Set.of("method", "key")) && "get".equals(operation.get("method"))
                        && captured.bootstrap.preferenceKey.equals(operation.get("key")))) throw ResourceFailure.unsupported();
                Object value = captured.storage.transact(operation);
                Map<String, Object> reply = new LinkedHashMap<>();
                reply.put("ok", true);
                reply.put("value", value);
                return ResourceJson.stringify(reply, false);
            } catch (Exception failure) {
                return "{\"ok\":false}";
            }
        }

        private synchronized GuiPluginDeviceBridge device() {
            if (device == null) {
                device = new GuiPluginDeviceBridge(activity, web, () -> current.isCurrent(intent.expectedHost),
                        event -> handleProgress(event));
            }
            return device;
        }

        private void handleProgress(Map<String, Object> event) {
            WebView target = web;
            onMain(() -> {
                if (target == null || target != web || !current.isCurrent(intent.expectedHost)) return;
                target.evaluateJavascript("window.dispatchEvent(new CustomEvent('yuri.gui.device.progress',"
                        + "{detail:" + ResourceJson.stringify(event, false) + "}))", null);
            });
        }

        /** One main-frame message: same names, payloads and bounds as the iOS channel. */
        void receive(WebMessagePort sender, String body) {
            if (body == null || body.length() > REPLY_LIMIT + 32_768) return;
            Map<String, Object> envelope = ResourceJson.object(ResourceJson.parse(body));
            if (envelope == null || !envelope.keySet().equals(Set.of("id", "body"))) return;
            String id = ResourceJson.text(envelope.get("id"));
            if (id == null || !id.matches("[1-9][0-9]{0,15}")) return;
            Map<String, Object> args = ResourceJson.object(envelope.get("body"));
            if (!current.isCurrent(intent.expectedHost) || args == null) { reply(sender, id, false, "stale"); return; }
            String name = ResourceJson.text(args.get("name"));
            if (name == null) {
                reply(sender, id, false, "invalid");
                return;
            }
            if (name.equals("intent") || name.equals("bootstrap")) {
                if (!args.keySet().equals(Set.of("name"))) { reply(sender, id, false, "invalid"); return; }
                reply(sender, id, true, name.equals("intent") ? intent.json() : bootstrap());
                return;
            }
            try {
                if (!intent.expectedHost.equals(ResourceBridge.scope(args.get("expectedHost")))) throw ResourceFailure.stale();
                switch (name) {
                    case "catalog":
                        Map<String, Object> catalog = readCatalog(args, intent);
                        Object countVal = catalog.get("enabledPluginCount");
                        if (countVal instanceof Number) {
                            hostHints.record(intent.expectedHost, ((Number) countVal).intValue(), System.currentTimeMillis());
                        }
                        reply(sender, id, true, true);
                        terminate(ticket, catalog, null);
                        break;
                    case "state":
                        if (!args.keySet().equals(Set.of("name", "expectedHost", "phase"))) throw ResourceFailure.invalid();
                        String phase = ResourceJson.text(args.get("phase"));
                        if (phase == null || !Set.of("loading", "mounted", "source", "unmatched", "error", "closed").contains(phase)) {
                            throw ResourceFailure.invalid();
                        }
                        reply(sender, id, true, true);
                        updateState(phase);
                        break;
                    case "cancel":
                        if (!args.keySet().equals(Set.of("name", "expectedHost", "id")) || !(args.get("id") instanceof String)) {
                            throw ResourceFailure.invalid();
                        }
                        CompletableFuture<Response> cancelled = reads.remove(args.get("id"));
                        if (cancelled != null) cancelled.cancel(true);
                        reply(sender, id, true, true);
                        break;
                    case "device":
                        handleDevice(sender, id, args);
                        break;
                    case "request":
                        startRead(sender, id, args);
                        break;
                    default:
                        throw ResourceFailure.unsupported();
                }
            } catch (ResourceFailure failure) {
                reply(sender, id, false, failure.code);
                if (name.equals("catalog") && intent.kind == Intent.Kind.CATALOG) failed();
            }
        }

        private Map<String, Object> bootstrap() {
            Map<String, Object> value = captured.bootstrap.json();
            value.put("intent", intent.json());
            value.put("labels", Map.of("loading", labels.loading, "failed", labels.failed, "retry", labels.retry,
                    "source", labels.source, "preview", labels.preview, "close", labels.close));
            GuiPluginPreviewScope.NetworkMode mode = activeNetworkMode();
            if (mode == GuiPluginPreviewScope.NetworkMode.PROXIED) value.put("network", Map.of("ready", true));
            else if (mode == GuiPluginPreviewScope.NetworkMode.DIRECT) value.put("network", Map.of("ready", true, "mode", "direct"));
            else value.put("network", Map.of("ready", false));
            return value;
        }

        private void updateState(String phase) {
            switch (phase) {
                case "mounted":
                    if (intent.kind == Intent.Kind.CATALOG) break;
                    if (intent.kind == Intent.Kind.PAGE && activeNetworkMode() == GuiPluginPreviewScope.NetworkMode.NONE) {
                        failed();
                        break;
                    }
                    status.setVisibility(View.GONE);
                    show(ticket);
                    break;
                case "unmatched":
                    if (intent.kind == Intent.Kind.FILE) {
                        terminate(ticket, Map.of("closed", true, "matched", false), null);
                        break;
                    }
                    failed();
                    break;
                case "error":
                    failed();
                    break;
                case "closed":
                    if (sheet == null) failed();
                    else dismiss(ticket);
                    break;
                default:
                    break;
            }
        }

        private void handleDevice(WebMessagePort sender, String id, Map<String, Object> args) throws ResourceFailure {
            if (intent.inventoryOnly || !args.keySet().equals(Set.of("name", "expectedHost", "method", "input"))) throw ResourceFailure.invalid();
            String method = ResourceJson.text(args.get("method"));
            Map<String, Object> payload = ResourceJson.object(args.get("input"));
            if (method == null || payload == null) throw ResourceFailure.invalid();
            GuiPluginDeviceBridge bridge = device();
            executor.execute(() -> {
                try {
                    lease.check();
                    reply(sender, id, true, GuiPluginDeviceBridge.reply(true, bridge.request(method, payload), null));
                } catch (ResourceFailure failure) {
                    reply(sender, id, true, GuiPluginDeviceBridge.reply(false, null, failure.code));
                } catch (YuriViewExportRenderer.Failure failure) {
                    reply(sender, id, true, GuiPluginDeviceBridge.reply(false, null, failure.code));
                } catch (Exception failure) {
                    reply(sender, id, true, GuiPluginDeviceBridge.reply(false, null, null));
                }
            });
        }

        private String stableOwner(RuntimeHostScope scope) {
            try {
                byte[] digest = java.security.MessageDigest.getInstance("SHA-256")
                        .digest((scope.hostID + ":" + scope.lease).getBytes(StandardCharsets.UTF_8));
                StringBuilder out = new StringBuilder(32);
                for (int i = 0; i < 16; i++) out.append(String.format("%02x", digest[i] & 0xff));
                return out.toString();
            } catch (Exception fallback) {
                return UUID.randomUUID().toString();
            }
        }

        private void recordInventoryCountIfApplicable(Request request, Response result) {
            if (!"GET".equals(request.method) || !"/api/plugin".equals(request.route) || result == null || result.status != 200) return;
            int count = ResponseCache.activeGuiCount(result.data);
            if (count < 0) return;
            if (intent.remote == null) hostHints.record(intent.expectedHost, count, System.currentTimeMillis());
        }

        private CompletableFuture<Response> executeRead(Request request) throws ResourceFailure {
            ResponseCache cache = captured.responseCache;
            String key = cache == null ? null : ResponseCache.key(request);
            if (key == null) return fetchCacheable(request);
            Response hit = cache.cached(key);
            if (hit != null && !cache.shouldRevalidateSynchronously(key, hit, intent.kind)) {
                recordInventoryCountIfApplicable(request, hit);
                if (cache.shouldRevalidate(key)) revalidate(request, key);
                return CompletableFuture.completedFuture(hit);
            }
            return fetchCacheable(request).thenApply(fresh -> {
                cache.store(key, fresh);
                Response stored = cache.cached(key);
                return stored != null ? stored : fresh;
            });
        }

        /** Triggers an in-place live plugin refresh for an active non-catalog surface. */
        void refreshLive() {
            WebView target = web;
            if (stopped || target == null || intent.kind == Intent.Kind.CATALOG || !current.isCurrent(intent.expectedHost)) return;
            for (CompletableFuture<Response> pending : new ArrayList<>(revalidations)) pending.cancel(true);
            revalidations.clear();
            revalidating.clear();
            target.evaluateJavascript("window.dispatchEvent(new CustomEvent('yuri.gui.refresh'))", null);
        }

        /** Background check after a cache hit; a changed answer refreshes the live document in place. */
        private void revalidate(Request request, String key) {
            if (!revalidating.add(key)) return;
            CompletableFuture<Response> read;
            try {
                read = fetchCacheable(request);
            } catch (ResourceFailure failure) {
                revalidating.remove(key);
                return;
            }
            revalidations.add(read);
            read.whenComplete((fresh, error) -> main.post(() -> {
                revalidations.remove(read);
                revalidating.remove(key);
                WebView target = web;
                ResponseCache cache = captured.responseCache;
                if (error != null || fresh == null || target == null || cache == null || !current.isCurrent(intent.expectedHost)) return;
                if (cache.store(key, fresh)) target.evaluateJavascript("window.dispatchEvent(new CustomEvent('yuri.gui.refresh'))", null);
            }));
        }

        /** Authoritative inventory or bundle read; bundles reuse persisted code via X-Yuri-Gui-Revision. */
        private CompletableFuture<Response> fetchCacheable(Request request) throws ResourceFailure {
            BundleCodeCache cache = captured.bundleCache;
            String pluginID = cache == null ? null : BundleCodeCache.pluginID(request);
            if (pluginID == null) {
                return lease.read(request).thenApply(result -> {
                    recordInventoryCountIfApplicable(request, result);
                    return result;
                });
            }
            BundleCodeCache.Entry cached = cache.read(pluginID);
            Request firstRequest = BundleCodeCache.withRevisionHeader(request, cached == null ? null : cached.token);
            return lease.read(firstRequest).thenCompose(first -> {
                Response materialized = BundleCodeCache.materialize(pluginID, cached, first, cache);
                if (materialized != null) return CompletableFuture.completedFuture(materialized);
                try {
                    return lease.read(BundleCodeCache.withRevisionHeader(request, null)).thenApply(fallback -> {
                        Response stored = BundleCodeCache.materialize(pluginID, null, fallback, cache);
                        return stored != null ? stored : fallback;
                    });
                } catch (ResourceFailure failure) {
                    return ResourceWebPreviewScope.failedFuture(failure);
                }
            });
        }

        private void startRead(WebMessagePort sender, String id, Map<String, Object> args) throws ResourceFailure {
            // The lossless pull lane is not wired on Android; never fake a chunk.
            String requestId = ResourceJson.text(args.get("id"));
            if (!args.keySet().equals(Set.of("name", "expectedHost", "id", "input")) || requestId == null
                    || !requestId.matches("[1-9][0-9]{0,15}") || reads.containsKey(requestId)) throw ResourceFailure.invalid();
            if (reads.size() >= 8) throw ResourceFailure.limit();
            Request request = Request.parse(args.get("input"));
            if (intent.inventoryOnly && !(request.method.equals("GET") && request.route.equals("/api/plugin"))) throw ResourceFailure.unsupported();
            CompletableFuture<Response> read = executeRead(request);
            reads.put(requestId, read);
            read.whenComplete((result, error) -> {
                Map<String, Object> value = error == null ? Map.of("status", result.status, "mime", result.mime,
                        "headers", result.headers, "base64", Base64.getEncoder().encodeToString(result.data)) : null;
                main.post(() -> {
                    if (!reads.remove(requestId, read)) return;
                    Throwable failure = error == null ? null : ResourceWebPreviewScope.unwrap(error);
                    reply(sender, id, failure == null, failure == null ? value
                            : failure instanceof ResourceFailure ? ((ResourceFailure) failure).code : "response");
                });
            });
        }

        private void reply(WebMessagePort sender, String id, boolean ok, Object value) {
            Map<String, Object> response = new LinkedHashMap<>();
            response.put("id", id);
            response.put("ok", ok);
            response.put("value", value);
            String message = ResourceJson.stringify(response, false);
            onMain(() -> {
                if (sender == port && current.isCurrent(intent.expectedHost)) sender.postMessage(new WebMessage(message));
            });
        }

        private void failed() {
            if (sheet == null) {
                terminate(ticket, null, ResourceFailure.response());
                return;
            }
            status.setVisibility(View.VISIBLE);
            loading.setVisibility(android.view.View.GONE);
            failureLabel.setVisibility(android.view.View.VISIBLE);
            retry.setVisibility(android.view.View.VISIBLE);
        }

        private void stopDocument() {
            WebView closing = web;
            web = null;
            if (port != null) port.close();
            port = null;
            for (CompletableFuture<Response> read : reads.values()) read.cancel(true);
            reads.clear();
            for (CompletableFuture<Response> read : new ArrayList<>(revalidations)) read.cancel(true);
            revalidations.clear();
            revalidating.clear();
            synchronized (this) {
                if (resolver != null) {
                    resolver.stop();
                    resolver = null;
                }
                if (device != null) {
                    device.stop();
                    device = null;
                }
            }
            if (closing != null) {
                closing.stopLoading();
                closing.setWebViewClient(new WebViewClient());
                closing.setWebChromeClient(null);
                removeView(closing);
                closing.destroy();
            }
        }

        void stop() {
            stopped = true;
            lease.close();
            stopDocument();
            GuiNetworkLeases.Lease active = networkLease;
            networkLease = null;
            networkMode = GuiPluginPreviewScope.NetworkMode.NONE;
            if (active != null) active.release();
        }
    }

    static byte[] readAll(File file, int limit) throws Exception {
        try (FileInputStream input = new FileInputStream(file)) {
            return readAll(input, limit);
        }
    }

    static byte[] readAll(java.io.InputStream input, int limit) throws Exception {
        byte[] data = new byte[limit + 1];
        int total = 0;
        while (total < data.length) {
            int count = input.read(data, total, data.length - total);
            if (count < 0) break;
            total += count;
        }
        if (total > limit) throw ResourceFailure.limit();
        return Arrays.copyOf(data, total);
    }
}
