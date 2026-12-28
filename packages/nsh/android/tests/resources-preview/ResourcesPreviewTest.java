package com.yee94.yuri.nsh;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

/**
 * JVM contract test for the resources/preview bridges' pure logic.
 * Run with the commands in tests/resources-preview/README.md; no JUnit, no device.
 */
public final class ResourcesPreviewTest {
    private static int passed = 0;
    private static final List<String> failures = new ArrayList<>();

    public static void main(String[] args) throws Exception {
        mediaPolicy();
        binaryDownload();
        canonicalFiles();
        previewScopeAdmission();
        loopbackAdmission();
        scopeRouting();
        responseValidation();
        json();
        headersAndHeads();
        buffersAndRendezvous();
        contactAttachments();
        projectIcons();
        previewRequests();
        guiAppsIntents();
        exportRequests();
        devicePolicy();
        windowPresentationHold();
        mediaSavePolicy();
        System.out.println(passed + " assertions passed");
        if (!failures.isEmpty()) {
            System.out.println(failures.size() + " FAILED:");
            for (String failure : failures) System.out.println("  " + failure);
            System.exit(1);
        }
    }

    // ------------------------------------------------------------------- groups

    private static void windowPresentationHold() {
        check("window hold starts clear", !ForegroundHold.windowHeld() && !ForegroundHold.held());
        ForegroundHold.WindowToken first = new ForegroundHold.WindowToken();
        check("window token sets windowHeld without suppressing onPause held", ForegroundHold.windowHeld() && !ForegroundHold.held());
        ForegroundHold.WindowToken second = new ForegroundHold.WindowToken();
        first.release();
        first.release();
        check("duplicate release does not undercount active sibling token", ForegroundHold.windowHeld() && !ForegroundHold.held());
        second.release();
        check("window hold clears once all tokens release", !ForegroundHold.windowHeld() && !ForegroundHold.held());
    }

    private static void mediaSavePolicy() {
        check("document MIME keeps clean video/mp4", "video/mp4".equals(ResourceBridge.documentMimeType("video/mp4")));
        check("document MIME strips codec parameters and lowercases",
                "video/mp4".equals(ResourceBridge.documentMimeType(" VIDEO/MP4 ; codecs=\"avc1.42E01E\" ")));
        check("document MIME strips audio parameters",
                "audio/ogg".equals(ResourceBridge.documentMimeType("audio/ogg; codecs=opus")));
        check("document MIME falls back on blank or malformed values",
                "application/octet-stream".equals(ResourceBridge.documentMimeType(null))
                        && "application/octet-stream".equals(ResourceBridge.documentMimeType(""))
                        && "application/octet-stream".equals(ResourceBridge.documentMimeType("video"))
                        && "application/octet-stream".equals(ResourceBridge.documentMimeType("video/mp4/extra"))
                        && "application/octet-stream".equals(ResourceBridge.documentMimeType("video/mp 4")));
        check("share MIME strips parameters and falls back to wildcard",
                "video/quicktime".equals(ResourceBridge.shareMimeType("Video/QuickTime; charset=binary"))
                        && "*/*".equals(ResourceBridge.shareMimeType("invalid")));

        check("gallery save enabled for image and video on Android 10+",
                ResourceBridge.shouldSaveToGallery("image", 29)
                        && ResourceBridge.shouldSaveToGallery("video", 35)
                        && !ResourceBridge.shouldSaveToGallery("image", 28)
                        && !ResourceBridge.shouldSaveToGallery("video", 28)
                        && !ResourceBridge.shouldSaveToGallery("audio", 35)
                        && !ResourceBridge.shouldSaveToGallery("svg", 35)
                        && !ResourceBridge.shouldSaveToGallery("pdf", 35)
                        && !ResourceBridge.shouldSaveToGallery("text", 35)
                        && !ResourceBridge.shouldSaveToGallery("binary", 35));
        check("gallery MIME preserves clean image/video MIME and falls back to extension",
                "image/jpeg".equals(ResourceBridge.galleryMimeType("image", "IMAGE/JPEG; charset=binary", "photo"))
                        && "image/webp".equals(ResourceBridge.galleryMimeType("image", "", "pic.webp"))
                        && "image/png".equals(ResourceBridge.galleryMimeType("image", "image/svg+xml", "opaque"))
                        && "video/quicktime".equals(ResourceBridge.galleryMimeType("video", "", "clip.mov"))
                        && "video/mp4".equals(ResourceBridge.galleryMimeType("video", "application/octet-stream", "clip")));

        ForegroundHold.WindowToken dialogHold = new ForegroundHold.WindowToken();
        ForegroundHold.Token pickerHold = new ForegroundHold.Token();
        check("in-player picker holds both window and foreground tokens",
                ForegroundHold.windowHeld() && ForegroundHold.held());
        pickerHold.release();
        check("releasing picker hold keeps preview dialog window hold intact",
                ForegroundHold.windowHeld() && !ForegroundHold.held());
        dialogHold.release();
        check("releasing dialog hold clears all holds",
                !ForegroundHold.windowHeld() && !ForegroundHold.held());

        final boolean[] saveCalled = { false };
        ResourceBridge.SaveRequest.pending = uri -> saveCalled[0] = (uri == null);
        check("SaveRequest ignores unrelated request code", !ResourceBridge.SaveRequest.deliver(0x1111, null));
        check("SaveRequest delivers once for matching code", ResourceBridge.SaveRequest.deliver(ResourceBridge.SaveRequest.REQUEST_CODE, null) && saveCalled[0]);
        check("SaveRequest clears pending callback after delivery", ResourceBridge.SaveRequest.pending == null);
    }

