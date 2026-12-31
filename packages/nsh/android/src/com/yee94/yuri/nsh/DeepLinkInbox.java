package com.yee94.yuri.nsh;

import java.util.Locale;

/**
 * In-memory deep-link gate and one-shot buffer shared by Android cold/hot launches.
 * Never logs or persists links. Rejects legacy {@code connect} links and malformed {@code login}
 * links while delivering valid {@code yuri://login?issuer=<64hex>&ticket=<64hex>} verbatim to TS.
 */
public final class DeepLinkInbox {
    public static final int MAX_LINK_LENGTH = 16384;
    private static final String LOGIN_PREFIX = "yuri://login?";
    private static final int LOGIN_TOTAL_LENGTH = LOGIN_PREFIX.length() + 143;

    private String pendingLink;
    private boolean visible;
    private boolean deepLinkReady;

    public static boolean isLowerHex64(String value) {
        if (value == null || value.length() != 64) return false;
        for (int i = 0; i < 64; i++) {
            char c = value.charAt(i);
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
        }
        return true;
    }

    /** Strict parity with packages/ui/src/lib/tandemLogin.ts ({@code parseTandemLogin}). */
    public static boolean isValidLoginLink(String raw) {
        if (raw == null || raw.length() != LOGIN_TOTAL_LENGTH || !raw.startsWith(LOGIN_PREFIX)) {
            return false;
        }
        String query = raw.substring(LOGIN_PREFIX.length());
        int amp = query.indexOf('&');
        if (amp < 0 || query.indexOf('&', amp + 1) >= 0) return false;
        String first = query.substring(0, amp);
        String second = query.substring(amp + 1);
        if (first.startsWith("issuer=") && second.startsWith("ticket=")) {
            return isLowerHex64(first.substring(7)) && isLowerHex64(second.substring(7));
        }
        if (first.startsWith("ticket=") && second.startsWith("issuer=")) {
            return isLowerHex64(first.substring(7)) && isLowerHex64(second.substring(7));
        }
        return false;
    }

    private static String routeToken(RuntimeHostUri.Parts parts) {
        if (parts.host != null && !parts.host.isEmpty()) {
            return parts.host.toLowerCase(Locale.ROOT);
        }
        String path = parts.path == null ? "" : parts.path;
        int start = 0;
        while (start < path.length() && path.charAt(start) == '/') start++;
        int end = path.indexOf('/', start);
        String token = end >= 0 ? path.substring(start, end) : path.substring(start);
        return token.toLowerCase(Locale.ROOT);
    }

    public static boolean isAccepted(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_LINK_LENGTH) return false;
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(raw);
        if (parts == null || parts.scheme == null) return false;
        String scheme = parts.scheme.toLowerCase(Locale.ROOT);
        if (scheme.isEmpty() || "http".equals(scheme) || "https".equals(scheme)) return false;
        String route = routeToken(parts);
        if ("connect".equals(route)) return false;
        if ("login".equals(route)) return isValidLoginLink(raw);
        return true;
    }

    public boolean hasPendingLink() {
        return pendingLink != null;
    }

    public boolean pendingLinkIsLogin() {
        return pendingLink != null && isValidLoginLink(pendingLink);
    }

    public boolean receive(String raw) {
        if (!isAccepted(raw)) return false;
        pendingLink = raw;
        return true;
    }

    public void setVisible(boolean value) {
        visible = value;
    }

    public void markReady() {
        deepLinkReady = true;
    }

    public String takeReady() {
        if (!visible || !deepLinkReady || pendingLink == null) return null;
        String link = pendingLink;
        pendingLink = null;
        return link;
    }

    public void clearLogin() {
        if (pendingLinkIsLogin()) {
            pendingLink = null;
        }
    }
}
