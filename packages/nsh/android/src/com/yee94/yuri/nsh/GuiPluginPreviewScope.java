package com.yee94.yuri.nsh;

import java.net.URI;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/** Scoped plugin document: scheme, entry, asset paths and response headers. */
final class GuiPluginPreviewScope {
    enum NetworkMode { NONE, DIRECT, PROXIED }

    static final String SCHEME = "yuri-plugin";
    static final String ENTRY = "/index.html";
    static final int LIMIT = ResourceWebPreviewScope.RESPONSE_LIMIT;
    static final int REPLY_LIMIT = GuiPluginRuntime.REPLY_LIMIT;
    static final int TOTAL_LIMIT = ResourceWebPreviewScope.TOTAL_LIMIT;
    static final String POLICY = "default-src 'none'; script-src 'self' blob: 'unsafe-eval' 'unsafe-inline'; "
            + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
            + "connect-src 'self'; frame-src 'self' blob:; worker-src 'none'; object-src 'none'; "
            + "base-uri 'none'; form-action 'none'";
    private static final String DIRECT_POLICY = "default-src 'none'; script-src 'self' https: blob: 'unsafe-eval' 'unsafe-inline'; "
            + "style-src 'self' https: 'unsafe-inline'; img-src 'self' https: data: blob:; font-src 'self' https: data:; "
            + "connect-src 'self' https: wss:; frame-src 'self' https: blob:; media-src 'self' https: blob:; "
            + "worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
    private static final String PROXIED_POLICY = "default-src 'none'; script-src 'self' http: https: blob: 'unsafe-eval' 'unsafe-inline'; "
            + "style-src 'self' http: https: 'unsafe-inline'; img-src 'self' http: https: data: blob:; font-src 'self' http: https: data:; "
            + "connect-src 'self' http: https: ws: wss:; frame-src 'self' http: https: blob:; media-src 'self' http: https: blob:; "
            + "worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
    // Resource documents execute scripts in an opaque sandbox origin: omitting
    // allow-same-origin keeps a same-origin child from reaching parent eval.
    static final String RESOURCE_POLICY = "default-src 'none'; sandbox allow-scripts allow-modals allow-downloads; "
            + "script-src yuri-plugin: blob: 'unsafe-eval' 'unsafe-inline'; style-src yuri-plugin: 'unsafe-inline'; "
            + "img-src yuri-plugin: data: blob:; font-src yuri-plugin: data:; connect-src yuri-plugin:; "
            + "frame-src yuri-plugin: blob:; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
    private static final String DIRECT_RESOURCE_POLICY = "default-src 'none'; sandbox allow-scripts allow-modals allow-downloads; "
            + "script-src yuri-plugin: https: blob: 'unsafe-eval' 'unsafe-inline'; style-src yuri-plugin: https: 'unsafe-inline'; "
            + "img-src yuri-plugin: https: data: blob:; font-src yuri-plugin: https: data:; connect-src yuri-plugin: https: wss:; "
            + "frame-src yuri-plugin: https: blob:; media-src yuri-plugin: https: blob:; worker-src 'none'; object-src 'none'; "
            + "base-uri 'none'; form-action 'none'";
    private static final String PROXIED_RESOURCE_POLICY = "default-src 'none'; sandbox allow-scripts allow-modals allow-downloads; "
            + "script-src yuri-plugin: http: https: blob: 'unsafe-eval' 'unsafe-inline'; style-src yuri-plugin: http: https: 'unsafe-inline'; "
            + "img-src yuri-plugin: http: https: data: blob:; font-src yuri-plugin: http: https: data:; connect-src yuri-plugin: http: https: ws: wss:; "
            + "frame-src yuri-plugin: http: https: blob:; media-src yuri-plugin: http: https: blob:; worker-src 'none'; object-src 'none'; "
            + "base-uri 'none'; form-action 'none'";

    private GuiPluginPreviewScope() {}

    static Map<String, String> responseHeaders(GuiPluginPreviewBridge.Response response, boolean applicationDocument,
            boolean directNetwork, String origin) {
        return responseHeaders(response, applicationDocument, directNetwork ? NetworkMode.DIRECT : NetworkMode.NONE, origin);
    }

    static Map<String, String> responseHeaders(GuiPluginPreviewBridge.Response response, boolean applicationDocument,
            NetworkMode networkMode, String origin) {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", response.mime);
        String policy;
        if (applicationDocument) {
            policy = networkMode == NetworkMode.PROXIED ? PROXIED_POLICY
                    : networkMode == NetworkMode.DIRECT ? DIRECT_POLICY : POLICY;
        } else {
            String raw = networkMode == NetworkMode.PROXIED ? PROXIED_RESOURCE_POLICY
                    : networkMode == NetworkMode.DIRECT ? DIRECT_RESOURCE_POLICY : RESOURCE_POLICY;
            policy = raw.replace("yuri-plugin:", origin);
        }
        headers.put("Content-Security-Policy", policy
                + (response.headers.containsKey("content-security-policy") ? ", " + response.headers.get("content-security-policy") : ""));
        headers.put("Cache-Control", "no-store");
        headers.put("Referrer-Policy", "no-referrer");
        headers.put("X-Content-Type-Options", "nosniff");
        if (!applicationDocument) {
            headers.put("Access-Control-Allow-Origin", "*");
            headers.put("Cross-Origin-Resource-Policy", "cross-origin");
        }
        return headers;
    }

    static boolean proxiedHttpOrHttps(String value) {
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(value);
        if (parts == null || !parts.authority || parts.host == null || parts.userInfo != null) return false;
        if (!"http".equals(parts.scheme) && !"https".equals(parts.scheme)) return false;
        String host = parts.host.toLowerCase(Locale.ROOT).replaceFirst("\\.$", "");
        return !host.isEmpty() && !host.endsWith(".invalid");
    }

    static boolean externalHttps(String value) {
        try {
            URI url = URI.create(value);
            String host = url.getHost();
            if (!"https".equalsIgnoreCase(url.getScheme()) || host == null || url.getUserInfo() != null) return false;
            host = host.toLowerCase(Locale.ROOT).replaceFirst("\\.$", "");
            return !host.equals("localhost") && !host.endsWith(".localhost") && !host.endsWith(".invalid")
                    && !host.startsWith("127.") && !host.equals("0.0.0.0") && !host.equals("[::1]");
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    static boolean assetPath(String path) {
        return path != null && ResourceWebPreviewScope.canonicalFile(path) && !path.contains("%")
                && (path.equals(ENTRY) || path.startsWith("/assets/"));
    }

    /** Strict asset URL: exact scheme/owner, no query/fragment, entry or `/assets/…`. */
    static String asset(String url, String owner) throws ResourceFailure {
        ResourceWebPreviewScope.UrlParts parts = ResourceWebPreviewScope.UrlParts.parse(url);
        if (parts == null || !parts.scheme.equals(SCHEME) || !owner.equals(parts.host)
                || parts.userInfo != null || parts.port != -1 || parts.query != null || parts.fragment != null) {
            throw ResourceFailure.invalid();
        }
        String path = ResourceWebPreviewScope.percentDecode(parts.path);
        if (path == null || !ResourceWebPreviewScope.canonicalFile(path) || path.contains("%") || !assetPath(path)) {
            throw ResourceFailure.invalid();
        }
        return path;
    }
}
