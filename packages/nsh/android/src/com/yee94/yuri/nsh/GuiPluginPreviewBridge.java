package com.yee94.yuri.nsh;

import android.app.Activity;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.ContextThemeWrapper;
import android.view.Gravity;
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
import android.widget.ProgressBar;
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

        private Intent(String owner, RuntimeHostScope expectedHost, Kind kind, boolean inventoryOnly, String key,
                boolean explicitKind, String sessionID, String directory, String path, Context context) {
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
            fields.removeAll(Set.of("directory", "expectedHost", "owner", "context", "kind"));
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
                    if (directory == null || path == null || !valid(path) || !Set.of("path", "sessionId").containsAll(fields)) {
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
            return new Intent(owner, expected, kind, inventoryOnly, key, explicitKind, sessionID, directory, path, context);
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
        if (intent.kind != Intent.Kind.CATALOG || !args.keySet().equals(Set.of("name", "expectedHost", "apps", "enabledPluginCount"))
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
        return Map.of("apps", apps, "enabledPluginCount", count);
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
        GuiReader readGui;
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
            next.isHostResourceURL = isHostResourceURL;
            next.retire = retire;
            next.storage = storage;
            next.labels = context.labels;
            next.bootstrap = context.bootstrap();
            return next;
        }
    }

    /** App-owned paths enter here once; JS only selects its already admitted Host. */
    static final class Resources {
        private final Assets assets;
        private final File storageDirectory;
        private String selectedHost;
        private Storage selectedStorage;

        Resources(File stagedDirectory, File storageDirectory) throws Exception {
            if (!storageDirectory.isAbsolute()) throw ResourceFailure.invalid();
            this.assets = new Assets(stagedDirectory);
            this.storageDirectory = storageDirectory;
        }

        Capture capture(RuntimeHostScope expectedHost, Current isCurrent,
                ResourceWebPreviewScope.ResourceWebPreviewTransport resource, GuiReader readGui) throws Exception {
            if (!isCurrent.isCurrent(expectedHost) || !resource.isCurrent()) throw ResourceFailure.stale();
            Storage storage;
            if (expectedHost.hostID.equals(selectedHost) && selectedStorage != null) storage = selectedStorage;
            else {
                storage = new Storage(storageDirectory, expectedHost.hostID);
                selectedHost = expectedHost.hostID;
                selectedStorage = storage;
            }
            Capture capture = new Capture(expectedHost, isCurrent, resource,
                    (path, limit) -> {
                        Response stored = assets.read(path, limit);
                        return new Response(stored.status, stored.mime, stored.data, stored.headers);
                    });
            capture.storage = storage;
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
    private CaptureProvider provider = expectedHost -> {
        throw ResourceFailure.unavailable();
    };
    private boolean foreground = true;
    private NshHostReply completion;
    private Sheet sheet;
    private Surface surface;
    private Runnable deadline;

    private static final class Sheet {
        final String id = UUID.randomUUID().toString();
        final Ownership.Ticket ticket;
        Consumer<Throwable> finishClose;

        Sheet(Ownership.Ticket ticket) { this.ticket = ticket; }
    }

    public GuiPluginPreviewBridge(Activity activity, HostLeaseProvider leases, NshView view) {
        this.activity = activity;
        this.leases = leases;
        this.view = view;
    }

    /** MainActivity installs the same Runtime capture the other bridges use. */
    public void setCaptureProvider(CaptureProvider provider) { this.provider = provider; }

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
        view.handle("plugins.preview.sheetClosed", (data, reply) -> onMain(() -> {
            Map<String, Object> args = ResourceJson.object(data);
            String id = args == null ? null : ResourceJson.text(args.get("ticket"));
            if (id == null || !args.keySet().equals(Set.of("ticket"))) {
                reply.reject("invalid");
                return;
            }
            Sheet closed = sheet;
            if (closed != null && closed.id.equals(id)) {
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
            ticket = ownership.begin(data, provider, true);
        } catch (Exception failure) {
            reply.reject(ResourceBridge.messageOf(failure));
            return;
        }
        completion = reply;
        deadline = () -> terminate(ticket, null, ResourceFailure.response());
        main.postDelayed(deadline, ticket.intent.kind == Intent.Kind.FILE ? 120_000L : 30_000L);
        executor.execute(() -> {
            try {
                Response entry = ticket.captured.readAsset.read(ENTRY, GuiPluginPreviewScope.LIMIT);
                ResourceWebPreviewScope.validate(new ResourceWebPreviewScope.ResourceWebPreviewResponse(entry.status, entry.mime, entry.data), true);
                main.post(() -> prepare(ticket, entry));
            } catch (Exception failure) {
                main.post(() -> terminate(ticket, null, failure));
            }
        });
    }

    private void prepare(Ownership.Ticket ticket, Response entry) {
        if (!ownership.matches(ticket)) return;
        Capture captured = ticket.captured;
        Current current = expected -> ownership.matches(ticket) && captured.isCurrent.isCurrent(expected)
                && captured.resource.isCurrent();
        try {
            if (!current.isCurrent(ticket.intent.expectedHost)) throw ResourceFailure.stale();
            if (captured.readGui == null) throw ResourceFailure.unsupported();
            surface = new Surface(ticket, entry, current);
            surface.load();
        } catch (Exception failure) {
            terminate(ticket, null, failure);
        }
    }

    private void show(Ownership.Ticket ticket) {
        if (!ownership.matches(ticket) || sheet != null) return;
        Sheet requested = new Sheet(ticket);
        sheet = requested;
        clearDeadline();
        if (view.send("plugins.preview.sheet", Map.of("ticket", requested.id, "open", true))) {
            deadline = () -> terminate(ticket, null, ResourceFailure.unavailable());
            main.postDelayed(deadline, 5_000L);
        } else {
            sheet = null;
            terminate(ticket, null, ResourceFailure.unavailable());
        }
    }

    private final class SheetContent extends FrameLayout implements NshComponent {
        private String id;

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
                    || !ownership.matches(requested.ticket) || mounted == null || mounted.getParent() != null) return;
            addView(mounted, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
            clearDeadline();
        }

        @Override public void destroy() { removeAllViews(); }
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
        } else {
            closingSheet.finishClose = finish;
            if (view.send("plugins.preview.sheet", Map.of("ticket", closingSheet.id, "open", false))) {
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
        private final ProgressBar spinner;
        private final TextView failureLabel;
        private final Button retry;
        private final LinearLayout status;
        private volatile WebView web;
        private WebMessagePort port;
        private String entryURL;
        private GuiPluginResourceResolver resolver;
        private GuiPluginDeviceBridge device;
        private int bytes = 0;
        private int requests = 0;
        private final Map<String, CompletableFuture<Response>> reads = new HashMap<>();

        Surface(Ownership.Ticket ticket, Response initial, Current current) throws ResourceFailure {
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
            ContextThemeWrapper statusTheme = new ContextThemeWrapper(activity, "dark".equals(captured.bootstrap.mode)
                    ? android.R.style.Theme_Material : android.R.style.Theme_Material_Light);
            status = new LinearLayout(statusTheme);
            status.setOrientation(LinearLayout.VERTICAL);
            status.setGravity(Gravity.CENTER);
            spinner = new ProgressBar(statusTheme);
            failureLabel = new TextView(statusTheme);
            failureLabel.setText(labels.failed);
            retry = new Button(statusTheme);
            retry.setText(labels.retry);
            status.addView(spinner);
            status.addView(failureLabel);
            status.addView(retry);
            LayoutParams params = new LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            params.gravity = Gravity.CENTER;
            addView(status, params);
            retry.setOnClickListener(ignored -> load());
        }

        private boolean directNetwork() { return intent.kind != Intent.Kind.FILE && !intent.inventoryOnly; }

        void load() {
            if (!current.isCurrent(intent.expectedHost)) {
                terminate(ticket, null, ResourceFailure.stale());
                return;
            }
            stopDocument();
            synchronized (this) { bytes = 0; requests = 0; }
            String owner = UUID.randomUUID().toString();
            String origin = "https://" + owner + ".yuri-plugin.invalid";
            String handshake = UUID.randomUUID().toString();
            entryURL = origin + ENTRY;
            status.setVisibility(android.view.View.VISIBLE);
            spinner.setVisibility(android.view.View.VISIBLE);
            failureLabel.setVisibility(android.view.View.GONE);
            retry.setVisibility(android.view.View.GONE);
            WebView created = new WebView(getContext());
            WebSettings settings = created.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setDomStorageEnabled(true);
            settings.setDatabaseEnabled(false);
            settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
            settings.setSupportMultipleWindows(false);
            settings.setJavaScriptCanOpenWindowsAutomatically(false);
            settings.setMediaPlaybackRequiresUserGesture(true);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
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
            return directNetwork() && GuiPluginPreviewScope.externalHttps(url);
        }

        private boolean scopedResource(String path) {
            return intent.directory != null && (path.startsWith("/__gui/") || path.startsWith("/api/preview/proxy/"));
        }

        private WebResourceResponse intercept(WebView target, WebResourceRequest request, String origin, String owner, String handshake) {
            if (target != web || !current.isCurrent(intent.expectedHost)) return refused("invalid");
            String url = request.getUrl().toString();
            if (!url.startsWith(origin + "/")) {
                return directNetwork() && !request.isForMainFrame() && GuiPluginPreviewScope.externalHttps(url) ? null : refused("invalid");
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
                Map<String, String> headers = GuiPluginPreviewScope.responseHeaders(response, document, directNetwork(), origin);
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
                device = new GuiPluginDeviceBridge(activity, () -> current.isCurrent(intent.expectedHost),
                        event -> handleProgress(event));
            }
            return device;
        }

        private void handleProgress(Map<String, Object> event) {
            WebView target = web;
            if (target == null || !current.isCurrent(intent.expectedHost)) return;
            target.evaluateJavascript("window.dispatchEvent(new CustomEvent('yuri.gui.device.progress',"
                    + "{detail:" + ResourceJson.stringify(event, false) + "}))", null);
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
                    "source", labels.source, "preview", labels.preview));
            if (directNetwork()) value.put("network", Map.of("ready", true, "mode", "direct"));
            return value;
        }

        private void updateState(String phase) {
            switch (phase) {
                case "mounted":
                    if (intent.kind == Intent.Kind.CATALOG) break;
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
                    reply(sender, id, true, bridge.request(method, payload));
                } catch (ResourceFailure failure) {
                    reply(sender, id, false, failure.code);
                } catch (Exception failure) {
                    reply(sender, id, false, "GUI_PLUGIN_FAILED");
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
            CompletableFuture<Response> read = lease.read(request);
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
            spinner.setVisibility(android.view.View.GONE);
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
            lease.close();
            stopDocument();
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