    private static void guiAppsIntents() throws Exception {
        RuntimeHostScope scope = new RuntimeHostScope("fixture", "00000000-0000-4000-8000-000000000001");
        Map<String, Object> catalog = Map.of("kind", "catalog", "inventoryOnly", true,
                "owner", "apps-owner", "expectedHost", scope.publicValue());
        check("Apps inventory intent round trips", GuiPluginPreviewBridge.Intent.parse(catalog).json().equals(catalog));
        Map<String, Object> page = Map.of("kind", "page", "key", "[\"fixture\",\"已注册\"]",
                "owner", "apps-owner", "expectedHost", scope.publicValue());
        check("Apps page intent round trips", GuiPluginPreviewBridge.Intent.parse(page).json().equals(page));
        Map<String, Object> inline = new LinkedHashMap<>(Map.of("path", "/work/report.eficy", "directory", "/work",
                "owner", "preview-owner", "expectedHost", scope.publicValue(), "inlineOwner", "resource-owner"));
        GuiPluginPreviewBridge.Intent file = GuiPluginPreviewBridge.Intent.parse(inline);
        check("File preview binds the exact resource owner", "resource-owner".equals(file.inlineOwner));
        check("Resource owner stays out of the plugin document", !file.json().containsKey("inlineOwner"));
        inline.put("inlineOwner", "invalid/owner");
        expectInvalid("file preview rejects invalid resource owner", () -> GuiPluginPreviewBridge.Intent.parse(inline));
        for (Map<String, Object> patch : List.<Map<String, Object>>of(Map.of("key", "[\"fixture\", \"page\"]"),
                Map.of("path", "file.html"), Map.of("kind", "catalog"), Map.of("directory", "https://example.invalid"), Map.of("inlineOwner", "resource-owner"))) {
            Map<String, Object> invalid = new LinkedHashMap<>(page);
            invalid.putAll(patch);
            expectInvalid("invalid Apps page fields " + patch.keySet(), () -> GuiPluginPreviewBridge.Intent.parse(invalid));
        }
        Map<String, Object> full = new LinkedHashMap<>(catalog);
        full.put("inventoryOnly", false);
        GuiPluginPreviewBridge.Intent fullIntent = GuiPluginPreviewBridge.Intent.parse(full);
        Map<String, Object> app = Map.of("key", page.get("key"), "pluginId", "fixture", "title", "Fixture app");
        Map<String, Object> result = new LinkedHashMap<>(Map.of("name", "catalog", "expectedHost", scope.publicValue(),
                "enabledPluginCount", 1, "apps", List.of(app)));
        check("Apps catalog retains native metadata", GuiPluginPreviewBridge.readCatalog(result, fullIntent).get("apps").equals(List.of(app)));
        Map<String, Object> withExts = new LinkedHashMap<>(result);
        withExts.put("fileExtensions", List.of("eficy", "report.json"));
        check("Apps catalog retains valid fileExtensions", GuiPluginPreviewBridge.readCatalog(withExts, fullIntent).get("fileExtensions").equals(List.of("eficy", "report.json")));
        Map<String, Object> withIcons = new java.util.HashMap<>(withExts);
        withIcons.put("providerIcons", List.of(Map.of("providerID", "custom", "dark", "night", "light", "day")));
        check("Provider icons coexist with file extensions", GuiPluginPreviewBridge.readCatalog(withIcons, fullIntent).get("providerIcons").equals(withIcons.get("providerIcons")));
        Map<String, Object> invExts = new LinkedHashMap<>(Map.of("name", "catalog", "expectedHost", scope.publicValue(),
                "enabledPluginCount", 1, "apps", List.of(), "fileExtensions", List.of("eficy")));
        expectInvalid("inventory-only does not accept fileExtensions", () -> GuiPluginPreviewBridge.readCatalog(invExts, GuiPluginPreviewBridge.Intent.parse(catalog)));
        Map<String, Object> dupExts = new LinkedHashMap<>(result);
        dupExts.put("fileExtensions", List.of("eficy", "eficy"));
        expectInvalid("Apps catalog rejects duplicate fileExtensions", () -> GuiPluginPreviewBridge.readCatalog(dupExts, fullIntent));
        Map<String, Object> badExt = new LinkedHashMap<>(result);
        badExt.put("fileExtensions", List.of(".eficy"));
        expectInvalid("Apps catalog rejects malformed fileExtensions", () -> GuiPluginPreviewBridge.readCatalog(badExt, fullIntent));
        expectInvalid("inventory-only does not accept pages", () -> GuiPluginPreviewBridge.readCatalog(result, GuiPluginPreviewBridge.Intent.parse(catalog)));
        result.put("apps", List.of(app, app));
        expectInvalid("Apps catalog rejects duplicate keys", () -> GuiPluginPreviewBridge.readCatalog(result, fullIntent));
        result.put("apps", List.of(app));
        result.put("enabledPluginCount", 0);
        expectInvalid("Apps catalog rejects inconsistent count", () -> GuiPluginPreviewBridge.readCatalog(result, fullIntent));
        result.put("enabledPluginCount", true);
        expectInvalid("Apps catalog rejects a boolean count", () -> GuiPluginPreviewBridge.readCatalog(result, fullIntent));
        check("Apps allows external HTTPS", GuiPluginPreviewScope.externalHttps("https://example.com/dashboard"));
        check("Apps refuses HTTP and local or credential URLs", List.of("http://example.com/", "https://127.0.0.2/", "https://test.localhost/",
                "https://owner.yuri-plugin.invalid/", "https://user@example.com/").stream().noneMatch(GuiPluginPreviewScope::externalHttps));
        check("Proxied GUI allows HTTP intranet and loopback URLs", List.of(
                "http://buildbox.example.internal:3456/?embedOrigin=https%3A%2F%2Fowner.yuri-plugin.invalid#/summary",
                "http://localhost:3000/app",
                "http://127.0.0.1:8080/api",
                "http://[::1]:5173/",
                "https://example.com/dashboard").stream().allMatch(GuiPluginPreviewScope::proxiedHttpOrHttps));
        check("Proxied GUI refuses non-HTTP, .invalid and credential URLs", List.of(
                "file:///etc/passwd", "ftp://example.com/", "javascript:alert(1)",
                "https://owner.yuri-plugin.invalid/", "http://user@example.com/").stream().noneMatch(GuiPluginPreviewScope::proxiedHttpOrHttps));

        GuiPluginPreviewBridge.Response htmlDoc = new GuiPluginPreviewBridge.Response(200, "text/html", new byte[0], null);
        Map<String, String> directHeaders = GuiPluginPreviewScope.responseHeaders(htmlDoc, true, true, "https://owner.yuri-plugin.invalid");
        check("GUI direct CSP permits external https scripts", directHeaders.get("Content-Security-Policy").contains("script-src 'self' https: blob:"));
        Map<String, String> proxiedHeaders = GuiPluginPreviewScope.responseHeaders(htmlDoc, true, GuiPluginPreviewScope.NetworkMode.PROXIED, "https://owner.yuri-plugin.invalid");
        String proxiedCsp = proxiedHeaders.get("Content-Security-Policy");
        check("GUI proxied CSP permits http/https frames and ws/wss connect",
                proxiedCsp.contains("frame-src 'self' http: https: blob:") && proxiedCsp.contains("connect-src 'self' http: https: ws: wss:"));
        Map<String, String> resourceHeaders = GuiPluginPreviewScope.responseHeaders(htmlDoc, false, true, "https://owner.yuri-plugin.invalid");
        check("GUI direct resource CSP permits external https scripts", resourceHeaders.get("Content-Security-Policy").contains("script-src https://owner.yuri-plugin.invalid https: blob:"));
        Map<String, String> proxiedResourceHeaders = GuiPluginPreviewScope.responseHeaders(htmlDoc, false, GuiPluginPreviewScope.NetworkMode.PROXIED, "https://owner.yuri-plugin.invalid");
        check("GUI proxied resource CSP permits http/https frames",
                proxiedResourceHeaders.get("Content-Security-Policy").contains("frame-src https://owner.yuri-plugin.invalid http: https: blob:"));
        Map<String, String> previewExtHeaders = new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "text/html", new byte[0]).webHeaders(true);
        check("HTML preview external CSP permits external https scripts", previewExtHeaders.get("Content-Security-Policy").contains("script-src 'self' https: blob:"));
        Map<String, String> previewProxiedHeaders = new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "text/html", new byte[0]).webHeaders(true, true);
        check("HTML preview proxied CSP permits http/https frames and ws/wss",
                previewProxiedHeaders.get("Content-Security-Policy").contains("frame-src 'self' blob: http: https:")
                        && previewProxiedHeaders.get("Content-Security-Policy").contains("connect-src 'self' http: https: ws: wss:"));

        java.io.File cacheDir = java.nio.file.Files.createTempDirectory("yuri-bundle-cache-").toFile();
        try {
            String token = "a".repeat(64);
            String otherToken = "b".repeat(64);
            GuiPluginPreviewBridge.BundleCodeCache cache = new GuiPluginPreviewBridge.BundleCodeCache(cacheDir, scope.hostID);
            GuiPluginPreviewBridge.Request bundleReq = GuiPluginPreviewBridge.Request.parse(
                    Map.of("method", "GET", "route", "/api/plugin/gui?id=%40eficy%2Fopencode2-plugin"));
            check("bundle cache extracts decoded pluginID", "@eficy/opencode2-plugin".equals(GuiPluginPreviewBridge.BundleCodeCache.pluginID(bundleReq)));
            byte[] fullJson = "{\"code\":\"module.exports={setup(){}};\",\"revision\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"options\":{\"secret\":\"live-only\"}}".getBytes(StandardCharsets.UTF_8);
            GuiPluginPreviewBridge.Response fullResp = new GuiPluginPreviewBridge.Response(200, "application/json", fullJson,
                    Map.of("x-yuri-gui-revision", token, "x-yuri-gui-code", "full"));
            check("bundle cache stores full response", GuiPluginPreviewBridge.BundleCodeCache.materialize("@eficy/opencode2-plugin", null, fullResp, cache) != null);
            GuiPluginPreviewBridge.BundleCodeCache reloaded = new GuiPluginPreviewBridge.BundleCodeCache(cacheDir, scope.hostID);
            GuiPluginPreviewBridge.BundleCodeCache.Entry entry = reloaded.read("@eficy/opencode2-plugin");
            check("bundle cache persists code across reload", entry != null && token.equals(entry.token) && "module.exports={setup(){}};".equals(entry.code));
            GuiPluginPreviewBridge.BundleCodeCache otherHost = new GuiPluginPreviewBridge.BundleCodeCache(cacheDir, "other-host");
            check("bundle cache isolates hosts", otherHost.read("@eficy/opencode2-plugin") == null);
            java.io.File[] files = cacheDir.listFiles();
            boolean leakedOptions = false;
            if (files != null) {
                for (java.io.File f : files) {
                    if (f.isFile() && new String(java.nio.file.Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8).contains("live-only")) {
                        leakedOptions = true;
                    }
                }
            }
            check("bundle cache never persists options", !leakedOptions);
            GuiPluginPreviewBridge.Request withRev = GuiPluginPreviewBridge.BundleCodeCache.withRevisionHeader(bundleReq, token);
            check("bundle cache attaches revision header", token.equals(withRev.headers.get("x-yuri-gui-revision")));
            byte[] cachedJson = "{\"code\":\"\",\"revision\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"options\":{\"secret\":\"fresh\"}}".getBytes(StandardCharsets.UTF_8);
            GuiPluginPreviewBridge.Response cachedResp = new GuiPluginPreviewBridge.Response(200, "application/json", cachedJson,
                    Map.of("x-yuri-gui-revision", token, "x-yuri-gui-code", "cached"));
            GuiPluginPreviewBridge.Response materialized = GuiPluginPreviewBridge.BundleCodeCache.materialize("@eficy/opencode2-plugin", entry, cachedResp, reloaded);
            check("bundle cache materializes cached response", materialized != null && "full".equals(materialized.headers.get("x-yuri-gui-code")));
            Map<String, Object> matObj = ResourceJson.object(ResourceJson.parse(new String(materialized.data, StandardCharsets.UTF_8)));
            check("bundle cache merges code with fresh options", matObj != null && "module.exports={setup(){}};".equals(matObj.get("code"))
                    && "fresh".equals(ResourceJson.object(matObj.get("options")).get("secret")));
            GuiPluginPreviewBridge.Response badRev = new GuiPluginPreviewBridge.Response(200, "application/json", cachedJson,
                    Map.of("x-yuri-gui-revision", otherToken, "x-yuri-gui-code", "cached"));
            check("bundle cache rejects mismatched cached revision", GuiPluginPreviewBridge.BundleCodeCache.materialize("@eficy/opencode2-plugin", entry, badRev, reloaded) == null);
        } finally {
            java.io.File[] files = cacheDir.listFiles();
            if (files != null) for (java.io.File f : files) f.delete();
            cacheDir.delete();
        }

        GuiPluginPreviewBridge.HostHintCache hints = new GuiPluginPreviewBridge.HostHintCache();
        long now = 1_000_000L;
        check("host hints starts unconfirmed", !hints.hasConfirmedZeroEnabledPlugins(scope, now));
        hints.record(scope, 0, now);
        check("host hints confirms zero within TTL", hints.hasConfirmedZeroEnabledPlugins(scope, now + 10_000L));
        check("host hints expires after TTL", !hints.hasConfirmedZeroEnabledPlugins(scope, now + 31_000L));
        check("host hints isolates lease", !hints.hasConfirmedZeroEnabledPlugins(new RuntimeHostScope(scope.hostID, "00000000-0000-4000-8000-000000000002"), now));
        hints.record(scope, 1, now);
        check("host hints clears when plugins present", !hints.hasConfirmedZeroEnabledPlugins(scope, now));
        hints.record(scope, 0, now);
        hints.invalidate();
        check("host hints clears on invalidate", !hints.hasConfirmedZeroEnabledPlugins(scope, now));

        java.io.File responseCacheDir = java.nio.file.Files.createTempDirectory("gui-response-cache").toFile();
        try {
            GuiPluginPreviewBridge.Request invReq = GuiPluginPreviewBridge.Request.parse(Map.of("method", "GET", "route", "/api/plugin"));
            String invKey = GuiPluginPreviewBridge.ResponseCache.key(invReq);
            check("response cache key for inventory", "inventory\0".equals(invKey));
            GuiPluginPreviewBridge.ResponseCache writer = new GuiPluginPreviewBridge.ResponseCache(responseCacheDir);
            writer.store(invKey, new GuiPluginPreviewBridge.Response(200, "application/json", "[]".getBytes(StandardCharsets.UTF_8), Map.of()));

            GuiPluginPreviewBridge.ResponseCache coldEmpty = new GuiPluginPreviewBridge.ResponseCache(responseCacheDir);
            GuiPluginPreviewBridge.Response emptyHit = coldEmpty.cached(invKey);
            check("cold empty inventory hit loaded from disk", emptyHit != null && GuiPluginPreviewBridge.ResponseCache.activeGuiCount(emptyHit.data) == 0);
            check("catalog revalidates stale empty inventory synchronously",
                    coldEmpty.shouldRevalidateSynchronously(invKey, emptyHit, GuiPluginPreviewBridge.Intent.Kind.CATALOG));
            check("file check revalidates stale empty inventory synchronously",
                    coldEmpty.shouldRevalidateSynchronously(invKey, emptyHit, GuiPluginPreviewBridge.Intent.Kind.FILE));

            byte[] activePayload = "[{\"id\":\"@yuriai/runmark\",\"features\":{\"gui\":true},\"state\":{\"status\":\"active\"}}]".getBytes(StandardCharsets.UTF_8);
            coldEmpty.store(invKey, new GuiPluginPreviewBridge.Response(200, "application/json", activePayload, Map.of()));
            GuiPluginPreviewBridge.Response freshHit = coldEmpty.cached(invKey);
            check("fresh inventory reports active gui count", freshHit != null && GuiPluginPreviewBridge.ResponseCache.activeGuiCount(freshHit.data) == 1);
            check("catalog reuses freshly validated inventory within TTL",
                    !coldEmpty.shouldRevalidateSynchronously(invKey, freshHit, GuiPluginPreviewBridge.Intent.Kind.CATALOG));

            GuiPluginPreviewBridge.ResponseCache coldActive = new GuiPluginPreviewBridge.ResponseCache(responseCacheDir);
            GuiPluginPreviewBridge.Response diskActiveHit = coldActive.cached(invKey);
            check("cold active inventory hit loaded from disk", diskActiveHit != null && GuiPluginPreviewBridge.ResponseCache.activeGuiCount(diskActiveHit.data) == 1);
            check("catalog revalidates stale active inventory synchronously",
                    coldActive.shouldRevalidateSynchronously(invKey, diskActiveHit, GuiPluginPreviewBridge.Intent.Kind.CATALOG));
            check("file preview uses instant SWR for stale non-empty inventory",
                    !coldActive.shouldRevalidateSynchronously(invKey, diskActiveHit, GuiPluginPreviewBridge.Intent.Kind.FILE));
            check("page preview uses instant SWR for stale non-empty inventory",
                    !coldActive.shouldRevalidateSynchronously(invKey, diskActiveHit, GuiPluginPreviewBridge.Intent.Kind.PAGE));
        } finally {
            java.io.File[] files = responseCacheDir.listFiles();
            if (files != null) for (java.io.File f : files) f.delete();
            responseCacheDir.delete();
        }
    }

    private static void projectIcons() throws Exception {
        Map<String, Object> source = new LinkedHashMap<>(Map.of("kind", "projectIcon", "projectID", "é #?", "updatedAt", 123));
        check("project icon route", ResourceBridge.ProjectIcon.parse(source).route.equals("/api/projects/%C3%A9%20%23%3F/icon?v=123"));
        for (String invalid : List.of("https://example.invalid/icon", "../a", "%2F", "..", " id", "bad\n")) {
            source.put("projectID", invalid);
            expectInvalid("project icon ID rejected: " + invalid, () -> ResourceBridge.ProjectIcon.parse(source));
        }
        source.put("projectID", "p");
        source.put("updatedAt", true);
        expectInvalid("project icon boolean version", () -> ResourceBridge.ProjectIcon.parse(source));
        source.put("updatedAt", 123);
        source.put("url", "https://example.invalid/icon");
        expectInvalid("project icon URL override", () -> ResourceBridge.ProjectIcon.parse(source));
        byte[] bytes = {1, 2, 3};
        check("project icon SVG", ResourceBridge.ProjectIcon.imageSource(new HostLease.RawResponse(200, "image/svg+xml; charset=utf-8", bytes, Map.of()))
                .equals("data:image/svg+xml;base64,AQID"));
        expectInvalid("project icon HTML response", () -> ResourceBridge.ProjectIcon.imageSource(new HostLease.RawResponse(200, "text/html", bytes, Map.of())));
        expectInvalid("project icon redirect response", () -> ResourceBridge.ProjectIcon.imageSource(new HostLease.RawResponse(302, "image/png", bytes, Map.of())));
        expectInvalid("project icon byte cap", () -> ResourceBridge.ProjectIcon.imageSource(new HostLease.RawResponse(200, "image/png", new byte[ResourceBridge.ProjectIcon.LIMIT + 1], Map.of())));
    }

    private static void binaryDownload() throws Exception {
        FakeLease lease = new FakeLease();
        long size = 30L * 1024 * 1024;
        ResourceMediaSource.Read probe = (path, start, end) -> {
            check("binary preview only probes one byte", start == 0 && end == 0);
            return CompletableFuture.completedFuture(new HostLease.RawResponse(206, "application/octet-stream",
                new byte[1], Map.of("content-range", "bytes 0-0/" + size)));
        };
        ResourceMediaSource apk = ResourceMediaSource.open(lease, "/work/build.apk", size, probe, true);
        check("binary download retains full size", apk.size == size);
        try {
            ResourceMediaSource.open(lease, "/work/build.apk", size, probe);
            check("binary cannot enter the media player", false);
        } catch (java.io.IOException expected) { check("binary rejected by player", true); }
    }

    private static void mediaPolicy() {
        check("m3u playlist", ResourceMediaPolicy.kind("/a/list.m3u", "", false, false).equals("binary"));
        check("hls mime", ResourceMediaPolicy.kind("/a/x", "application/vnd.apple.mpegurl", false, false).equals("binary"));
        check("png", ResourceMediaPolicy.kind("/a/b.PNG", "", false, false).equals("image"));
        check("jpeg mime", ResourceMediaPolicy.kind("/a/opaque", "image/jpeg; charset=x", false, false).equals("image"));
        check("svg by ext", ResourceMediaPolicy.kind("/a/b.svg", "", false, false).equals("svg"));
        check("svg by mime", ResourceMediaPolicy.kind("/a/b", "image/svg+xml", false, false).equals("svg"));
        check("pdf", ResourceMediaPolicy.kind("/a/b.pdf", "", false, false).equals("pdf"));
        check("video mime", ResourceMediaPolicy.kind("/a/b", "video/mp4", false, false).equals("video"));
        check("audio mime", ResourceMediaPolicy.kind("/a/b", "audio/mpeg; charset=x", false, false).equals("audio"));
        check("mp4 ext", ResourceMediaPolicy.kind("/a/b.mp4", "", false, false).equals("video"));
        check("flac ext", ResourceMediaPolicy.kind("/a/b.flac", "", false, false).equals("audio"));
        check("text default", ResourceMediaPolicy.kind("/a/b.txt", "", false, false).equals("text"));
        check("binary flag", ResourceMediaPolicy.kind("/a/b.txt", "", true, false).equals("binary"));
        check("null byte", ResourceMediaPolicy.kind("/a/b.txt", "", false, true).equals("binary"));
        check("trailing dot extension", ResourceMediaPolicy.kind("/a/dir.v2/file", "", false, false).equals("text"));
        check("html path", ResourceMediaPolicy.isHtmlPath("/a/b.HTM"));
        check("HTML file reads use the native preview limit", ResourceMediaPolicy.readLimit("/a/b.HTM", "text") == ResourceWebPreviewScope.RESPONSE_LIMIT);
        check("text and SVG keep their source limit", ResourceMediaPolicy.readLimit("/a/b.txt", "text") == ResourceMediaPolicy.TEXT_LIMIT
                && ResourceMediaPolicy.readLimit("/a/b.svg", "svg") == ResourceMediaPolicy.TEXT_LIMIT);
        check("attachment text does not receive the HTML file limit", ResourceMediaPolicy.readLimit(null, "text") == ResourceMediaPolicy.TEXT_LIMIT);
        check("null scan", ResourceMediaPolicy.containsNull(new byte[] {1, 0, 2}));
    }

    private static void canonicalFiles() {
        check("root", ResourceWebPreviewScope.canonicalFile("/"));
        check("nested", ResourceWebPreviewScope.canonicalFile("/a/b.html"));
        check("relative", !ResourceWebPreviewScope.canonicalFile("a/b"));
        check("double slash", !ResourceWebPreviewScope.canonicalFile("//a"));
        check("empty segment", !ResourceWebPreviewScope.canonicalFile("/a//b"));
        check("dot", !ResourceWebPreviewScope.canonicalFile("/a/./b"));
        check("dotdot", !ResourceWebPreviewScope.canonicalFile("/a/../b"));
        check("backslash", !ResourceWebPreviewScope.canonicalFile("/a\\b"));
        check("control", !ResourceWebPreviewScope.canonicalFile("/a\u0001b"));
        check("within root", ResourceWebPreviewScope.within("/a/b", "/"));
        check("within dir", ResourceWebPreviewScope.within("/a/b", "/a"));
        check("within prefix trap", !ResourceWebPreviewScope.within("/ab/b", "/a"));
        check("utf8 length", ResourceWebPreviewScope.utf8Length("é") == 2);
    }

    private static void previewScopeAdmission() throws Exception {
        ResourceWebPreviewScope scope = ResourceWebPreviewScope.html("/project", "/project/index.html");
        check("html entry encoded", scope.entryPath.equals("/project/index.html"));
        check("html directory scope", scope.directory.equals("/project") && scope.proxyBase == null);
        expectInvalid("html outside", () -> ResourceWebPreviewScope.html("/project", "/other/index.html"));
        expectInvalid("html non html", () -> ResourceWebPreviewScope.html("/project", "/project/index.txt"));
        expectInvalid("html traversal", () -> ResourceWebPreviewScope.html("/project", "/project/../x.html"));
    }

    private static void loopbackAdmission() throws Exception {
        ResourceWebPreviewScope.loopback("https://localhost:3000/path?x=1");
        ResourceWebPreviewScope.loopback("http://127.0.0.1:5173/");
        ResourceWebPreviewScope.loopback("https://0.0.0.0:8080/a#b");
        expectInvalid("ftp scheme", () -> ResourceWebPreviewScope.loopback("ftp://localhost/x"));
        expectInvalid("external host", () -> ResourceWebPreviewScope.loopback("https://example.com/x"));
        expectInvalid("credentials", () -> ResourceWebPreviewScope.loopback("https://user:pass@localhost/x"));
        expectInvalid("token query", () -> ResourceWebPreviewScope.loopback("https://localhost/x?token=1"));
        expectInvalid("preview token", () -> ResourceWebPreviewScope.loopback("https://localhost/x?yuri_preview_token=1"));
        expectInvalid("port zero", () -> ResourceWebPreviewScope.loopback("https://localhost:0/x"));
        expectInvalid("control char", () -> ResourceWebPreviewScope.loopback("https://localhost/a b"));
        expectInvalid("backslash", () -> ResourceWebPreviewScope.loopback("https://localhost/a\\b"));
        expectInvalid("space in host", () -> ResourceWebPreviewScope.loopback("https://local host/x"));
    }

    private static void scopeRouting() throws Exception {
        ResourceWebPreviewScope scope = ResourceWebPreviewScope.html("/project", "/project/index.html");
        check("route entry", scope.route("yuri-resource://owner/project/index.html", "owner").equals("/api/fs/serve/project/index.html"));
        check("route space", scope.route("yuri-resource://owner/project/a%20b.txt", "owner").equals("/api/fs/serve/project/a%20b.txt"));
        expectInvalid("route outside", () -> scope.route("yuri-resource://owner/other/x.html", "owner"));
        expectInvalid("route wrong owner", () -> scope.route("yuri-resource://intruder/project/index.html", "owner"));
        expectInvalid("route port", () -> scope.route("yuri-resource://owner:80/project/index.html", "owner"));
        expectInvalid("route credentials", () -> scope.route("yuri-resource://u@owner/project/index.html", "owner"));
        expectInvalid("route token", () -> scope.route("yuri-resource://owner/project/index.html?access_token=1", "owner"));
        expectInvalid("route dotdot", () -> scope.route("yuri-resource://owner/project/../secret", "owner"));
        expectInvalid("encoded slash escape", () -> scope.route("yuri-resource://owner/project/a%2F..%2Fb", "owner"));

        ResourceWebPreviewScope.Loopback target = ResourceWebPreviewScope.loopback("https://localhost:3000/app/index.html?q=1");
        ResourceWebPreviewScope proxy = ResourceWebPreviewScope.proxy("/api/preview/proxy/" + "a".repeat(32), target);
        check("proxy entry", proxy.entryPath.equals("/api/preview/proxy/" + "a".repeat(32) + "/app/index.html?q=1"));
        check("proxy route", proxy.route("yuri-resource://owner" + proxy.entryPath, "owner").startsWith("/api/preview/proxy/"));
        expectInvalid("proxy base", () -> ResourceWebPreviewScope.proxy("/api/preview/proxy/xyz", target));
        expectInvalid("proxy outside", () -> proxy.route("yuri-resource://owner/api/elsewhere/x", "owner"));

        check("encode path", ResourceWebPreviewScope.encodePath("/a b/c.txt").equals("/a%20b/c.txt"));
        check("stat route", ResourceWebPreviewScope.statRoute("/a b/c.txt").equals("/api/fs/stat?path=%2Fa%20b%2Fc.txt"));
        check("decode", "/a b".equals(ResourceWebPreviewScope.percentDecode("%2Fa%20b")));
        check("decode invalid", ResourceWebPreviewScope.percentDecode("%2") == null);
    }

    private static void responseValidation() throws Exception {
        ResourceWebPreviewScope.validate(new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "text/html; charset=utf-8",
                "x".getBytes(StandardCharsets.UTF_8)), true);
        expectFailure("300 status", () -> ResourceWebPreviewScope.validate(
                new ResourceWebPreviewScope.ResourceWebPreviewResponse(300, "text/html", new byte[0]), true));
        expectFailure("document mime", () -> ResourceWebPreviewScope.validate(
                new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "text/plain", new byte[0]), true));
        expectFailure("mime newline", () -> ResourceWebPreviewScope.validate(
                new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "text/html\nx", new byte[0]), true));

        ResourceWebPreviewScope.validateStat(new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "application/json",
                "{\"isFile\":true,\"size\":10}".getBytes(StandardCharsets.UTF_8)));
        expectFailure("stat not file", () -> ResourceWebPreviewScope.validateStat(
                new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "application/json",
                        "{\"isFile\":false}".getBytes(StandardCharsets.UTF_8))));
        expectFailure("stat mime", () -> ResourceWebPreviewScope.validateStat(
                new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "text/plain",
                        "{\"isFile\":true,\"size\":1}".getBytes(StandardCharsets.UTF_8))));
        expectCode("stat too large", "limit", () -> ResourceWebPreviewScope.validateStat(
                new ResourceWebPreviewScope.ResourceWebPreviewResponse(200, "application/json",
                        ("{\"isFile\":true,\"size\":" + (ResourceWebPreviewScope.RESPONSE_LIMIT + 1) + "}").getBytes(StandardCharsets.UTF_8))));
    }

    private static void json() {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("z", 1.0);
        value.put("a", Arrays.asList("x", true, null));
        check("json sorted", ResourceJson.stringify(value, true).equals("{\"a\":[\"x\",true,null],\"z\":1}"));
        Object parsed = ResourceJson.parse("{\"a\":[1,{\"b\":null}],\"c\":\"d\\u0041\"}");
        Map<String, Object> object = ResourceJson.object(parsed);
        check("json parse map", object != null && object.containsKey("c"));
        check("json unicode escape", "dA".equals(object.get("c")));
        check("json bad", ResourceJson.parse("{") == null);
        check("json integer helper", Long.valueOf(5).equals(ResourceJson.integer(5.0, 0, 10)));
        check("json integral check", ResourceJson.integer(5.5, 0, 10) == null);
        check("json bool not number", ResourceJson.number(Boolean.TRUE) == null);
    }

    private static void headersAndHeads() throws Exception {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("X-Yuri-File-Exists", "true");
        headers.put("x-yuri-gui-revision", "a".repeat(64));
        headers.put("x-yuri-gui-code", "full");
        Map<String, String> checked = GuiPluginRuntime.checkedHeaders(headers);
        check("header normalize", checked.containsKey("x-yuri-file-exists") && checked.size() == 3);
        Map<String, String> unknown = new LinkedHashMap<>();
        unknown.put("cookie", "x");
        expectCode("unknown header", "response", () -> GuiPluginRuntime.checkedHeaders(unknown));
        Map<String, String> badExists = new LinkedHashMap<>();
        badExists.put("x-yuri-file-exists", "yes");
        expectCode("bad exists", "response", () -> GuiPluginRuntime.checkedHeaders(badExists));
        Map<String, String> badRevision = new LinkedHashMap<>();
        badRevision.put("x-yuri-gui-revision", "abc");
        expectCode("bad revision", "response", () -> GuiPluginRuntime.checkedHeaders(badRevision));
        Map<String, String> badCode = new LinkedHashMap<>();
        badCode.put("x-yuri-gui-code", "stale");
        expectCode("bad code", "response", () -> GuiPluginRuntime.checkedHeaders(badCode));

        Map<String, String> headHeaders = new LinkedHashMap<>();
        headHeaders.put("Content-Type", "application/json");
        GuiPluginRuntime.Head head = new GuiPluginRuntime.Head(200, headHeaders);
        check("head mime", head.mime.equals("application/json"));
        expectCode("head redirect", "response", () -> new GuiPluginRuntime.Head(302, new LinkedHashMap<>()));
        expectCode("head 600", "response", () -> new GuiPluginRuntime.Head(600, new LinkedHashMap<>()));
        check("head no mime", new GuiPluginRuntime.Head(204, new LinkedHashMap<>()).mime.isEmpty());
    }

    private static void buffersAndRendezvous() throws Exception {
        GuiPluginRuntime.Buffer buffer = new GuiPluginRuntime.Buffer(4);
        buffer.append(new byte[] {1, 2});
        buffer.append(new byte[] {3, 4});
        check("buffer value", buffer.value().length == 4);
        expectCode("buffer limit", "limit", () -> buffer.append(new byte[] {5}));

        GuiPluginRuntime.DirectBody body = new GuiPluginRuntime.DirectBody(new GuiPluginRuntime.ChunkSource() {
            private int calls = 0;

            @Override public byte[] next() throws Exception {
                calls += 1;
                if (calls == 1) return new byte[] {1, 2, 3};
                throw new IllegalStateException("upstream");
            }
        });
        byte[] first = body.read(8);
        check("direct keeps partial bytes", first != null && first.length == 3);
        try {
            body.read(8);
            check("direct terminal error", false);
        } catch (IllegalStateException expected) {
            check("direct terminal error", true);
        }
        GuiPluginRuntime.DirectBody big = new GuiPluginRuntime.DirectBody(() -> null);
        expectCode("direct limit", "busy", () -> big.read(70000));

        GuiPluginRuntime.Rendezvous relay = new GuiPluginRuntime.Rendezvous();
        check("relay head pending", !relay.awaitHead().isDone());
        relay.response(200, GuiPluginRuntime.headersOf("Content-Type", "application/json"));
        GuiPluginRuntime.Head head = relay.awaitHead().get();
        check("relay head", head.status == 200 && head.mime.equals("application/json"));
        CompletableFuture<Void> producer = relay.receive(new byte[] {1, 2, 3, 4, 5});
        check("relay backpressure", !producer.isDone());
        byte[] chunk = relay.read(2).get();
        check("relay chunk", chunk.length == 2 && chunk[0] == 1);
        check("relay still held", !producer.isDone());
        relay.read(16).get();
        check("relay producer released", producer.get(1, TimeUnit.SECONDS) == null);
        relay.finish(null);
        check("relay eof", relay.read(4).get() == null);
        relay.cancel();
        check("relay cancel", relay.cancelled());

        GuiPluginRuntime.Rendezvous failing = new GuiPluginRuntime.Rendezvous();
        failing.response(200, new LinkedHashMap<>());
        failing.awaitHead().get();
        CompletableFuture<Void> held = failing.receive(new byte[] {9, 8});
        failing.finish(new IllegalStateException("upstream"));
        byte[] tail = failing.read(1).get();
        check("relay tail kept", tail.length == 1 && tail[0] == 9);
        try {
            held.get();
            check("relay producer error", false);
        } catch (ExecutionException expected) {
            check("relay producer error", true);
        }
        failing.read(1).get();
        try {
            failing.read(1).get();
            check("relay terminal error", false);
        } catch (ExecutionException expected) {
            check("relay terminal error", "upstream".equals(expected.getCause().getMessage()));
        }
    }

    private static void contactAttachments() throws Exception {
        Map<String, Object> descriptor = new LinkedHashMap<>();
        descriptor.put("type", "file");
        descriptor.put("attachmentID", "abc.DEF-1");
        byte[] data = "hello".getBytes(StandardCharsets.UTF_8);
        descriptor.put("sha256", ResourceBridge.sha256Hex(data));
        descriptor.put("size", (double) data.length);
        descriptor.put("mime", "text/plain");
        descriptor.put("filename", "note.txt");
        descriptor.put("generation", 7.0);
        Map<String, Object> source = new LinkedHashMap<>();
        source.put("kind", "contact");
        source.put("assistantID", "assistant 1");
        source.put("descriptor", descriptor);
        ResourceBridge.ContactAttachment contact = ResourceBridge.ContactAttachment.parse(source);
        check("contact route encodes", contact.route.equals("/api/yuri/assistants/assistant%201/contact/attachments/abc.DEF-1"));
        check("contact generation route", contact.generationRoute.endsWith("/contact/messages?limit=1"));
        check("contact name", contact.name.equals("note.txt"));
        check("contact descriptor round trip", contact.descriptor().get("generation").equals(7L));
        check("contact descriptor omits absent", !contact.descriptor().containsKey("filename") == false);

        FakeLease lease = new FakeLease();
        lease.raw("/api/yuri/assistants/assistant%201/contact/messages?limit=1", 200, "application/json",
                "{\"generation\":7}".getBytes(StandardCharsets.UTF_8));
        lease.raw(contact.route, 200, "text/plain", data);
        HostLease.RawResponse verified = contact.readVerified(1000, lease);
        check("contact verified bytes", verified.data.length == 5);

        lease.reset();
        lease.raw("/api/yuri/assistants/assistant%201/contact/messages?limit=1", 200, "application/json",
                "{\"generation\":8}".getBytes(StandardCharsets.UTF_8));
        expectCode("contact stale generation", "stale", () -> contact.readVerified(1000, lease));

        Map<String, Object> wrongHash = new LinkedHashMap<>(descriptor);
        wrongHash.put("sha256", "b".repeat(64));
        Map<String, Object> badSource = new LinkedHashMap<>(source);
        badSource.put("descriptor", wrongHash);
        ResourceBridge.ContactAttachment mismatch = ResourceBridge.ContactAttachment.parse(badSource);
        FakeLease mismatchLease = new FakeLease();
        mismatchLease.raw(mismatch.generationRoute, 200, "application/json", "{\"generation\":7}".getBytes(StandardCharsets.UTF_8));
        mismatchLease.raw(mismatch.route, 200, "text/plain", data);
        expectCode("contact digest mismatch", "invalid", () -> mismatch.readVerified(1000, mismatchLease));

        Map<String, Object> legacy = new LinkedHashMap<>(descriptor);
        legacy.remove("generation");
        Map<String, Object> legacySource = new LinkedHashMap<>(source);
        legacySource.put("descriptor", legacy);
        ResourceBridge.ContactAttachment legacyContact = ResourceBridge.ContactAttachment.parse(legacySource);
        check("legacy contact has no generation", legacyContact.generation == null);

        Map<String, Object> boolSize = new LinkedHashMap<>(descriptor);
        boolSize.put("size", Boolean.TRUE);
        Map<String, Object> badSizeSource = new LinkedHashMap<>(source);
        badSizeSource.put("descriptor", boolSize);
        expectInvalid("contact boolean size", () -> ResourceBridge.ContactAttachment.parse(badSizeSource));

        Map<String, Object> tooBig = new LinkedHashMap<>(descriptor);
        tooBig.put("size", (double) (ResourceMediaPolicy.BINARY_LIMIT + 1));
        Map<String, Object> tooBigSource = new LinkedHashMap<>(source);
        tooBigSource.put("descriptor", tooBig);
        expectInvalid("contact size limit", () -> ResourceBridge.ContactAttachment.parse(tooBigSource));

        Map<String, Object> extra = new LinkedHashMap<>(source);
        extra.put("path", "/etc/passwd");
        expectInvalid("contact extra key", () -> ResourceBridge.ContactAttachment.parse(extra));

        Map<String, Object> traversalName = new LinkedHashMap<>(descriptor);
        traversalName.put("filename", "../secret");
        Map<String, Object> traversalSource = new LinkedHashMap<>(source);
        traversalSource.put("descriptor", traversalName);
        expectInvalid("contact traversal name", () -> ResourceBridge.ContactAttachment.parse(traversalSource));
    }

    private static void previewRequests() throws Exception {
        Map<String, Object> expected = new LinkedHashMap<>();
        expected.put("hostID", "host");
        expected.put("lease", "1b4e28ba-2fa1-11d2-883f-0016d3cca427");
        Map<String, Object> html = new LinkedHashMap<>();
        html.put("kind", "html");
        html.put("directory", "/project");
        html.put("path", "/project/index.html");
        html.put("expectedHost", expected);
        html.put("owner", "owner-1");
        ResourceWebPreviewBridge.Request request = ResourceWebPreviewBridge.Request.parse(html);
        check("preview request scope", request.scope.directory.equals("/project"));

        Map<String, Object> loopback = new LinkedHashMap<>();
        loopback.put("kind", "loopback");
        loopback.put("url", "https://localhost:5173/app");
        loopback.put("expectedHost", expected);
        loopback.put("owner", "owner_2");
        ResourceWebPreviewBridge.Request parsed = ResourceWebPreviewBridge.Request.parse(loopback);
        check("preview loopback", parsed.url.equals("https://localhost:5173/app") && parsed.scope == null);

        Map<String, Object> badOwner = new LinkedHashMap<>(html);
        badOwner.put("owner", "bad owner!");
        expectInvalid("preview owner", () -> ResourceWebPreviewBridge.Request.parse(badOwner));

        Map<String, Object> extra = new LinkedHashMap<>(html);
        extra.put("sessionId", "x");
        expectInvalid("preview extra key", () -> ResourceWebPreviewBridge.Request.parse(extra));

        Map<String, Object> svg = new LinkedHashMap<>();
        svg.put("lease", "1b4e28ba-2fa1-11d2-883f-0016d3cca427");
        svg.put("expectedHost", expected);
        svg.put("active", true);
        ResourceSVGImageComponent.Request svgRequest = ResourceSVGImageComponent.Request.parse(svg);
        check("svg request", svgRequest.active && svgRequest.lease.startsWith("1b4e28ba"));
        Map<String, Object> inactive = new LinkedHashMap<>(svg);
        inactive.put("active", "yes");
        expectInvalid("svg active type", () -> ResourceSVGImageComponent.Request.parse(inactive));

        String wrapper = ResourceSVGImageComponent.wrapper("<svg/>".getBytes(StandardCharsets.UTF_8));
        check("svg wrapper policy", wrapper.contains("script-src 'none'") && wrapper.contains("data:image/svg+xml;base64,"));
        try {
            ResourceSVGImageComponent.wrapper(new byte[ResourceSVGImageComponent.BYTE_LIMIT + 1]);
            check("svg byte limit", false);
        } catch (ResourceFailure expectedFailure) {
            check("svg byte limit", expectedFailure.code.equals("limit"));
        }

        check("raster edge cap", ResourceRasterImageComponent.maximumPixel(8000, 1000) == 4096);
        check("raster no upscale", ResourceRasterImageComponent.maximumPixel(3000, 2000) == 3000);
        int rasterSquare = ResourceRasterImageComponent.maximumPixel(12000, 12000);
        check("raster square budget", rasterSquare > 0 && rasterSquare <= 4096
                && (long) rasterSquare * rasterSquare <= ResourceRasterImageComponent.MAX_PIXEL_COUNT);
        check("raster default budget", ResourceRasterImageComponent.maximumPixel(0, 0)
                == ResourceRasterImageComponent.MAX_PIXEL_SIZE);
        int[] rasterRotated = ResourceRasterImageComponent.displaySize(4000, 3000, 6);
        check("raster exif swap", rasterRotated[0] == 3000 && rasterRotated[1] == 4000);
        int[] rasterUpright = ResourceRasterImageComponent.displaySize(4000, 3000, 1);
        check("raster upright size", rasterUpright[0] == 4000 && rasterUpright[1] == 3000);
        int[] rasterUnknown = ResourceRasterImageComponent.displaySize(0, 0, 6);
        check("raster unknown bounds", rasterUnknown[0] == 0 && rasterUnknown[1] == 0);

        check("plugin asset entry", GuiPluginPreviewScope.assetPath("/index.html"));        check("plugin asset files", GuiPluginPreviewScope.assetPath("/assets/entry.js"));
        check("plugin asset outside", !GuiPluginPreviewScope.assetPath("/other.js"));
        check("plugin asset url", GuiPluginPreviewScope.asset("yuri-plugin://owner/assets/a.js", "owner").equals("/assets/a.js"));
        expectInvalid("plugin asset query", () -> GuiPluginPreviewScope.asset("yuri-plugin://owner/assets/a.js?x=1", "owner"));
        expectInvalid("plugin asset owner", () -> GuiPluginPreviewScope.asset("yuri-plugin://other/index.html", "owner"));
        expectInvalid("plugin asset port", () -> GuiPluginPreviewScope.asset("yuri-plugin://owner:80/index.html", "owner"));
    }

    private static void exportRequests() throws Exception {
        Map<String, Object> snapshot = new LinkedHashMap<>();
        snapshot.put("html", "<div>ok</div>");
        snapshot.put("width", 400.0);
        snapshot.put("height", 900.0);
        Map<String, Object> input = new LinkedHashMap<>();
        input.put("taskId", "task-1");
        input.put("snapshot", snapshot);
        input.put("filename", "report.html");
        YuriViewExportRenderer.Request request = new YuriViewExportRenderer.Request(input, false);
        check("export filename", request.filename.equals("report.png"));
        check("export image size", request.imageWidth() == 800 && request.imageHeight() == 1800);
        check("export document", request.document().contains("width:400px!important"));

        Map<String, Object> pdf = new LinkedHashMap<>(input);
        pdf.put("pageSize", "a4");
        check("export pdf filename", new YuriViewExportRenderer.Request(pdf, true).filename.equals("report.pdf"));
        pdf.put("filename", "report.v2.pdf");
        check("export preserves a versioned filename", new YuriViewExportRenderer.Request(pdf, true).filename.equals("report.v2.pdf"));
        Map<String, Object> badPage = new LinkedHashMap<>(input);
        badPage.put("pageSize", "a4");
        expectCode("export page without pdf", "EXPORT_INVALID_INPUT", () -> new YuriViewExportRenderer.Request(badPage, false));
        badPage.put("pageSize", false);
        expectCode("export invalid PDF page size", "EXPORT_INVALID_INPUT", () -> new YuriViewExportRenderer.Request(badPage, true));

        Map<String, Object> script = new LinkedHashMap<>(input);
        Map<String, Object> scriptSnapshot = new LinkedHashMap<>(snapshot);
        scriptSnapshot.put("html", "<script>alert(1)</script>");
        script.put("snapshot", scriptSnapshot);
        expectCode("export script", "EXPORT_FORBIDDEN", () -> new YuriViewExportRenderer.Request(script, false));

        Map<String, Object> huge = new LinkedHashMap<>(input);
        Map<String, Object> hugeSnapshot = new LinkedHashMap<>(snapshot);
        hugeSnapshot.put("width", 5000.0);
        huge.put("snapshot", hugeSnapshot);
        expectCode("export width", "EXPORT_TOO_LARGE", () -> new YuriViewExportRenderer.Request(huge, false));

        Map<String, Object> fractional = new LinkedHashMap<>(input);
        Map<String, Object> fractionalSnapshot = new LinkedHashMap<>(snapshot);
        fractionalSnapshot.put("width", 10.5);
        fractional.put("snapshot", fractionalSnapshot);
        expectCode("export fractional", "EXPORT_INVALID_INPUT", () -> new YuriViewExportRenderer.Request(fractional, false));

        Map<String, Object> traversal = new LinkedHashMap<>(input);
        traversal.put("filename", "../evil");
        expectCode("export filename", "EXPORT_INVALID_INPUT", () -> new YuriViewExportRenderer.Request(traversal, false));

        // The 32768 px ceiling already bounds A4 pages far below the 128-page cap.
        Map<String, Object> tall = new LinkedHashMap<>(snapshot);
        tall.put("height", 32768.0);
        tall.put("width", 200.0);
        Map<String, Object> tallest = new LinkedHashMap<>(input);
        tallest.put("snapshot", tall);
        tallest.put("pageSize", "letter");
        YuriViewExportRenderer.Request letter = new YuriViewExportRenderer.Request(tallest, true);
        check("export tall PDF uses letter and paginates", letter.letter && letter.pageCount() == 34);
        Map<String, Object> pixels = new LinkedHashMap<>(input);
        Map<String, Object> pixelSnapshot = new LinkedHashMap<>(snapshot);
        pixelSnapshot.put("width", 2048.0);
        pixelSnapshot.put("height", 8192.0);
        pixels.put("snapshot", pixelSnapshot);
        expectCode("export max pixels", "EXPORT_TOO_LARGE", () -> new YuriViewExportRenderer.Request(pixels, false));
        check("export limits", YuriViewExportRenderer.Request.limits().get("maxPixels").equals(YuriViewExportRenderer.MAX_PIXELS));
        Map<String, Object> capabilities = GuiPluginDeviceBridge.exportCapabilities();
        check("live WebView export", Boolean.TRUE.equals(capabilities.get("livePreview")));
        Map<String, Object> live = new LinkedHashMap<>(input);
        live.put("snapshot", Map.of("live", true, "width", 1137.0, "height", 7481.0));
        check("large preview remains bounded", new YuriViewExportRenderer.Request(live, false).imageWidth() == 1137);
        check("live PDF", new YuriViewExportRenderer.Request(live, true).pageCount() > 1);
        live.put("snapshot", Map.of("live", true, "html", "x", "width", 300.0, "height", 900.0));
        expectCode("mixed export", "EXPORT_INVALID_INPUT", () -> new YuriViewExportRenderer.Request(live, false));
        check("Android exposes both export contracts", Boolean.TRUE.equals(capabilities.get("exportPDF"))
                && Boolean.TRUE.equals(capabilities.get("exportLongImage")));
    }

    private static void devicePolicy() {
        try {
            check("device filename", GuiPluginDeviceBridge.filename("a.txt").equals("a.txt"));
            expectCode("device filename slash", "GUI_PLUGIN_INVALID_INPUT", () -> GuiPluginDeviceBridge.filename("a/b"));
            expectCode("device filename dotdot", "GUI_PLUGIN_INVALID_INPUT", () -> GuiPluginDeviceBridge.filename(".."));
            check("device external", GuiPluginDeviceBridge.external("https://example.com/x").equals("https://example.com/x"));
            check("device mailto", GuiPluginDeviceBridge.external("mailto:a@b.c").equals("mailto:a@b.c"));
            expectCode("device localhost", "GUI_PLUGIN_UNSUPPORTED", () -> GuiPluginDeviceBridge.external("http://localhost:3000/x"));
            expectCode("device ftp", "GUI_PLUGIN_INVALID_INPUT", () -> GuiPluginDeviceBridge.external("ftp://example.com/x"));
            expectCode("device credentials", "GUI_PLUGIN_INVALID_INPUT", () -> GuiPluginDeviceBridge.external("https://u:p@example.com/x"));

            Map<String, Object> toast = new LinkedHashMap<>();
            toast.put("title", "Saved");
            toast.put("description", "now");
            toast.put("variant", "success");
            toast.put("duration", 1000.0);
            GuiPluginDeviceBridge.ToastModel model = GuiPluginDeviceBridge.toast(toast);
            check("device toast text", model.text.equals("Saved\nnow") && model.seconds == 1.0);
            String identity = GuiPluginDeviceBridge.toastIdentity("owner", toast);
            check("device toast identity sorted", identity.startsWith("{\"description\""));
            Map<String, Object> withIcon = new LinkedHashMap<>(toast);
            withIcon.put("icon", "x");
            expectCode("device toast icon", "GUI_PLUGIN_UNSUPPORTED", () -> GuiPluginDeviceBridge.toast(withIcon));
            Map<String, Object> extra = new LinkedHashMap<>(toast);
            extra.put("actions", new ArrayList<>());
            expectCode("device toast actions", "GUI_PLUGIN_UNSUPPORTED", () -> GuiPluginDeviceBridge.toast(extra));
            Map<String, Object> negative = new LinkedHashMap<>(toast);
            negative.put("duration", -1.0);
            expectCode("device toast duration", "GUI_PLUGIN_INVALID_INPUT", () -> GuiPluginDeviceBridge.toast(negative));
            check("device reply", Boolean.TRUE.equals(GuiPluginDeviceBridge.reply(true, 1, null).get("ok")));
            Map<String, Object> error = GuiPluginDeviceBridge.reply(false, null, "EXPORT_BUSY");
            check("device error reply", ((Map<?, ?>) error.get("error")).get("code").equals("EXPORT_BUSY"));
        } catch (ResourceFailure unexpected) {
            check("device policy unexpected failure: " + unexpected.code, false);
        }
    }

    // ------------------------------------------------------------------ helpers

    private interface Body { void run() throws Exception; }

    private static void check(String name, boolean condition) {
        if (condition) {
            passed += 1;
        } else {
            failures.add(name);
        }
    }

    private static void expectInvalid(String name, Body body) {
        expectCode(name, "invalid", body);
    }

    private static void expectFailure(String name, Body body) {
        try {
            body.run();
            check(name + " (no failure)", false);
        } catch (Exception expected) {
            check(name, true);
        }
    }

    private static void expectCode(String name, String code, Body body) {
        try {
            body.run();
            check(name + " (no failure)", false);
        } catch (ResourceFailure failure) {
            check(name + " [" + failure.code + "]", failure.code.equals(code));
        } catch (YuriViewExportRenderer.Failure failure) {
            check(name + " [" + failure.code + "]", failure.code.equals(code));
        } catch (Exception other) {
            check(name + " (unexpected " + other.getClass().getSimpleName() + ": " + other.getMessage() + ")", false);
        }
    }

    /** Minimal authenticated transport: exact path -> fixed response, else 404. */
    private static final class FakeLease implements HostLease {
        private final Map<String, RawResponse> responses = new LinkedHashMap<>();
        private final Scope scope = new Scope("host", "1b4e28ba-2fa1-11d2-883f-0016d3cca427");
        private boolean current = true;

        void reset() { responses.clear(); current = true; }

        void raw(String path, int status, String mime, byte[] data) {
            responses.put(path, new RawResponse(status, mime, data));
        }

        @Override public Scope scope() { return scope; }

        @Override public boolean isCurrent() { return current; }

        @Override public void onRetire(Runnable cleanup) { }

        @Override public CompletableFuture<JsonResponse> json(String path, String method, Map<String, ?> body) {
            return CompletableFuture.completedFuture(new JsonResponse(404, null));
        }

        @Override public CompletableFuture<RawResponse> read(String path, int limit) {
            RawResponse response = responses.get(path);
            if (response == null) return CompletableFuture.completedFuture(new RawResponse(404, "text/plain", new byte[0]));
            return CompletableFuture.completedFuture(response);
        }

        @Override public CompletableFuture<Socket> openWebSocket(String path, SocketListener listener) {
            return CompletableFuture.completedFuture(null);
        }
    }
}
