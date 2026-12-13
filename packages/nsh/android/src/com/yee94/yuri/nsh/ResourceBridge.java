package com.yee94.yuri.nsh;

import android.app.Activity;
import android.app.Dialog;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.pdf.PdfRenderer;
import android.media.MediaExtractor;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.view.DisplayCutout;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.MediaController;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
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

/**
 * Port of iOS `ResourceBridge`: read-only file and opaque contact-attachment
 * leases plus native present/save/share.
 *
 * Android differences, each an explicit failure instead of a silent success:
 * QuickLook/AVKit do not exist, so an image/PDF lease previews in a local
 * `Dialog` (PdfRenderer) and video/audio via `MediaPlayer`, using a private
 * local copy or a bounded Host-backed data source. System *share* needs a `FileProvider` declared by the app manifest
 * (`com.yee94.yuri.nsh.files`); without it the action fails instead of handing
 * out a `file://` URI that Android forbids.
 */
public final class ResourceBridge {
    static final String SHARE_AUTHORITY = "com.yee94.yuri.nsh.files";

    private static final class Lease {
        File file;
        HostLease transport;
        String kind;
        String preview;
        String sourcePath;
        String mime;
        ContactAttachment contact;
        RuntimeHostScope expectedHost;
        ResourceMediaSource media;
        ResourceMediaSource.Reader export;
        URI publicMedia;
        HttpURLConnection download;
        boolean exporting;
        boolean remoteMedia;
        long presentationRevision;
        boolean current() { return transport != null && transport.isCurrent(); }
    }

    private static final class Presenter {
        final String owner;
        final String registration;
        final RuntimeHostScope expectedHost;
        volatile boolean attached = true;

        Presenter(String owner, String registration, RuntimeHostScope expectedHost) {
            this.owner = owner;
            this.registration = registration;
            this.expectedHost = expectedHost;
        }
    }

    /** Opaque contact attachment descriptor: an owned route, never a Host path. */
    static final class ContactAttachment {
        final String route;
        final String generationRoute;
        final String assistantID;
        final String attachmentID;
        final Long generation;
        final String filename;
        final String name;
        final long size;
        final String sha256;
        final String mime;

        private ContactAttachment(String assistantID, String id, String digest, long size, String mime,
                String filename, String name, Long generation) {
            String encoded = ResourceWebPreviewScope.percentEncode(assistantID);
            this.route = "/api/yuri/assistants/" + encoded + "/contact/attachments/" + id;
            this.generationRoute = "/api/yuri/assistants/" + encoded + "/contact/messages?limit=1";
            this.assistantID = assistantID;
            this.attachmentID = id;
            this.sha256 = digest;
            this.size = size;
            this.mime = mime;
            this.filename = filename;
            this.name = name;
            this.generation = generation;
        }

        static ContactAttachment parse(Object input) throws ResourceFailure {
            Map<String, Object> source = ResourceJson.object(input);
            if (source == null) throw ResourceFailure.invalid();
            if (!source.keySet().equals(new HashSet<>(java.util.Arrays.asList("kind", "assistantID", "descriptor")))) throw ResourceFailure.invalid();
            if (!"contact".equals(ResourceJson.text(source.get("kind")))) throw ResourceFailure.invalid();
            String assistant = ResourceJson.text(source.get("assistantID"));
            if (assistant == null || assistant.isEmpty() || ResourceWebPreviewScope.utf8Length(assistant) > 256
                    || RuntimeHostText.hasControl(assistant)) throw ResourceFailure.invalid();
            Map<String, Object> descriptor = ResourceJson.object(source.get("descriptor"));
            if (descriptor == null) throw ResourceFailure.invalid();
            Set<String> allowed = new HashSet<>(java.util.Arrays.asList(
                    "type", "attachmentID", "sha256", "size", "mime", "filename", "generation"));
            if (!allowed.containsAll(descriptor.keySet())) throw ResourceFailure.invalid();
            if (!"file".equals(ResourceJson.text(descriptor.get("type")))) throw ResourceFailure.invalid();
            String id = ResourceJson.text(descriptor.get("attachmentID"));
            if (id == null || !id.matches("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")) throw ResourceFailure.invalid();
            String digest = ResourceJson.text(descriptor.get("sha256"));
            if (digest == null || !digest.matches("^[a-f0-9]{64}$")) throw ResourceFailure.invalid();
            Long size = ResourceJson.integer(descriptor.get("size"), 1, ResourceMediaPolicy.BINARY_LIMIT);
            if (size == null) throw ResourceFailure.invalid();
            String mime = ResourceJson.text(descriptor.get("mime"));
            if (mime == null || !mime.matches("^[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+$")) throw ResourceFailure.invalid();
            Object rawFilename = descriptor.get("filename");
            if (rawFilename != null && !(rawFilename instanceof String)) throw ResourceFailure.invalid();
            String filename = (String) rawFilename;
            String name = filename != null ? filename : id;
            if (name.isEmpty() || name.length() > 512 || ResourceWebPreviewScope.utf8Length(name) > 1024
                    || !name.equals(name.trim()) || name.contains("/") || name.contains("\\")
                    || name.contains("..") || RuntimeHostText.hasControl(name)) throw ResourceFailure.invalid();
            Long generation = null;
            if (descriptor.containsKey("generation")) {
                generation = ResourceJson.integer(descriptor.get("generation"), 0, 9007199254740991L);
                if (generation == null) throw ResourceFailure.invalid();
            }
            return new ContactAttachment(assistant, id, digest, size, mime, filename, name, generation);
        }

        Map<String, Object> descriptor() {
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("type", "file");
            value.put("attachmentID", attachmentID);
            value.put("sha256", sha256);
            value.put("size", size);
            value.put("mime", mime);
            if (filename != null) value.put("filename", filename);
            if (generation != null) value.put("generation", generation);
            return value;
        }

        /** Legacy descriptors keep their existing raw GET contract. */
        void validateGeneration(HostLease transport) throws Exception {
            if (generation == null) return;
            if (!transport.isCurrent()) throw ResourceFailure.stale();
            HostLease.RawResponse response = transport.read(generationRoute, ResourceMediaPolicy.TEXT_LIMIT).get();
            if (!transport.isCurrent()) throw ResourceFailure.stale();
            if (response.status != 200 || response.data.length > ResourceMediaPolicy.TEXT_LIMIT) throw ResourceFailure.stale();
            Map<String, Object> body = ResourceJson.object(ResourceJson.parse(new String(response.data, StandardCharsets.UTF_8)));
            if (body == null) throw ResourceFailure.stale();
            Long current = ResourceJson.integer(body.get("generation"), 0, 9007199254740991L);
            if (current == null || !current.equals(generation)) throw ResourceFailure.stale();
        }

        HostLease.RawResponse readVerified(int limit, HostLease transport) throws Exception {
            validateGeneration(transport);
            if (!transport.isCurrent()) throw ResourceFailure.stale();
            HostLease.RawResponse response = transport.read(route, limit).get();
            if (!transport.isCurrent()) throw ResourceFailure.stale();
            if (response.data.length > limit) throw ResourceFailure.stale();
            verify(response);
            validateGeneration(transport);
            return response;
        }

        void verify(HostLease.RawResponse response) throws Exception {
            if (response.status != 200 || response.data.length != size
                    || !response.mime.split(";", 2)[0].equals(mime)
                    || !sha256Hex(response.data).equals(sha256)) throw ResourceFailure.invalid();
        }
    }

    static final class ProjectIcon {
        static final int LIMIT = 5 * 1024 * 1024;
        private static final Set<String> IMAGE_TYPES = Set.of("image/png", "image/jpeg", "image/svg+xml", "image/webp", "image/x-icon");
        final String route;
        final Object remote;

        private ProjectIcon(String id, long version, Object remote) {
            route = "/api/projects/" + ResourceWebPreviewScope.percentEncode(id) + "/icon?v=" + version;
            this.remote = remote;
        }

        static ProjectIcon parse(Map<String, Object> source) throws ResourceFailure {
            String id = ResourceJson.text(source.get("projectID"));
            Long version = ResourceJson.integer(source.get("updatedAt"), 1, 9007199254740991L);
            if (!Set.of("kind", "projectID", "updatedAt", "remote").containsAll(source.keySet()) || !"projectIcon".equals(source.get("kind"))
                    || (source.containsKey("remote") && ResourceJson.object(source.get("remote")) == null)
                    || id == null || id.isEmpty() || ResourceWebPreviewScope.utf8Length(id) > 8192
                    || !id.equals(id.trim()) || Character.isSpaceChar(id.charAt(0)) || Character.isSpaceChar(id.charAt(id.length() - 1))
                    || id.equals(".") || id.equals("..") || RuntimeHostText.hasControl(id)
                    || id.contains("/") || id.contains("\\") || id.contains("%") || version == null) throw ResourceFailure.invalid();
            return new ProjectIcon(id, version, source.get("remote"));
        }

        static String imageSource(HostLease.RawResponse response) throws ResourceFailure {
            String type = response.mime.split(";", 2)[0].trim().toLowerCase(java.util.Locale.ROOT);
            if (response.status != 200 || response.data.length == 0 || response.data.length > LIMIT || !IMAGE_TYPES.contains(type)) {
                throw ResourceFailure.invalid();
            }
            return "data:" + type + ";base64," + java.util.Base64.getEncoder().encodeToString(response.data);
        }
    }

    private static final class ReadRequest {
        final String path;
        final String requestID;
        final RuntimeHostScope expectedHost;
        final ContactAttachment contact;
        final ProjectIcon projectIcon;
        final LinkedMedia media;

        private ReadRequest(String path, String requestID, RuntimeHostScope expectedHost, ContactAttachment contact, ProjectIcon projectIcon, LinkedMedia media) {
            this.path = path;
            this.requestID = requestID;
            this.expectedHost = expectedHost;
            this.contact = contact;
            this.projectIcon = projectIcon;
            this.media = media;
        }

        static ReadRequest parse(Object input) throws ResourceFailure {
            Map<String, Object> value = ResourceJson.object(input);
            if (value == null) throw ResourceFailure.invalid();
            Set<String> allowed = new HashSet<>(java.util.Arrays.asList("path", "source", "requestId", "expectedHost"));
            if (!allowed.containsAll(value.keySet())) throw ResourceFailure.invalid();
            if (value.get("source") != null && value.get("path") != null) throw ResourceFailure.invalid();
            Object rawSource = value.get("source");
            Map<String, Object> source = ResourceJson.object(rawSource);
            ProjectIcon projectIcon = source != null && "projectIcon".equals(source.get("kind")) ? ProjectIcon.parse(source) : null;
            LinkedMedia media = LinkedMedia.parse(source);
            ContactAttachment contact = rawSource == null || projectIcon != null || media != null ? null : ContactAttachment.parse(rawSource);
            String path = null;
            if (projectIcon == null) {
                path = media != null ? media.path : contact != null ? "/" + contact.name : ResourceJson.text(value.get("path"));
                if (path == null || !RuntimeHostText.isAbsoluteHostPath(path) || path.contains("\\") || RuntimeHostText.hasControl(path)) {
                    throw ResourceFailure.invalid();
                }
                for (String part : path.split("/", -1)) if (part.equals(".") || part.equals("..")) throw ResourceFailure.invalid();
            }
            Object rawRequest = value.get("requestId");
            if (rawRequest != null && !(rawRequest instanceof String)) throw ResourceFailure.invalid();
            String requestID = (String) rawRequest;
            if (requestID != null && (requestID.isEmpty() || ResourceWebPreviewScope.utf8Length(requestID) > 128)) {
                throw ResourceFailure.invalid();
            }
            return new ReadRequest(path, requestID, scope(value.get("expectedHost")), contact, projectIcon, media);
        }
    }

    private static final class LinkedMedia {
        final String path, mime, data, directory;
        final URI url;
        final Object target;

        private LinkedMedia(String path, String mime, String data, URI url, String directory, Object target) {
            this.path = path; this.mime = mime; this.data = data; this.url = url; this.directory = directory; this.target = target;
        }

        static LinkedMedia parse(Map<String, Object> source) throws ResourceFailure {
            String kind = source == null ? null : ResourceJson.text(source.get("kind"));
            if (kind == null || !Set.of("remoteFile", "remoteMedia", "inlineMedia", "publicMedia").contains(kind)) return null;
            String name = ResourceJson.text(source.get("name"));
            if (name == null || name.isEmpty() || ResourceWebPreviewScope.utf8Length(name) > 480 || name.contains("/")
                    || name.contains("\\") || name.equals(".") || name.equals("..") || RuntimeHostText.hasControl(name)) throw ResourceFailure.invalid();
            if (kind.equals("remoteMedia") || kind.equals("remoteFile")) {
                String path = ResourceJson.text(source.get("path")), directory = ResourceJson.text(source.get("directory"));
                Object target = source.get("target");
                if (!source.keySet().equals(Set.of("kind", "name", "path", "directory", "target")) || path == null || directory == null
                        || !RuntimeHostText.isAbsoluteHostPath(directory) || directory.contains("\\") || RuntimeHostText.hasControl(directory)
                        || java.util.Arrays.stream(directory.split("/", -1)).anyMatch(part -> part.equals(".") || part.equals(".."))
                        || !path.startsWith(directory.endsWith("/") ? directory : directory + "/") || ResourceJson.object(target) == null) throw ResourceFailure.invalid();
                return new LinkedMedia(path, "", null, null, directory, target);
            }
            String mime = ResourceJson.text(source.get("mime"));
            if (mime == null || mime.length() > 128 || !mime.isEmpty() && !mime.matches("(?:video|audio|image)/[a-z0-9][a-z0-9.+-]*")) throw ResourceFailure.invalid();
            if (kind.equals("inlineMedia")) {
                String data = ResourceJson.text(source.get("data"));
                if (!source.keySet().equals(Set.of("kind", "name", "mime", "data")) || mime.isEmpty() || data == null || data.isEmpty()
                        || data.length() > 5_592_408 || !isMedia(name, mime)) throw ResourceFailure.invalid();
                return new LinkedMedia("/" + name, mime, data, null, null, null);
            }
            String rawURL = ResourceJson.text(source.get("url"));
            if (!source.keySet().equals(Set.of("kind", "name", "mime", "url")) || rawURL == null || ResourceWebPreviewScope.utf8Length(rawURL) > 8192) throw ResourceFailure.invalid();
            try {
                URI url = new URI(rawURL);
                if (!("http".equalsIgnoreCase(url.getScheme()) || "https".equalsIgnoreCase(url.getScheme()))
                        || url.getHost() == null || url.getRawUserInfo() != null || !isMedia(url.getPath(), mime)) throw ResourceFailure.invalid();
                String query = url.getRawQuery();
                if (query != null) for (String item : query.split("&")) {
                    String key = java.net.URLDecoder.decode(item.split("=", 2)[0], StandardCharsets.UTF_8.name()).toLowerCase(java.util.Locale.ROOT);
                    if (Set.of("token", "oc_client_token", "yuri_url_token").contains(key)) throw ResourceFailure.invalid();
                }
                return new LinkedMedia("/" + name, mime, null, url, null, null);
            } catch (IOException | URISyntaxException | IllegalArgumentException invalid) {
                throw ResourceFailure.invalid();
            }
        }

        static boolean isMedia(String path, String mime) {
            String kind = ResourceMediaPolicy.kind(path, mime, false, false);
            return kind.equals("audio") || kind.equals("video") || kind.equals("image") || kind.equals("svg");
        }
    }

    private final Activity activity;
    private final HostLeaseProvider leases;
    private final NshView view;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newFixedThreadPool(2, runnable -> {
        Thread thread = new Thread(runnable, "yuri-resource");
        thread.setDaemon(true);
        return thread;
    });
    private final File folder;
    private final ResourceImageCache imageCache;
    private final Map<String, Lease> held = new HashMap<>();
    private final Map<String, CompletableFuture<?>> reads = new HashMap<>();
    private final Map<String, String> requests = new HashMap<>();
    private final Map<String, Presenter> presenters = new HashMap<>();
    private final Map<String, Map<String, Runnable>> leaseObservers = new HashMap<>();
    private volatile int generation;
    private volatile Runnable onClearCache;
    private String presented;
    private CompletableFuture<Object> completion;
    private Dialog dialog;
    private MediaPlayer player;
    private ResourceMediaSource.Reader playerSource;
    private MediaController mediaControls;
    private String presentedOwner;
    private ForegroundHold.Token documentHold;
    private ForegroundHold.WindowToken dialogHold;
    private Object mediaAction;

    public ResourceBridge(Activity activity, HostLeaseProvider leases, NshView view) {
        this.activity = activity;
        this.leases = leases;
        this.view = view;
        folder = new File(activity.getCacheDir(), "resources-" + UUID.randomUUID());
        imageCache = new ResourceImageCache(new File(activity.getCacheDir(), "yuri-resource-image-cache"));
    }

    public void retireAuthorization(String connectionID, String authorizationID) throws IOException {
        imageCache.retireAuthorization(connectionID, authorizationID);
    }

    public void clearImageCache() throws IOException {
        imageCache.clearAll();
    }

    public void install() {
        view.handle("resources.read", (data, reply) -> handleRead(data, reply));
        view.handle("resources.present", (data, reply) -> handlePresent(data, reply));
        view.handle("resources.release", (data, reply) -> {
            Map<String, Object> args = ResourceJson.object(data);
            String key = args == null ? null : ResourceJson.text(args.get("lease"));
            if (key != null) release(key);
            reply.resolve(true);
        });
        view.handle("resources.cancel", (data, reply) -> {
            Map<String, Object> args = ResourceJson.object(data);
            String request = args == null ? null : ResourceJson.text(args.get("requestId"));
            if (request != null) {
                CompletableFuture<?> read;
                synchronized (this) {
                    String ticket = requests.get(request);
                    read = ticket == null ? null : reads.get(ticket);
                }
                if (read != null) read.cancel(true);
            }
            reply.resolve(true);
        });
        view.handle("resources.close", (data, reply) -> {
            Map<String, Object> args = ResourceJson.object(data);
            String key = args == null ? null : ResourceJson.text(args.get("lease"));
            if (key == null) {
                reply.resolve(true);
                return;
            }
            // close() retires this exact presentation; image lease observers retire by release.
            cancelExport(key);
            if (key.equals(presented) && completion != null) closePresentation();
            reply.resolve(true);
        });
        view.handle("resources.clearCache", (data, reply) -> executor.execute(() -> {
            try {
                imageCache.clearAll();
                Runnable hook = onClearCache;
                if (hook != null) hook.run();
                main.post(() -> reply.resolve(true));
            } catch (Exception failure) {
                main.post(() -> reply.reject(messageOf(failure)));
            }
        }));
    }

    public void setOnClearCache(Runnable onClearCache) {
        this.onClearCache = onClearCache;
    }

    /** Host/authorization/generation change: revoke reads and presentations. */
    public void invalidate() {
        suspend();
        presenters.clear();
        List<String> keys;
        synchronized (this) { keys = new ArrayList<>(held.keySet()); }
        for (String key : keys) release(key);
    }

    public void shutdown() {
        executor.shutdownNow();
        deleteTree(folder);
    }

    /** Background stops playback and pending reads; a valid foreground lease can reopen. */
    private void suspend() {
        generation += 1;
        for (CompletableFuture<?> read : new ArrayList<>(reads.values())) read.cancel(true);
        List<String> observed;
        synchronized (this) {
            for (Lease lease : held.values()) cancelTransfer(lease);
            observed = new ArrayList<>(leaseObservers.keySet());
        }
        for (String key : observed) retireLeaseObservers(key);
        closePresentation();
    }

    // ---------------------------------------------------------------- handlers

    private void handleRead(Object data, NshHostReply reply) {
        if (executor.isShutdown()) { reply.reject("cancelled"); return; }
        ReadRequest request;
        HostLease transport;
        try {
            request = ReadRequest.parse(data);
            transport = leases.capture(request.expectedHost.toLeaseScope());
        } catch (ResourceFailure failure) {
            reply.reject(failure.getMessage());
            return;
        } catch (RuntimeHostScopeFailure failure) {
            reply.reject(failure.code);
            return;
        } catch (Exception failure) {
            reply.reject("runtime_host_unavailable");
            return;
        }
        if (!transport.isCurrent()) {
            reply.reject("runtime_host_scope_stale");
            return;
        }
        synchronized (this) {
            if (reads.size() >= 2) {
                reply.reject("正在读取其他文件，请稍后重试");
                return;
            }
            if (request.requestID != null && requests.containsKey(request.requestID)) {
                reply.reject("无效或重复的文件请求");
                return;
            }
        }
        String ticket = UUID.randomUUID().toString();
        int scope = generation;
        CompletableFuture<Object> task = new CompletableFuture<>();
        java.util.concurrent.Future<?> worker = executor.submit(() -> {
            try {
                Object value = read(request, scope, transport, task);
                if (!task.complete(value)) {
                    Map<String, Object> result = ResourceJson.object(value);
                    String key = result == null ? null : ResourceJson.text(result.get("lease"));
                    if (key != null) main.post(() -> release(key));
                }
            } catch (Exception failure) {
                task.completeExceptionally(failure);
            }
        });
        synchronized (this) {
            reads.put(ticket, task);
            if (request.requestID != null) requests.put(request.requestID, ticket);
        }
        task.whenComplete((result, error) -> {
            if (task.isCancelled()) worker.cancel(true);
            main.post(() -> {
                synchronized (this) {
                    reads.remove(ticket);
                    if (request.requestID != null) requests.remove(request.requestID);
                }
                if (error != null) {
                    reply.reject(messageOf(error));
                    return;
                }
                if (scope != generation || !transport.isCurrent()) {
                    Map<String, Object> value = ResourceJson.object(result);
                    String key = value == null ? null : ResourceJson.text(value.get("lease"));
                    if (key != null) release(key);
                    reply.reject("cancelled");
                    return;
                }
                reply.resolve(result);
            });
        });
    }

    private void handlePresent(Object data, NshHostReply reply) {
        if (executor.isShutdown()) { reply.reject("cancelled"); return; }
        Map<String, Object> args = ResourceJson.object(data);
        String key = args == null ? null : ResourceJson.text(args.get("lease"));
        String action = args == null ? null : ResourceJson.text(args.get("action"));
        String presenter = args == null ? null : ResourceJson.text(args.get("presentationOwner"));
        Lease lease;
        synchronized (this) { lease = key == null ? null : held.get(key); }
        if (lease == null || !lease.current()) {
            reply.reject("Host 已切换或文件已关闭，请重新加载");
            return;
        }
        if (action == null || !(action.equals("preview") || action.equals("save") || action.equals("share"))) {
            reply.reject("无效的文件操作");
            return;
        }
        Lease captured = lease;
        int scope = generation;
        long revision;
        synchronized (this) { revision = captured.presentationRevision; }
        CompletableFuture.runAsync(() -> {
            try {
                if (!"preview".equals(action) && (captured.media != null || captured.publicMedia != null)) materialize(key, captured, scope, revision);
                if (captured.contact != null) {
                    if (captured.transport == null) throw ResourceFailure.invalid();
                    captured.contact.readVerified((int) captured.contact.size, captured.transport);
                    Lease current;
                    synchronized (this) { current = held.get(key); }
                    if (current != captured || !captured.current()) throw ResourceFailure.stale();
                }
                Map<String, Object> request = new LinkedHashMap<>();
                request.put("lease", key);
                request.put("action", action);
                if (presenter != null) request.put("presentationOwner", presenter);
                main.post(() -> {
                    if (!presentationCurrent(captured, scope, revision)) reply.reject("cancelled");
                    else showPresentation(request, captured, reply);
                });
            } catch (Exception failure) {
                reply.reject(messageOf(failure));
            }
        }, executor);
    }

    private synchronized boolean presentationCurrent(Lease lease, int scope, long revision) {
        return scope == generation && revision == lease.presentationRevision && lease.current();
    }

    private synchronized void cancelExport(String key) {
        Lease lease = held.get(key);
        if (lease == null) return;
        lease.presentationRevision++;
        cancelTransfer(lease);
    }

    private void cancelTransfer(Lease lease) {
        if (lease.export != null) lease.export.close();
        if (lease.download != null) lease.download.disconnect();
    }

    private void emitProgress(String lease, String phase, long received, Long total, Integer percent) {
        NshView target = view;
        if (target == null || lease == null) return;
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("lease", lease);
        payload.put("phase", phase);
        payload.put("received", received);
        if (total != null && total > 0L) payload.put("total", total);
        payload.put("percent", percent == null ? null : Math.max(0, Math.min(100, percent)));
        main.post(() -> target.send("resources.progress", payload));
    }

    private void materialize(String key, Lease lease, int scope, long revision) throws Exception {
        materialize(key, lease, scope, revision, null);
    }

    private void materialize(String key, Lease lease, int scope, long revision, java.util.function.Consumer<Integer> onProgress) throws Exception {
        ResourceMediaSource.Reader reader = lease.media == null ? null : lease.media.reader();
        boolean exported;
        synchronized (this) {
            if (held.get(key) != lease || !presentationCurrent(lease, scope, revision)) throw ResourceFailure.stale();
            exported = lease.file.isFile();
            if (lease.exporting) throw new ResourceFailure("busy");
            lease.exporting = true;
            lease.export = reader;
        }
        File directory = lease.file.getParentFile();
        File partial = new File(directory, UUID.randomUUID().toString());
        final int[] lastPercent = new int[] { -2 };
        java.util.function.BiConsumer<Long, Long> report = (received, total) -> {
            Integer pct = (total != null && total > 0L) ? (int) Math.min(100L, (received * 100L) / total) : null;
            int sentinel = pct == null ? -1 : pct;
            if (sentinel == lastPercent[0]) return;
            lastPercent[0] = sentinel;
            emitProgress(key, "download", received, total, pct);
            if (onProgress != null) main.post(() -> onProgress.accept(pct));
        };
        try (ResourceMediaSource.Reader source = reader) {
            if (exported) {
                if (lease.remoteMedia && source != null) source.revalidate();
                report.accept(1L, 1L);
                return;
            }
            if (!directory.mkdirs() && !directory.isDirectory()) throw new IOException("Resource directory unavailable");
            try (FileOutputStream output = new FileOutputStream(partial)) {
                if (source == null) downloadMedia(lease, scope, revision, output, report);
                else {
                    report.accept(0L, lease.media.size);
                    byte[] buffer = new byte[64 * 1024];
                    long position = 0;
                    while (position < lease.media.size) {
                        if (!presentationCurrent(lease, scope, revision)) throw ResourceFailure.stale();
                        int count = source.readAt(position, buffer, 0, buffer.length);
                        output.write(buffer, 0, count);
                        position += count;
                        report.accept(position, lease.media.size);
                    }
                }
            }
            synchronized (this) {
                if (held.get(key) != lease || !presentationCurrent(lease, scope, revision)) throw ResourceFailure.stale();
                java.nio.file.Files.move(partial.toPath(), lease.file.toPath());
            }
            report.accept(1L, 1L);
        } finally {
            partial.delete();
            synchronized (this) {
                lease.export = null;
                lease.exporting = false;
                if (held.get(key) != lease) deleteTree(directory);
            }
        }
    }

    private void downloadMedia(Lease lease, int scope, long revision, FileOutputStream output,
            java.util.function.BiConsumer<Long, Long> report) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) lease.publicMedia.toURL().openConnection();
        connection.setConnectTimeout(30_000);
        connection.setReadTimeout(30_000);
        synchronized (this) {
            if (!presentationCurrent(lease, scope, revision)) throw ResourceFailure.stale();
            lease.download = connection;
        }
        try {
            if (connection.getResponseCode() != 200 || String.valueOf(connection.getContentType()).startsWith("text/html")) throw ResourceFailure.invalid();
            long contentLength = connection.getContentLengthLong();
            Long total = contentLength > 0L ? contentLength : null;
            long received = 0L;
            report.accept(0L, total);
            try (InputStream input = connection.getInputStream()) {
                byte[] buffer = new byte[64 * 1024];
                for (int count; (count = input.read(buffer)) != -1;) {
                    if (!presentationCurrent(lease, scope, revision)) throw ResourceFailure.stale();
                    output.write(buffer, 0, count);
                    received += count;
                    report.accept(received, total);
                }
            }
        } finally {
            synchronized (this) { lease.download = null; }
            connection.disconnect();
        }
    }

    private void showPresentation(Map<String, Object> args, Lease lease, NshHostReply reply) {
        String key = ResourceJson.text(args.get("lease"));
        synchronized (this) {
            if (held.get(key) != lease || !lease.current()) { reply.reject("cancelled"); return; }
        }
        String action = ResourceJson.text(args.get("action"));
        String owner = ResourceJson.text(args.get("presentationOwner"));
        if (owner != null) {
            Presenter registration = presenters.get(owner);
            if (registration == null || !registration.attached || !registration.expectedHost.equals(lease.expectedHost)) {
                reply.reject("请先关闭当前系统窗口");
                return;
            }
        }
        if (completion != null) {
            reply.reject("请先关闭当前系统窗口");
            return;
        }
        if ("preview".equals(action) && "unsupported".equals(lease.preview)) {
            reply.reject("此格式或编码没有可用的原生预览；可保存或分享原文件");
            return;
        }
        presentedOwner = owner;
        CompletableFuture<Object> pending = new CompletableFuture<>();
        completion = pending;
        presented = key;
        try {
            if ("save".equals(action)) {
                if (shouldSaveToGallery(lease.kind, Build.VERSION.SDK_INT)) {
                    saveGalleryPresentation(lease, pending);
                } else {
                    saveDocument(lease, pending);
                }
            } else if ("share".equals(action)) {
                shareDocument(lease, pending);
            } else {
                showPreviewDialog(key, lease, pending);
            }
        } catch (Exception failure) {
            finishPresentation(ResourceWebPreviewScope.unchecked(failure));
        }
        pending.whenComplete((value, error) -> {
            if (error == null) reply.resolve(value);
            else reply.reject(messageOf(error));
        });
    }

    private void saveGalleryPresentation(Lease lease, CompletableFuture<Object> pending) {
        if (executor.isShutdown()) {
            finishPresentation(ResourceWebPreviewScope.unchecked(ResourceFailure.stale()));
            return;
        }
        CompletableFuture.runAsync(() -> {
            try {
                saveToGallery(lease, () -> completion == pending && lease.current());
            } catch (Exception error) {
                main.post(() -> { if (completion == pending) finishPresentation(ResourceWebPreviewScope.unchecked(error)); });
                return;
            }
            main.post(() -> { if (completion == pending) finishPresentation(null, completed(true)); });
        }, executor);
    }

    private void saveToGallery(Lease lease, java.util.function.BooleanSupplier active) throws Exception {
        if (!active.getAsBoolean()) throw ResourceFailure.stale();
        if (!lease.file.isFile()) {
            throw new ResourceFailure("response", isChineseLocale() ? "文件暂不可用，请重试" : "File is temporarily unavailable. Please try again.");
        }
        boolean video = "video".equals(lease.kind);
        String mime = galleryMimeType(lease.kind, lease.mime, lease.file.getName());
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, lease.file.getName());
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH,
                (video ? Environment.DIRECTORY_MOVIES : Environment.DIRECTORY_PICTURES) + "/Yuri");
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        var resolver = activity.getContentResolver();
        Uri collection = video
                ? MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                : MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        Uri target;
        try {
            target = resolver.insert(collection, values);
        } catch (RuntimeException failure) {
            throw new ResourceFailure("save", isChineseLocale() ? "保存到相册失败" : "Failed to save to gallery");
        }
        if (target == null) {
            throw new ResourceFailure("save", isChineseLocale() ? "保存到相册失败" : "Failed to save to gallery");
        }
        try {
            copyFileToUri(lease.file, target, active);
            if (!active.getAsBoolean()) throw ResourceFailure.stale();
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            if (resolver.update(target, done, null, null) != 1) {
                throw new ResourceFailure("save", isChineseLocale() ? "保存到相册失败" : "Failed to save to gallery");
            }
        } catch (Exception failure) {
            deleteDestination(target);
            if (failure instanceof RuntimeException) {
                throw new ResourceFailure("save", isChineseLocale() ? "保存到相册失败" : "Failed to save to gallery");
            }
            throw failure;
        }
    }

    static boolean shouldSaveToGallery(String kind, int sdkInt) {
        return sdkInt >= Build.VERSION_CODES.Q && ("image".equals(kind) || "video".equals(kind));
    }

    static String galleryMimeType(String kind, String mime, String fileName) {
        String base = normalizedMimeBase(mime);
        if ("image".equals(kind) && base != null && base.startsWith("image/") && !"image/svg+xml".equals(base)) {
            return base;
        }
        if ("video".equals(kind) && base != null && base.startsWith("video/")) {
            return base;
        }
        String ext = ResourceMediaPolicy.extension(fileName == null ? "" : fileName);
        if ("image".equals(kind)) {
            switch (ext) {
                case "jpg":
                case "jpeg":
                    return "image/jpeg";
                case "png":
                    return "image/png";
                case "gif":
                    return "image/gif";
                case "webp":
                    return "image/webp";
                case "heic":
                    return "image/heic";
                case "heif":
                    return "image/heif";
                case "bmp":
                    return "image/bmp";
                case "tiff":
                case "tif":
                    return "image/tiff";
                default:
                    return "image/png";
            }
        }
        switch (ext) {
            case "mp4":
            case "m4v":
                return "video/mp4";
            case "mov":
                return "video/quicktime";
            case "webm":
                return "video/webm";
            case "ogv":
            case "ogg":
                return "video/ogg";
            default:
                return "video/mp4";
        }
    }

    private void saveDocument(Lease lease, CompletableFuture<Object> pending) {
        Intent intent = createSaveIntent(lease);
        documentHold = new ForegroundHold.Token();
        SaveRequest.pending = uri -> {
            if (completion != pending || !lease.current() || executor.isShutdown()) return;
            if (uri == null) {
                finishPresentation(null, completed(false));
                return;
            }
            CompletableFuture.runAsync(() -> {
                try {
                    copyFileToUri(lease.file, uri, () -> completion == pending && lease.current());
                } catch (Exception error) {
                    main.post(() -> { if (completion == pending) finishPresentation(ResourceWebPreviewScope.unchecked(error)); });
                    return;
                }
                main.post(() -> { if (completion == pending) finishPresentation(null, completed(true)); });
            }, executor);
        };
        try {
            activity.startActivityForResult(intent, SaveRequest.REQUEST_CODE);
        } catch (RuntimeException failure) {
            finishPresentation(ResourceWebPreviewScope.unchecked(failure));
        }
    }

    private void shareDocument(Lease lease, CompletableFuture<Object> pending) {
        // Android forbids file:// URIs since API 24; ResourceShareProvider is that provider.
        if (!canShare()) {
            finishPresentation(ResourceWebPreviewScope.unchecked(new ResourceFailure(
                    "unsupported", "系统分享需要应用声明 FileProvider：" + SHARE_AUTHORITY)));
            return;
        }
        Uri uri = ResourceShareProvider.uriFor(activity, lease.file);
        if (uri == null) {
            finishPresentation(ResourceWebPreviewScope.unchecked(new ResourceFailure("unsupported", "系统分享不可用")));
            return;
        }
        Intent intent = createShareIntent(lease, uri);
        documentHold = new ForegroundHold.Token();
        ShareRequest.pending = result -> {
            if (completion == pending) finishPresentation(null, completed(result == Activity.RESULT_OK));
        };
        try {
            activity.startActivityForResult(Intent.createChooser(intent, null), ShareRequest.REQUEST_CODE);
        } catch (RuntimeException failure) {
            finishPresentation(ResourceWebPreviewScope.unchecked(failure));
        }
    }

    private boolean canShare() {
        return activity.getPackageManager().resolveContentProvider(SHARE_AUTHORITY, 0) != null;
    }

    private static Intent createSaveIntent(Lease lease) {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(documentMimeType(lease.mime));
        intent.putExtra(Intent.EXTRA_TITLE, lease.file.getName());
        return intent;
    }

    private static Intent createShareIntent(Lease lease, Uri uri) {
        Intent intent = new Intent(Intent.ACTION_SEND);
        intent.setType(shareMimeType(lease.mime));
        intent.putExtra(Intent.EXTRA_STREAM, uri);
        intent.setClipData(android.content.ClipData.newRawUri(lease.file.getName(), uri));
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        return intent;
    }

    static String documentMimeType(String mime) {
        String base = normalizedMimeBase(mime);
        return base == null ? "application/octet-stream" : base;
    }

    static String shareMimeType(String mime) {
        String base = normalizedMimeBase(mime);
        return base == null ? "*/*" : base;
    }

    private static String normalizedMimeBase(String mime) {
        if (mime == null) return null;
        int semi = mime.indexOf(';');
        String trimmed = (semi >= 0 ? mime.substring(0, semi) : mime).trim().toLowerCase(java.util.Locale.ROOT);
        int slash = trimmed.indexOf('/');
        if (slash <= 0 || slash != trimmed.lastIndexOf('/') || slash >= trimmed.length() - 1) return null;
        for (int index = 0; index < trimmed.length(); index++) {
            if (Character.isWhitespace(trimmed.charAt(index))) return null;
        }
        return trimmed;
    }

    private void copyFileToUri(File source, Uri destination, java.util.function.BooleanSupplier active) throws Exception {
        if (!active.getAsBoolean()) throw ResourceFailure.stale();
        if (!source.isFile()) throw new ResourceFailure("response", isChineseLocale() ? "文件暂不可用，请重试" : "File is temporarily unavailable. Please try again.");
        java.io.OutputStream opened;
        try {
            try {
                opened = activity.getContentResolver().openOutputStream(destination, "wt");
            } catch (Exception ignored) {
                opened = activity.getContentResolver().openOutputStream(destination);
            }
            if (opened == null) throw new IOException("no output");
            try (FileInputStream input = new FileInputStream(source); java.io.OutputStream output = opened) {
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = input.read(buffer)) > 0) {
                    if (!active.getAsBoolean()) throw ResourceFailure.stale();
                    output.write(buffer, 0, count);
                }
                output.flush();
            }
            if (!active.getAsBoolean()) throw ResourceFailure.stale();
        } catch (Exception failure) {
            deleteDestination(destination);
            throw failure;
        }
    }

    private void deleteDestination(Uri destination) {
        try {
            activity.getContentResolver().delete(destination, null, null);
        } catch (RuntimeException ignored) {
            // Preserve the original failure.
        }
    }

    private void showPreviewDialog(String key, Lease lease, CompletableFuture<Object> pending) {
        Dialog sheet = new Dialog(activity, android.R.style.Theme_Material_NoActionBar_Fullscreen);
        FrameLayout root = new FrameLayout(activity);
        root.setBackgroundColor(0xff000000);
        boolean media = "video".equals(lease.kind) || "audio".equals(lease.kind);
        View content = media ? mediaView(sheet, lease, pending) : buildPreview(lease);
        root.addView(content, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (media) {
            ImageView closeButton = createMediaActionButton("close", isChineseLocale() ? "关闭" : "Close");
            closeButton.setOnClickListener(ignored -> finishPresentation(null, completed(false)));
            FrameLayout.LayoutParams closeParams = new FrameLayout.LayoutParams(dp(40), dp(40));
            closeParams.gravity = Gravity.TOP | Gravity.END;
            closeParams.topMargin = dp(8);
            closeParams.rightMargin = dp(12);
            root.addView(closeButton, closeParams);

            MediaSaveRingDrawable saveDrawable = new MediaSaveRingDrawable();
            FrameLayout saveHit = new FrameLayout(activity);
            saveHit.setContentDescription(isChineseLocale() ? "保存文件" : "Save file");
            saveHit.setFocusable(true);
            saveHit.setClickable(true);
            ImageView saveCircle = new ImageView(activity);
            GradientDrawable saveBg = new GradientDrawable();
            saveBg.setShape(GradientDrawable.OVAL);
            saveBg.setColor(0xeb666666);
            saveCircle.setBackground(saveBg);
            saveCircle.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
            saveCircle.setPadding(dp(8), dp(8), dp(8), dp(8));
            saveCircle.setImageDrawable(saveDrawable);
            FrameLayout.LayoutParams circleParams = new FrameLayout.LayoutParams(dp(32), dp(32), Gravity.CENTER);
            saveHit.addView(saveCircle, circleParams);
            saveHit.setOnClickListener(ignored -> performMediaSave(key, lease, pending, saveHit, saveDrawable));

            FrameLayout.LayoutParams saveParams = new FrameLayout.LayoutParams(dp(36), dp(36));
            saveParams.gravity = Gravity.BOTTOM | Gravity.END;
            saveParams.bottomMargin = dp(12);
            saveParams.rightMargin = dp(12);
            root.addView(saveHit, saveParams);

            root.setOnApplyWindowInsetsListener((view, insets) -> {
                closeParams.topMargin = topInsetOf(insets) + dp(8);
                closeButton.setLayoutParams(closeParams);
                saveParams.bottomMargin = bottomInsetOf(insets) + dp(12);
                saveHit.setLayoutParams(saveParams);
                return insets;
            });
        } else {
            TextView done = new TextView(activity);
            done.setText("✕");
            done.setTextSize(22f);
            done.setTextColor(0xffffffff);
            done.setPadding(dp(16), dp(12), dp(16), dp(12));
            done.setOnClickListener(ignored -> finishPresentation(null, completed(false)));
            FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            params.gravity = Gravity.TOP | Gravity.END;
            root.addView(done, params);
        }
        sheet.setContentView(root);
        sheet.setOnCancelListener(ignored -> finishPresentation(null, completed(false)));
        sheet.setOnDismissListener(ignored -> { if (completion == pending) finishPresentation(null, completed(false)); });
        dialog = sheet;
        dialogHold = new ForegroundHold.WindowToken();
        sheet.show();
        root.requestApplyInsets();
    }

    private static int topInsetOf(WindowInsets insets) {
        if (insets == null) return 0;
        if (Build.VERSION.SDK_INT >= 30) {
            return insets.getInsets(WindowInsets.Type.statusBars() | WindowInsets.Type.displayCutout()).top;
        }
        int top = insets.getSystemWindowInsetTop();
        DisplayCutout cutout = insets.getDisplayCutout();
        if (cutout != null) top = Math.max(top, cutout.getSafeInsetTop());
        return top;
    }

    private static int bottomInsetOf(WindowInsets insets) {
        if (insets == null) return 0;
        if (Build.VERSION.SDK_INT >= 30) {
            return insets.getInsets(WindowInsets.Type.navigationBars() | WindowInsets.Type.displayCutout()).bottom;
        }
        int bottom = insets.getSystemWindowInsetBottom();
        DisplayCutout cutout = insets.getDisplayCutout();
        if (cutout != null) bottom = Math.max(bottom, cutout.getSafeInsetBottom());
        return bottom;
    }

    private ImageView createMediaActionButton(String icon, String label) {
        ImageView button = new ImageView(activity);
        GradientDrawable background = new GradientDrawable();
        background.setShape(GradientDrawable.OVAL);
        background.setColor(0xeb666666);
        button.setBackground(background);
        button.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        button.setPadding(dp(10), dp(10), dp(10), dp(10));
        button.setImageDrawable(mediaIconDrawable(icon));
        button.setContentDescription(label);
        button.setFocusable(true);
        button.setClickable(true);
        return button;
    }

    private void performMediaSave(String key, Lease lease, CompletableFuture<Object> pending,
            View saveHit, MediaSaveRingDrawable drawable) {
        if (completion != pending || mediaAction != null || documentHold != null || executor.isShutdown()) return;
        if (drawable.isSaved()) return;
        if (!lease.current()) {
            showToast(isChineseLocale() ? "Host 已切换或文件已关闭，请重新加载" : "Host changed or file closed. Please reload.");
            return;
        }
        Object token = new Object();
        mediaAction = token;
        int scope = generation;
        long revision;
        synchronized (this) { revision = lease.presentationRevision; }
        saveHit.setEnabled(false);
        drawable.setSaving(null);

        Runnable spinTick = new Runnable() {
            @Override
            public void run() {
                if (completion != pending || mediaAction != token || !drawable.isSpinning()) return;
                drawable.advanceSpin();
                main.postDelayed(this, 32);
            }
        };
        main.postDelayed(spinTick, 32);

        Runnable restore = () -> {
            if (mediaAction != token) return;
            mediaAction = null;
            main.removeCallbacks(spinTick);
            saveHit.setEnabled(true);
            drawable.setIdle();
        };

        CompletableFuture.runAsync(() -> {
            try {
                if (lease.media != null || lease.publicMedia != null) {
                    materialize(key, lease, scope, revision, percent -> {
                        if (completion != pending || mediaAction != token) return;
                        drawable.setSaving(percent);
                    });
                } else {
                    main.post(() -> {
                        if (completion == pending && mediaAction == token) drawable.setSaving(100);
                    });
                }
                if (lease.contact != null) {
                    if (lease.transport == null) throw ResourceFailure.invalid();
                    lease.contact.readVerified((int) lease.contact.size, lease.transport);
                }
                synchronized (this) {
                    if (held.get(key) != lease || !presentationCurrent(lease, scope, revision)) throw ResourceFailure.stale();
                }
                if (!lease.file.isFile()) {
                    throw new ResourceFailure("response", isChineseLocale() ? "文件暂不可用，请重试" : "File is temporarily unavailable. Please try again.");
                }
                if (shouldSaveToGallery(lease.kind, Build.VERSION.SDK_INT)) {
                    saveToGallery(lease, () -> completion == pending && mediaAction == token && presentationCurrent(lease, scope, revision));
                    main.post(() -> {
                        if (completion != pending || mediaAction != token) return;
                        mediaAction = null;
                        main.removeCallbacks(spinTick);
                        saveHit.setEnabled(false);
                        drawable.setSaved();
                    });
                    return;
                }
                main.post(() -> {
                    if (completion != pending || mediaAction != token || !presentationCurrent(lease, scope, revision)) {
                        restore.run();
                        return;
                    }
                    pausePlayerForSystemSheet();
                    launchEmbeddedSave(lease, pending, token, scope, revision, saveHit, drawable, restore);
                });
            } catch (Exception failure) {
                main.post(() -> {
                    if (completion != pending || mediaAction != token) return;
                    restore.run();
                    if (!isCancellationFailure(failure)) {
                        showToast((isChineseLocale() ? "保存失败：" : "Save failed: ") + messageOf(failure));
                    }
                });
            }
        }, executor);
    }

    private void pausePlayerForSystemSheet() {
        if (mediaControls != null) mediaControls.hide();
        if (player != null) {
            try {
                if (player.isPlaying()) player.pause();
            } catch (IllegalStateException ignored) {
                // player not started or already released
            }
        }
    }

    private void launchEmbeddedSave(Lease lease, CompletableFuture<Object> pending, Object token,
            int scope, long revision, View saveHit, MediaSaveRingDrawable drawable, Runnable restore) {
        Intent intent = createSaveIntent(lease);
        ForegroundHold.Token hold = new ForegroundHold.Token();
        documentHold = hold;
        SaveRequest.pending = uri -> {
            hold.release();
            if (documentHold == hold) documentHold = null;
            if (completion != pending || mediaAction != token || !presentationCurrent(lease, scope, revision) || executor.isShutdown()) {
                restore.run();
                return;
            }
            if (uri == null) {
                restore.run();
                return;
            }
            CompletableFuture.runAsync(() -> {
                try {
                    copyFileToUri(lease.file, uri, () -> completion == pending && mediaAction == token && presentationCurrent(lease, scope, revision));
                } catch (Exception failure) {
                    main.post(() -> {
                        if (completion != pending || mediaAction != token) return;
                        restore.run();
                        if (!isCancellationFailure(failure)) {
                            showToast((isChineseLocale() ? "保存失败：" : "Save failed: ") + messageOf(failure));
                        }
                    });
                    return;
                }
                main.post(() -> {
                    if (completion != pending || mediaAction != token) return;
                    mediaAction = null;
                    saveHit.setEnabled(false);
                    drawable.setSaved();
                });
            }, executor);
        };
        try {
            activity.startActivityForResult(intent, SaveRequest.REQUEST_CODE);
        } catch (RuntimeException failure) {
            SaveRequest.pending = null;
            hold.release();
            if (documentHold == hold) documentHold = null;
            restore.run();
            showToast((isChineseLocale() ? "保存失败：" : "Save failed: ") + messageOf(failure));
        }
    }

    private final class MediaSaveRingDrawable extends Drawable {
        private static final int MODE_IDLE = 0;
        private static final int MODE_SAVING = 1;
        private static final int MODE_SAVED = 2;

        private final Paint strokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint trackPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF oval = new RectF();
        private int mode = MODE_IDLE;
        private Integer percent;
        private float spinAngle;

        MediaSaveRingDrawable() {
            float strokeWidth = Math.max(1.8f, activity.getResources().getDisplayMetrics().density * 2.0f);
            strokePaint.setColor(0xffffffff);
            strokePaint.setStyle(Paint.Style.STROKE);
            strokePaint.setStrokeWidth(strokeWidth);
            strokePaint.setStrokeCap(Paint.Cap.ROUND);
            strokePaint.setStrokeJoin(Paint.Join.ROUND);

            trackPaint.setColor(0x40ffffff);
            trackPaint.setStyle(Paint.Style.STROKE);
            trackPaint.setStrokeWidth(strokeWidth);

            fillPaint.setColor(0xffffffff);
            fillPaint.setStyle(Paint.Style.FILL);
        }

        boolean isSaved() { return mode == MODE_SAVED; }
        boolean isSpinning() { return mode == MODE_SAVING && percent == null; }

        void setIdle() {
            mode = MODE_IDLE;
            percent = null;
            invalidateSelf();
        }

        void setSaving(Integer pct) {
            mode = MODE_SAVING;
            percent = pct == null ? null : Math.max(0, Math.min(100, pct));
            invalidateSelf();
        }

        void setSaved() {
            mode = MODE_SAVED;
            percent = 100;
            invalidateSelf();
        }

        void advanceSpin() {
            spinAngle = (spinAngle + 14f) % 360f;
            invalidateSelf();
        }

        @Override
        public void draw(Canvas canvas) {
            Rect bounds = getBounds();
            float size = Math.min(bounds.width(), bounds.height());
            if (size <= 0f) return;
            float scale = size / 24f;
            float ox = bounds.left + (bounds.width() - size) * 0.5f;
            float oy = bounds.top + (bounds.height() - size) * 0.5f;

            if (mode == MODE_SAVING) {
                float r = 9f * scale;
                float cx = ox + 12f * scale;
                float cy = oy + 12f * scale;
                oval.set(cx - r, cy - r, cx + r, cy + r);
                canvas.drawOval(oval, trackPaint);
                if (percent == null) {
                    canvas.drawArc(oval, -90f + spinAngle, 90f, false, strokePaint);
                } else if (percent > 0) {
                    canvas.drawArc(oval, -90f, 360f * (percent / 100f), false, strokePaint);
                }
                return;
            }

            if (mode == MODE_SAVED) {
                Path check = new Path();
                check.moveTo(ox + 5.5f * scale, oy + 12.5f * scale);
                check.lineTo(ox + 10f * scale, oy + 17f * scale);
                check.lineTo(ox + 18.5f * scale, oy + 7.5f * scale);
                canvas.drawPath(check, strokePaint);
                return;
            }

            // Filled download icon matching WebView's download-2-fill.
            Path arrow = new Path();
            arrow.moveTo(ox + 10f * scale, oy + 3f * scale);
            arrow.lineTo(ox + 14f * scale, oy + 3f * scale);
            arrow.lineTo(ox + 14f * scale, oy + 9f * scale);
            arrow.lineTo(ox + 19f * scale, oy + 9f * scale);
            arrow.lineTo(ox + 12f * scale, oy + 16f * scale);
            arrow.lineTo(ox + 5f * scale, oy + 9f * scale);
            arrow.lineTo(ox + 10f * scale, oy + 9f * scale);
            arrow.close();
            canvas.drawPath(arrow, fillPaint);

            Path tray = new Path();
            tray.moveTo(ox + 4f * scale, oy + 12f * scale);
            tray.lineTo(ox + 4f * scale, oy + 19f * scale);
            tray.lineTo(ox + 20f * scale, oy + 19f * scale);
            tray.lineTo(ox + 20f * scale, oy + 12f * scale);
            tray.lineTo(ox + 22f * scale, oy + 12f * scale);
            tray.lineTo(ox + 22f * scale, oy + 20.5f * scale);
            tray.lineTo(ox + 2f * scale, oy + 20.5f * scale);
            tray.lineTo(ox + 2f * scale, oy + 12f * scale);
            tray.close();
            canvas.drawPath(tray, fillPaint);
        }

        @Override public void setAlpha(int alpha) {
            strokePaint.setAlpha(alpha);
            trackPaint.setAlpha(Math.round(alpha * 0.25f));
            fillPaint.setAlpha(alpha);
        }
        @Override public void setColorFilter(ColorFilter colorFilter) {
            strokePaint.setColorFilter(colorFilter);
            trackPaint.setColorFilter(colorFilter);
            fillPaint.setColorFilter(colorFilter);
        }
        @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
    }

    private static boolean isCancellationFailure(Throwable error) {
        String message = messageOf(error);
        return "stale".equals(message) || "cancelled".equals(message);
    }

    private boolean isChineseLocale() {
        java.util.Locale locale = activity.getResources().getConfiguration().getLocales().get(0);
        return locale != null && "zh".equalsIgnoreCase(locale.getLanguage());
    }

    private void showToast(String text) {
        if (text == null || text.isEmpty() || activity.isFinishing() || activity.isDestroyed()) return;
        Toast.makeText(activity, text, Toast.LENGTH_SHORT).show();
    }

    private Drawable mediaIconDrawable(String icon) {
        float strokeWidth = Math.max(1.8f, activity.getResources().getDisplayMetrics().density * 1.9f);
        return new Drawable() {
            private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            {
                paint.setColor(0xffffffff);
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(strokeWidth);
                paint.setStrokeCap(Paint.Cap.ROUND);
                paint.setStrokeJoin(Paint.Join.ROUND);
            }

            @Override
            public void draw(Canvas canvas) {
                Rect bounds = getBounds();
                float size = Math.min(bounds.width(), bounds.height());
                if (size <= 0f) return;
                float scale = size / 24f;
                float ox = bounds.left + (bounds.width() - size) * 0.5f;
                float oy = bounds.top + (bounds.height() - size) * 0.5f;
                Path path = new Path();
                if ("save".equals(icon)) {
                    path.moveTo(ox + 12f * scale, oy + 4f * scale);
                    path.lineTo(ox + 12f * scale, oy + 15f * scale);
                    path.moveTo(ox + 7.5f * scale, oy + 10.5f * scale);
                    path.lineTo(ox + 12f * scale, oy + 15f * scale);
                    path.lineTo(ox + 16.5f * scale, oy + 10.5f * scale);
                    path.moveTo(ox + 5f * scale, oy + 15.5f * scale);
                    path.lineTo(ox + 5f * scale, oy + 19f * scale);
                    path.lineTo(ox + 19f * scale, oy + 19f * scale);
                    path.lineTo(ox + 19f * scale, oy + 15.5f * scale);
                } else if ("share".equals(icon)) {
                    path.moveTo(ox + 12f * scale, oy + 15f * scale);
                    path.lineTo(ox + 12f * scale, oy + 4f * scale);
                    path.moveTo(ox + 7.5f * scale, oy + 8.5f * scale);
                    path.lineTo(ox + 12f * scale, oy + 4f * scale);
                    path.lineTo(ox + 16.5f * scale, oy + 8.5f * scale);
                    path.moveTo(ox + 5f * scale, oy + 14.5f * scale);
                    path.lineTo(ox + 5f * scale, oy + 19f * scale);
                    path.lineTo(ox + 19f * scale, oy + 19f * scale);
                    path.lineTo(ox + 19f * scale, oy + 14.5f * scale);
                } else if ("check".equals(icon)) {
                    path.moveTo(ox + 5.5f * scale, oy + 12.5f * scale);
                    path.lineTo(ox + 10f * scale, oy + 17f * scale);
                    path.lineTo(ox + 18.5f * scale, oy + 7.5f * scale);
                } else {
                    path.moveTo(ox + 6.5f * scale, oy + 6.5f * scale);
                    path.lineTo(ox + 17.5f * scale, oy + 17.5f * scale);
                    path.moveTo(ox + 17.5f * scale, oy + 6.5f * scale);
                    path.lineTo(ox + 6.5f * scale, oy + 17.5f * scale);
                }
                canvas.drawPath(path, paint);
            }

            @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); }
            @Override public void setColorFilter(ColorFilter colorFilter) { paint.setColorFilter(colorFilter); }
            @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
        };
    }

    private View buildPreview(Lease lease) {
        if ("svg".equals(lease.kind)) {
            ResourceSVGImageComponent.View image = new ResourceSVGImageComponent.View(activity, svgResolver());
            Map<String, Object> config = new LinkedHashMap<>();
            config.put("lease", presented);
            config.put("expectedHost", lease.expectedHost.publicValue());
            config.put("active", true);
            image.update(config);
            return image;
        }
        if ("image".equals(lease.kind) || "pdf".equals(lease.kind)) {
            if ("pdf".equals(lease.kind)) {
                ScrollView scroll = new ScrollView(activity);
                android.widget.LinearLayout column = new android.widget.LinearLayout(activity);
                column.setOrientation(android.widget.LinearLayout.VERTICAL);
                scroll.addView(column);
                try (ParcelFileDescriptor descriptor = ParcelFileDescriptor.open(lease.file, ParcelFileDescriptor.MODE_READ_ONLY);
                        PdfRenderer renderer = new PdfRenderer(descriptor)) {
                    int pages = Math.min(renderer.getPageCount(), 50);
                    for (int index = 0; index < pages; index++) {
                        try (PdfRenderer.Page page = renderer.openPage(index)) {
                            int width = page.getWidth();
                            int height = page.getHeight();
                            Bitmap bitmap = Bitmap.createBitmap(Math.max(1, width), Math.max(1, height), Bitmap.Config.ARGB_8888);
                            bitmap.eraseColor(0xffffffff);
                            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                            ImageView view = new ImageView(activity);
                            view.setImageBitmap(bitmap);
                            view.setAdjustViewBounds(true);
                            column.addView(view, new android.widget.LinearLayout.LayoutParams(
                                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
                        }
                    }
                } catch (Exception unreadable) {
                    return message("此 PDF 无法由系统原生呈现；可保存或分享原文件");
                }
                return scroll;
            }
            ImageView view = new ImageView(activity);
            view.setScaleType(ImageView.ScaleType.FIT_CENTER);
            // Decode the private original with the shared bounded sampler, never full size.
            try {
                view.setImageBitmap(ResourceRasterImageComponent.decode(lease.file).bitmap);
            } catch (IOException undecodable) {
                return message("无法显示此图片；可保存或分享原文件");
            }
            return view;
        }
        return message("此格式没有可用的原生预览；可保存或分享原文件");
    }

    private View mediaView(Dialog sheet, Lease lease, CompletableFuture<Object> pending) {
        FrameLayout content = new FrameLayout(sheet.getContext());
        SurfaceView video = "video".equals(lease.kind) ? new SurfaceView(sheet.getContext()) : null;
        if (video != null) {
            content.addView(video, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
            video.getHolder().addCallback(new SurfaceHolder.Callback() {
                @Override public void surfaceCreated(SurfaceHolder holder) {
                    if (completion == pending && player != null) {
                        try { player.setDisplay(holder); } catch (IllegalStateException ignored) {}
                    }
                }
                @Override public void surfaceDestroyed(SurfaceHolder holder) {
                    if (completion == pending && player != null) {
                        try { player.setDisplay(null); } catch (IllegalStateException ignored) {}
                    }
                }
                @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {}
            });
        } else {
            TextView label = message(lease.file.getName());
            label.setGravity(Gravity.CENTER);
            content.addView(label, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        }
        ResourceMediaSource.Reader reader = lease.media == null ? null : lease.media.reader();
        playerSource = reader;
        executor.execute(() -> {
            MediaPlayer candidate = new MediaPlayer();
            try {
                if (reader != null) candidate.setDataSource(reader);
                else if (lease.publicMedia != null) candidate.setDataSource(lease.publicMedia.toString());
                else candidate.setDataSource(lease.file.getAbsolutePath());
                main.post(() -> {
                    if (completion != pending || !lease.current()) { candidate.release(); return; }
                    player = candidate;
                    if (video != null && video.getHolder().getSurface().isValid()) candidate.setDisplay(video.getHolder());
                    candidate.setOnErrorListener((ignored, what, extra) -> { mediaFailed(pending); return true; });
                    candidate.setOnVideoSizeChangedListener((ignored, width, height) -> {
                        if (video == null || width <= 0 || height <= 0) return;
                        float scale = Math.min((float) content.getWidth() / width, (float) content.getHeight() / height);
                        if (scale > 0) video.setLayoutParams(new FrameLayout.LayoutParams(Math.round(width * scale), Math.round(height * scale), Gravity.CENTER));
                    });
                    candidate.setOnPreparedListener(ready -> {
                        if (completion != pending) return;
                        MediaController controls = new MediaController(sheet.getContext());
                        mediaControls = controls;
                        controls.setAnchorView(content);
                        controls.setMediaPlayer(new MediaController.MediaPlayerControl() {
                            @Override public void start() { ready.start(); }
                            @Override public void pause() { ready.pause(); }
                            @Override public int getDuration() { return ready.getDuration(); }
                            @Override public int getCurrentPosition() { return ready.getCurrentPosition(); }
                            @Override public void seekTo(int position) { ready.seekTo(position); }
                            @Override public boolean isPlaying() { return ready.isPlaying(); }
                            @Override public int getBufferPercentage() { return 0; }
                            @Override public boolean canPause() { return true; }
                            @Override public boolean canSeekBackward() { return true; }
                            @Override public boolean canSeekForward() { return true; }
                            @Override public int getAudioSessionId() { return ready.getAudioSessionId(); }
                        });
                        controls.setEnabled(true);
                        controls.show(0);
                        View.OnClickListener show = ignored -> controls.show(0);
                        content.setOnClickListener(show);
                        if (video != null) video.setOnClickListener(show);
                        ready.setOnCompletionListener(ignored -> controls.show(0));
                    });
                    try { candidate.prepareAsync(); }
                    catch (IllegalStateException failure) { mediaFailed(pending); }
                });
            } catch (IOException | RuntimeException failure) {
                candidate.release();
                main.post(() -> mediaFailed(pending));
            }
        });
        return content;
    }

    private void mediaFailed(CompletableFuture<Object> pending) {
        if (completion == pending) finishPresentation(new ResourceFailure("response", "媒体播放失败；原文件保留，可重试、保存或分享"));
    }

    private TextView message(String text) {
        TextView view = new TextView(activity);
        view.setText(text);
        view.setTextColor(0xffffffff);
        view.setPadding(dp(24), dp(24), dp(24), dp(24));
        return view;
    }

    private int dp(int value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }

    private static Map<String, Object> completed(boolean value) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("completed", value);
        return result;
    }

    private void finishPresentation(Throwable failure) {
        finishPresentation(failure, null);
    }

    private void finishPresentation(Throwable failure, Object value) {
        CompletableFuture<Object> pending = completion;
        completion = null;
        mediaAction = null;
        String key = presented;
        if (key != null) cancelExport(key);
        if (documentHold != null) {
            documentHold.release();
            documentHold = null;
            SaveRequest.pending = null;
            ShareRequest.pending = null;
        }
        if (dialogHold != null) {
            dialogHold.release();
            dialogHold = null;
        }
        presented = null;
        presentedOwner = null;
        if (mediaControls != null) { mediaControls.hide(); mediaControls = null; }
        if (playerSource != null) { playerSource.close(); playerSource = null; }
        if (player != null) {
            try {
                player.stop();
            } catch (IllegalStateException ignored) {
                // already stopped
            }
            player.release();
            player = null;
        }
        if (dialog != null) {
            Dialog closing = dialog;
            dialog = null;
            closing.dismiss();
        }
        if (pending != null) {
            if (failure != null) pending.completeExceptionally(failure);
            else pending.complete(value);
        }
        if (key != null) {
            // A release requested during presentation is applied after the real dismissal.
            if (pendingRelease.remove(key)) release(key);
        }
    }

    private final Set<String> pendingRelease = new HashSet<>();

    /** Dismiss the exact presented lease; the pending present reply settles once. */
    private void closePresentation() {
        finishPresentation(ResourceWebPreviewScope.unchecked(new ResourceFailure("cancelled")), null);
    }

    // ------------------------------------------------------------- lease surface

    void release(String key) {
        cancelExport(key);
        Lease lease;
        Map<String, Runnable> observers;
        synchronized (this) {
            if (key.equals(presented)) {
                pendingRelease.add(key);
                lease = null;
            } else {
                lease = held.remove(key);
            }
            observers = leaseObservers.remove(key);
        }
        notifyLeaseObservers(observers);
        if (lease == null) return;
        deleteTree(lease.file.getParentFile());
    }

    /**
     * Only opaque local leases reach an image view; contact descriptors never do.
     * The resolver has no Host request capability of its own.
     */
    ResourceSVGImageComponent.Resolve svgResolver() {
        return new ResourceSVGImageComponent.Resolve() {
            @Override public ResourceSVGImageComponent.Asset resolve(String key, RuntimeHostScope expectedHost) throws Exception {
                Lease lease = imageLease(key, "svg", expectedHost);
                return new ResourceSVGImageComponent.Asset(lease.file, lease.transport, null);
            }

            @Override public Runnable observe(String key, Runnable retire) {
                return observeLease(key, retire);
            }
        };
    }

    /** Raster originals never cross QuickJS: the view decodes the private lease in place. */
    ResourceRasterImageComponent.Resolve rasterResolver() {
        return new ResourceRasterImageComponent.Resolve() {
            @Override public ResourceRasterImageComponent.Asset resolve(String key, RuntimeHostScope expectedHost) throws Exception {
                Lease lease = imageLease(key, "image", expectedHost);
                return new ResourceRasterImageComponent.Asset(lease.file, lease.transport, null);
            }

            @Override public Runnable observe(String key, Runnable retire) {
                return observeLease(key, retire);
            }
        };
    }

    private Lease imageLease(String key, String kind, RuntimeHostScope expectedHost) throws ResourceFailure {
        Lease lease;
        synchronized (this) { lease = held.get(key); }
        if (lease == null || !kind.equals(lease.kind) || !lease.expectedHost.equals(expectedHost) || !lease.current()) {
            throw ResourceFailure.invalid();
        }
        return lease;
    }

    Runnable observeLease(String key, Runnable retire) {
        final String ticket = UUID.randomUUID().toString();
        final Map<String, Runnable> observers;
        synchronized (this) {
            if (held.containsKey(key) && !pendingRelease.contains(key)) {
                observers = leaseObservers.computeIfAbsent(key, ignored -> new HashMap<>());
                observers.put(ticket, retire);
            } else {
                observers = null;
            }
        }
        if (observers == null) {
            retire.run();
            return () -> {};
        }
        return () -> {
            synchronized (this) {
                if (leaseObservers.get(key) != observers) return;
                observers.remove(ticket);
                if (observers.isEmpty()) leaseObservers.remove(key);
            }
        };
    }

    private void retireLeaseObservers(String key) {
        Map<String, Runnable> observers;
        synchronized (this) { observers = leaseObservers.remove(key); }
        notifyLeaseObservers(observers);
    }

    private static void notifyLeaseObservers(Map<String, Runnable> observers) {
        if (observers == null) return;
        for (Runnable retire : observers.values()) retire.run();
    }

    /** Original bounded read for the inline HTML document; no reload of the file. */
    Map<String, Object> htmlInitial(String key, String path, RuntimeHostScope expectedHost) throws Exception {
        Lease lease;
        synchronized (this) { lease = held.get(key); }
        if (lease == null || !"text".equals(lease.kind) || !path.equals(lease.sourcePath)
                || !lease.expectedHost.equals(expectedHost) || !lease.current()
                || !ResourceMediaPolicy.isHtmlPath(lease.file.getName())) throw ResourceFailure.invalid();
        byte[] data = readBounded(lease.file, ResourceWebPreviewScope.RESPONSE_LIMIT);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("mime", lease.mime);
        result.put("data", data);
        return result;
    }

    void registerPresenter(String owner, String registration, RuntimeHostScope expectedHost) throws Exception {
        HostLease transport = leases.capture(expectedHost.toLeaseScope());
        if (!transport.isCurrent()) throw ResourceFailure.invalid();
        synchronized (this) {
            Presenter existing = presenters.get(owner);
            if (existing != null && !existing.registration.equals(registration)) throw ResourceFailure.invalid();
            presenters.put(owner, new Presenter(owner, registration, expectedHost));
        }
    }

    void markPresenterDetached(String owner, String registration) {
        synchronized (this) {
            Presenter existing = presenters.get(owner);
            if (existing != null && existing.registration.equals(registration)) existing.attached = false;
        }
    }

    void unregisterPresenter(String owner, String registration) {
        synchronized (this) {
            Presenter existing = presenters.get(owner);
            if (existing == null || !existing.registration.equals(registration)) return;
            presenters.remove(owner);
        }
        if (owner.equals(presentedOwner) && completion != null) closePresentation();
    }

    boolean ownsPresentation(String owner) {
        return completion != null && owner != null && owner.equals(presentedOwner);
    }

    boolean hasPresentedOwner() { return completion != null && presentedOwner != null; }

    /** Dismiss the presentation this exact presenter owns; false when another owner holds it. */
    boolean dismissOwnedPresentation(String owner) {
        synchronized (this) {
            if (completion == null || owner == null || !owner.equals(presentedOwner)) return false;
        }
        closePresentation();
        return true;
    }

    // -------------------------------------------------------------- read pipeline

    private static String authorizationIDOf(HostLease transport) {
        if (transport instanceof NotificationHostScope.Authorization auth) return auth.authorizationID();
        return null;
    }

    private static boolean isImmutablePromptAttachment(ReadRequest request, String path) {
        if (request.contact != null || request.media != null || path == null) return false;
        String[] parts = path.split("/");
        boolean hasPromptAttachments = false;
        for (String part : parts) {
            if (part.startsWith("yuri-prompt-")) return true;
            if ("prompt-attachments".equals(part)) hasPromptAttachments = true;
        }
        return hasPromptAttachments && parts.length >= 3;
    }

    private Map<String, Object> adoptCachedImage(ReadRequest request, String path, int scope, HostLease transport,
                                                 ResourceImageCache.CachedImage cached) throws Exception {
        String key = UUID.randomUUID().toString();
        String fileName = path.substring(path.lastIndexOf('/') + 1);
        if (fileName.isEmpty()) fileName = "resource";
        File directory = new File(folder, key);
        File file = new File(directory, fileName);
        try {
            imageCache.materialize(cached.originalFile, file);
            synchronized (this) {
                if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
                if (held.size() >= 32) throw new ResourceFailure("busy", "打开文件过多，请关闭部分预览后重试");
                Lease lease = new Lease();
                lease.file = file;
                lease.transport = transport;
                lease.kind = cached.kind;
                lease.preview = cached.preview;
                lease.sourcePath = request.contact == null ? request.path : null;
                lease.mime = cached.mime;
                lease.contact = request.contact;
                lease.expectedHost = request.expectedHost;
                held.put(key, lease);
            }
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("kind", cached.kind);
            result.put("lease", key);
            result.put("size", (long) cached.size);
            result.put("preview", cached.preview);
            if (request.contact == null && cached.statSize != null && cached.statMtimeMs != null && cached.statIsBinary != null) {
                Map<String, Object> stat = new LinkedHashMap<>();
                stat.put("size", cached.statSize);
                stat.put("mtimeMs", cached.statMtimeMs);
                stat.put("isBinary", cached.statIsBinary);
                result.put("stat", stat);
            }
            if (cached.thumbnail != null) result.put("thumbnail", cached.thumbnail);
            if (cached.width != null && cached.height != null && cached.width > 0 && cached.height > 0) {
                result.put("width", cached.width);
                result.put("height", cached.height);
            }
            return result;
        } catch (Exception failure) {
            deleteTree(directory);
            throw failure;
        }
    }

    private Object read(ReadRequest request, int scope, HostLease transport, CompletableFuture<?> task) throws Exception {
        if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
        int cacheEpoch = imageCache.currentEpoch();
        String cacheConnectionID = request.expectedHost.hostID;
        String cacheAuthorizationID = authorizationIDOf(transport);
        if (request.projectIcon != null) {
            ProjectIcon icon = request.projectIcon;
            String remoteTag = icon.remote == null ? "" : NativeHandlersJson.stringify(icon.remote);
            String iconKey = ResourceImageCache.entryKey("projectIcon", icon.route, remoteTag);
            ResourceImageCache.CachedIcon cachedIcon = imageCache.lookupProjectIcon(cacheConnectionID, cacheAuthorizationID, iconKey);
            if (cachedIcon != null) {
                try {
                    String image = ProjectIcon.imageSource(new HostLease.RawResponse(200, cachedIcon.mime, cachedIcon.data));
                    if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
                    return image;
                } catch (ResourceFailure cancelled) {
                    if ("cancelled".equals(cancelled.code)) throw cancelled;
                } catch (Exception ignored) { /* Fall through to live Host read. */ }
            }
            int iconEpoch = imageCache.currentEpoch();
            HostLease.RawResponse response = icon.remote == null ? transport.read(icon.route, ProjectIcon.LIMIT).get()
                : transport.readRemoteProjectIcon(icon.remote, icon.route, ProjectIcon.LIMIT);
            if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
            String image = ProjectIcon.imageSource(response);
            imageCache.storeProjectIcon(cacheConnectionID, cacheAuthorizationID, iconKey, response.mime, response.data, ProjectIcon.LIMIT, iconEpoch);
            return image;
        }
        String path = request.path;
        int count;
        synchronized (this) { count = held.size(); }
        if (count >= 32) throw new ResourceFailure("busy", "打开文件过多，请关闭部分预览后重试");
        LinkedMedia linked = request.media;
        if (linked != null && linked.url != null) {
            String key = UUID.randomUUID().toString();
            Lease lease = new Lease();
            lease.file = new File(new File(folder, key), path.substring(1));
            lease.kind = ResourceMediaPolicy.kind(linked.url.getPath(), linked.mime, false, false);
            lease.preview = ("audio".equals(lease.kind) || "video".equals(lease.kind)) ? "avkit" : "quicklook";
            lease.mime = linked.mime.isEmpty() ? "application/octet-stream" : linked.mime;
            lease.transport = transport;
            lease.expectedHost = request.expectedHost;
            lease.publicMedia = linked.url;
            holdMedia(key, lease, scope);
            return Map.of("kind", lease.kind, "lease", key, "size", 0, "preview", lease.preview);
        }
        HostLease.RemoteMedia remote = linked != null && linked.target != null ? transport.remoteMedia(linked.target, linked.directory) : null;
        boolean immutablePromptAttachment = isImmutablePromptAttachment(request, path);
        String cacheKey = null;
        if (request.contact != null) {
            cacheKey = ResourceImageCache.entryKey("contact", request.contact.assistantID, request.contact.attachmentID,
                    request.contact.sha256, Long.toString(request.contact.size), request.contact.mime, request.contact.name);
        } else if (linked == null) {
            cacheKey = ResourceImageCache.entryKey("file", path);
        } else if (linked.target != null) {
            cacheKey = ResourceImageCache.entryKey("remoteFile", linked.directory, NativeHandlersJson.stringify(linked.target), path);
        }
        if (immutablePromptAttachment && cacheKey != null) {
            String pathKind = ResourceMediaPolicy.kind(path, "", false, false);
            if ("image".equals(pathKind) || "svg".equals(pathKind)) {
                ResourceImageCache.CachedImage cached = imageCache.lookupResource(cacheConnectionID, cacheAuthorizationID, cacheKey, null, null);
                if (cached != null) {
                    if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
                    try { return adoptCachedImage(request, path, scope, transport, cached); }
                    catch (Exception ignored) { /* Fall through to live Host read on local materialize error. */ }
                }
            }
        }
        String encodedPath = ResourceWebPreviewScope.percentEncode(path);
        Map<String, Object> metadata;
        if (request.contact != null) {
            metadata = new LinkedHashMap<>();
            metadata.put("isFile", true);
            metadata.put("size", request.contact.size);
            metadata.put("isBinary", !request.contact.mime.startsWith("text/") && !request.contact.mime.equals("application/json"));
        } else if (linked != null && linked.data != null) {
            metadata = Map.of("isFile", true, "isBinary", true, "mimeType", linked.mime);
        } else {
            HostLease.RawResponse stat = remote != null ? remote.stat(path)
                : transport.read("/api/fs/stat?path=" + encodedPath, ResourceMediaPolicy.STAT_LIMIT).get();
            if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
            if (stat.status < 200 || stat.status >= 300 || stat.data.length > ResourceMediaPolicy.STAT_LIMIT) {
                throw new ResourceFailure("response", "无法读取文件属性，请检查文件权限与 Host 连接后重试");
            }
            Map<String, Object> fields = ResourceJson.object(ResourceJson.parse(new String(stat.data, StandardCharsets.UTF_8)));
            if (fields == null || !Boolean.TRUE.equals(fields.get("isFile"))) {
                throw new ResourceFailure("response", "无法读取文件属性，请检查文件权限与 Host 连接后重试");
            }
            metadata = fields;
        }
        boolean binary = Boolean.TRUE.equals(metadata.get("isBinary"));
        String mime = request.contact == null ? ResourceJson.text(metadata.get("mimeType")) : request.contact.mime;
        String initialKind = ResourceMediaPolicy.kind(path, mime, binary, false);
        if (("image".equals(initialKind) || "svg".equals(initialKind)) && cacheKey != null) {
            if (request.contact != null) {
                ResourceImageCache.CachedImage cached = imageCache.lookupResource(cacheConnectionID, cacheAuthorizationID, cacheKey, null, null);
                if (cached != null) {
                    request.contact.validateGeneration(transport);
                    if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
                    try { return adoptCachedImage(request, path, scope, transport, cached); }
                    catch (Exception ignored) {}
                }
            } else if (!immutablePromptAttachment) {
                Double statSizeNum = ResourceJson.number(metadata.get("size"));
                Double statMtimeNum = ResourceJson.number(metadata.get("mtimeMs"));
                if (statSizeNum != null && statMtimeNum != null) {
                    ResourceImageCache.CachedImage cached = imageCache.lookupResource(cacheConnectionID, cacheAuthorizationID, cacheKey,
                            statSizeNum.longValue(), statMtimeNum);
                    if (cached != null) {
                        if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
                        try { return adoptCachedImage(request, path, scope, transport, cached); }
                        catch (Exception ignored) {}
                    }
                }
            }
        }
        int limit = ResourceMediaPolicy.readLimit(request.path, initialKind);
        Double declaredSize = ResourceJson.number(metadata.get("size"));
        boolean binaryDownload = initialKind.equals("binary") && declaredSize != null && declaredSize > 0;
        boolean rangedMedia = (initialKind.equals("video") || initialKind.equals("audio"))
                && (remote != null || declaredSize != null && declaredSize > ResourceMediaPolicy.BINARY_LIMIT);
        if (request.contact == null && (binaryDownload || rangedMedia)) {
            if (declaredSize == null || declaredSize <= 0 || declaredSize != Math.floor(declaredSize) || declaredSize > 9007199254740991d) throw ResourceFailure.invalid();
            return readMediaRange(path, declaredSize.longValue(), metadata, request.expectedHost, scope, transport, task,
                remote != null ? remote::range : transport::readMediaRange, remote != null, binaryDownload);
        }
        if (declaredSize != null && declaredSize > limit) {
            throw new ResourceFailure("limit", "文件超过原生预览限制：文本 1 MB，HTML 8 MiB，其他文件 25 MiB；未下载文件");
        }
        String route = request.contact != null ? request.contact.route
                : "/api/fs/raw?path=" + encodedPath;
        HostLease.RawResponse response;
        if (request.contact != null) {
            try {
                response = request.contact.readVerified(limit, transport);
            } catch (ResourceFailure failure) {
                throw failure;
            }
        } else if (linked != null && linked.data != null) {
            byte[] decoded;
            try { decoded = java.util.Base64.getDecoder().decode(linked.data); }
            catch (IllegalArgumentException invalid) { throw ResourceFailure.invalid(); }
            if (decoded.length == 0 || decoded.length > 4 * 1024 * 1024) throw ResourceFailure.invalid();
            response = new HostLease.RawResponse(200, linked.mime, decoded);
        } else if (remote != null) {
            response = remote.read(path, limit);
        } else {
            response = transport.read(route, limit).get();
        }
        if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
        if (response.status != 200) {
            throw new ResourceFailure("response", "文件读取失败 (HTTP " + response.status + ")；原有预览保留，可重试");
        }
        if (response.data.length > limit) {
            throw new ResourceFailure("limit", "文件超过原生预览限制：文本 1 MB，HTML 8 MiB，其他文件 25 MiB；未保存不完整文件");
        }
        if (response.mime.toLowerCase(java.util.Locale.ROOT).startsWith("text/html") && !ResourceMediaPolicy.isHtmlPath(path)) {
            throw new ResourceFailure("response", "Host 返回了 HTML 而非所需文件");
        }
        String kind = ResourceMediaPolicy.kind(path, response.mime, binary, ResourceMediaPolicy.containsNull(response.data));
        String key = UUID.randomUUID().toString();
        String fileName = path.substring(path.lastIndexOf('/') + 1);
        if (fileName.isEmpty()) fileName = "resource";
        File directory = new File(folder, key);
        if (!directory.mkdirs() && !directory.isDirectory()) throw new ResourceFailure("response", "无法创建临时目录");
        File file = new File(directory, fileName);
        try (FileOutputStream output = new FileOutputStream(file)) {
            output.write(response.data);
            output.getFD().sync();
        } catch (IOException failure) {
            deleteTree(directory);
            throw failure;
        }
        try {
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("kind", kind);
            result.put("lease", key);
            result.put("size", (long) response.data.length);
            if (request.contact == null && metadata.get("size") != null
                    && metadata.get("mtimeMs") != null && metadata.get("isBinary") != null) {
                Map<String, Object> stat = new LinkedHashMap<>();
                stat.put("size", metadata.get("size"));
                stat.put("mtimeMs", metadata.get("mtimeMs"));
                stat.put("isBinary", metadata.get("isBinary"));
                result.put("stat", stat);
            }
            String preview = "unsupported";
            if (kind.equals("image") && probeImage(file)) preview = "quicklook";
            if (kind.equals("pdf") && probePdf(file)) preview = "quicklook";
            if (kind.equals("svg")) preview = "svg-image";
            if (kind.equals("video") || kind.equals("audio")) {
                if (probeMedia(file)) preview = "avkit";
                else result.put("previewError", "此媒体编码或容器无法由系统原生播放；可保存或分享原文件");
            }
            result.put("preview", preview);
            if (kind.equals("text") && response.data.length <= ResourceMediaPolicy.TEXT_LIMIT) {
                String text = utf8(response.data);
                if (text == null) throw new ResourceFailure("invalid", "文件不是有效的 UTF-8 文本，可按二进制文件导出");
                result.put("text", text);
            }
            byte[] thumbnailBytes = null;
            Integer decodedWidth = null;
            Integer decodedHeight = null;
            if (kind.equals("image")) {
                thumbnailBytes = thumbnailBytes(file);
                if (thumbnailBytes == null) throw new ResourceFailure("response", "无法生成缩略图");
                result.put("thumbnail", "data:image/jpeg;base64," + android.util.Base64.encodeToString(thumbnailBytes, android.util.Base64.NO_WRAP));
                // Optional intrinsic display size so a fullscreen owner can fit before decode.
                int[] display = ResourceRasterImageComponent.readDisplaySize(file);
                if (display != null && display[0] > 0 && display[1] > 0) {
                    decodedWidth = display[0];
                    decodedHeight = display[1];
                    result.put("width", display[0]);
                    result.put("height", display[1]);
                }
            }
            if (request.contact != null) request.contact.validateGeneration(transport);
            synchronized (this) {
                if (scope != generation || !transport.isCurrent()) throw new ResourceFailure("cancelled");
                if (held.size() >= 32) throw new ResourceFailure("busy", "打开文件过多，请关闭部分预览后重试");
                Lease lease = new Lease();
                lease.file = file;
                lease.transport = transport;
                lease.kind = kind;
                lease.preview = preview;
                lease.sourcePath = request.contact == null ? request.path : null;
                lease.mime = response.mime;
                lease.contact = request.contact;
                lease.expectedHost = request.expectedHost;
                held.put(key, lease);
            }
            if (("image".equals(kind) || "svg".equals(kind)) && cacheKey != null) {
                Long statSize = request.contact == null && metadata.get("size") instanceof Number ? ((Number) metadata.get("size")).longValue() : null;
                Double statMtime = request.contact == null ? ResourceJson.number(metadata.get("mtimeMs")) : null;
                Boolean statIsBinary = request.contact == null && metadata.get("isBinary") instanceof Boolean ? (Boolean) metadata.get("isBinary") : null;
                imageCache.storeResource(cacheConnectionID, cacheAuthorizationID, cacheKey, fileName, kind, response.mime, preview,
                        response.data, thumbnailBytes, decodedWidth, decodedHeight, statSize, statMtime, statIsBinary, cacheEpoch);
            }
            return result;
        } catch (Exception failure) {
            deleteTree(directory);
            throw failure;
        }
    }

    private String probePlayback(ResourceMediaSource media, CompletableFuture<?> task) throws Exception {
        try (ResourceMediaSource.Reader reader = media.reader()) {
            task.whenComplete((value, failure) -> { if (task.isCancelled()) reader.close(); });
            if (task.isCancelled()) throw ResourceFailure.stale();
            MediaExtractor extractor = new MediaExtractor();
            String preview;
            try {
                extractor.setDataSource(reader);
                preview = extractor.getTrackCount() > 0 ? "avkit" : "unsupported";
            } catch (IOException unreadable) {
                preview = "unsupported";
            } finally {
                extractor.release();
            }
            if (reader.failure != null) throw reader.failure;
            return preview;
        }
    }

    private Map<String, Object> readMediaRange(String path, long size, Map<String, Object> metadata,
                                                RuntimeHostScope expectedHost, int scope, HostLease transport, CompletableFuture<?> task,
                                                ResourceMediaSource.Read read, boolean remote, boolean binary) throws Exception {
        ResourceMediaSource media = ResourceMediaSource.open(transport, path, size, read, binary);
        String preview = binary ? "unsupported" : probePlayback(media, task);
        String key = UUID.randomUUID().toString();
        Lease lease = new Lease();
        lease.file = new File(new File(folder, key), path.substring(path.lastIndexOf('/') + 1));
        lease.sourcePath = path;
        lease.kind = ResourceMediaPolicy.kind(path, media.mime, true, false);
        lease.preview = preview;
        lease.mime = media.mime;
        lease.transport = transport;
        lease.expectedHost = expectedHost;
        lease.media = media;
        lease.remoteMedia = remote;
        holdMedia(key, lease, scope);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("kind", lease.kind);
        result.put("lease", key);
        result.put("size", size);
        result.put("preview", preview);
        if (metadata.get("mtimeMs") != null && metadata.get("isBinary") != null) {
            Map<String, Object> stat = new LinkedHashMap<>();
            stat.put("size", size);
            stat.put("mtimeMs", metadata.get("mtimeMs"));
            stat.put("isBinary", metadata.get("isBinary"));
            result.put("stat", stat);
        }
        return result;
    }

    private synchronized void holdMedia(String key, Lease lease, int scope) throws ResourceFailure {
        if (scope != generation || !lease.current() || Thread.currentThread().isInterrupted()) throw ResourceFailure.stale();
        if (held.size() >= 32) throw new ResourceFailure("busy", "打开文件过多，请关闭部分预览后重试");
        held.put(key, lease);
    }

    private static boolean probeImage(File file) {
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(file.getAbsolutePath(), options);
        return options.outWidth > 0 && options.outHeight > 0;
    }

    private static boolean probePdf(File file) {
        try (ParcelFileDescriptor descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
                PdfRenderer renderer = new PdfRenderer(descriptor)) {
            return renderer.getPageCount() > 0;
        } catch (Exception unreadable) {
            return false;
        }
    }

    private static boolean probeMedia(File file) {
        MediaExtractor extractor = new MediaExtractor();
        try {
            extractor.setDataSource(file.getAbsolutePath());
            return extractor.getTrackCount() > 0;
        } catch (IOException unreadable) {
            return false;
        } finally {
            extractor.release();
        }
    }

    private static byte[] thumbnailBytes(File file) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(file.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
        int sample = 1;
        while (Math.max(bounds.outWidth, bounds.outHeight) / sample > 1024) sample *= 2;
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = sample;
        Bitmap bitmap = BitmapFactory.decodeFile(file.getAbsolutePath(), options);
        if (bitmap == null) return null;
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        boolean compressed = bitmap.compress(Bitmap.CompressFormat.JPEG, 85, bytes);
        bitmap.recycle();
        if (!compressed) return null;
        return bytes.toByteArray();
    }

    private static String utf8(byte[] data) {
        boolean ascii = true;
        for (byte value : data) if ((value & 0x80) != 0) { ascii = false; break; }
        if (ascii) return new String(data, StandardCharsets.US_ASCII);
        try {
            java.nio.charset.CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                    .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT);
            return decoder.decode(java.nio.ByteBuffer.wrap(data)).toString();
        } catch (java.nio.charset.CharacterCodingException invalid) {
            return null;
        }
    }

    private static byte[] readBounded(File file, int limit) throws Exception {
        try (FileInputStream input = new FileInputStream(file)) {
            byte[] data = new byte[limit + 1];
            int total = 0;
            while (total < data.length) {
                int count = input.read(data, total, data.length - total);
                if (count < 0) break;
                total += count;
            }
            if (total > limit) throw new ResourceFailure("limit");
            byte[] result = new byte[total];
            System.arraycopy(data, 0, result, 0, total);
            return result;
        }
    }

    static String sha256Hex(byte[] data) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] hashed = digest.digest(data);
            StringBuilder out = new StringBuilder(hashed.length * 2);
            for (byte value : hashed) out.append(String.format("%02x", value));
            return out.toString();
        } catch (java.security.NoSuchAlgorithmException missing) {
            throw new IllegalStateException(missing);
        }
    }

    static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    static String messageOf(Throwable error) {
        Throwable current = ResourceWebPreviewScope.unwrap(error);
        if (current instanceof ResourceFailure) return current.getMessage();
        if (current.getCause() != null && current.getCause() instanceof ResourceFailure) return current.getCause().getMessage();
        String message = current.getMessage();
        return message == null || message.isEmpty() ? "response" : message;
    }

    static RuntimeHostScope scope(Object input) throws ResourceFailure {
        try {
            return RuntimeHostScope.parse(input);
        } catch (RuntimeHostScopeFailure failure) {
            throw new ResourceFailure(failure.code);
        }
    }

    /** System document picker result for `save`, routed back by the activity. */
    static final class SaveRequest {
        static final int REQUEST_CODE = 0x5952;
        static volatile java.util.function.Consumer<Uri> pending;

        static boolean deliver(int requestCode, Uri uri) {
            if (requestCode != REQUEST_CODE) return false;
            java.util.function.Consumer<Uri> callback = pending;
            pending = null;
            if (callback != null) callback.accept(uri);
            return true;
        }
    }

    static final class ShareRequest {
        static final int REQUEST_CODE = 0x5953;
        static java.util.function.IntConsumer pending;

        static boolean deliver(int requestCode, int resultCode) {
            if (requestCode != REQUEST_CODE) return false;
            java.util.function.IntConsumer callback = pending;
            pending = null;
            if (callback != null) callback.accept(resultCode);
            return true;
        }
    }
}
