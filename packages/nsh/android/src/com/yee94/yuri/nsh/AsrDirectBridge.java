package com.yee94.yuri.nsh;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.media.MediaRecorder;
import android.os.Build;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import javax.crypto.Cipher;
import javax.crypto.spec.SecretKeySpec;

/**
 * Generic direct-ASR native bridge for Android:
 * - In-memory low-latency microphone capture (16kHz PCM16LE + MediaCodec 20ms Opus on API 29+)
 * - Persistent isolated headless WebView (V8) driver runtime that compiles each plugin driver
 *   ONCE per hash and reuses it across dictations (works in Release builds where NSH QuickJS
 *   disables `new Function`)
 * - Native javax.crypto / MessageDigest / SecureRandom primitives and allowlisted wss:// sockets
 * Contains zero third-party ASR protocol knowledge.
 */
public final class AsrDirectBridge {
    private static final int SAMPLE_RATE = 16_000;
    private static final int FRAME_BYTES_20MS = 640;
    private static final int MAX_DRIVER_CODE_BYTES = 256 * 1024;
    private static final int MAX_SOCKETS = 8;
    private static final Set<String> FORBIDDEN_HEADERS = Set.of(
            "host", "upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "content-length");

    private final Activity activity;
    private final NshView view;
    private final ExecutorService io;
    private final ExecutorService wsWrite;
    private final Object captureLock = new Object();
    private final Set<String> cancelledBeforeStart = new HashSet<>();
    private final DriverRuntime driverRuntime;

    private Runnable beforeCapture = () -> {};
    private BroadcastReceiver noisy;
    private volatile boolean foreground = true;
    private volatile boolean destroyed = false;
    private volatile Boolean opusSupportedCache;

    private String activeSessionId;
    private DirectCapture activeCapture;

    public AsrDirectBridge(Activity activity, NshView view) {
        this.activity = activity;
        this.view = view;
        this.io = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "yuri-asr-direct");
            t.setDaemon(true);
            return t;
        });
        this.wsWrite = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "yuri-asr-direct-ws-tx");
            t.setDaemon(true);
            return t;
        });
        this.driverRuntime = new DriverRuntime();
    }

    public void setBeforeCapture(Runnable hook) {
        this.beforeCapture = hook == null ? () -> {} : hook;
    }

    public void install() {
        view.handle("asrDirect.capabilities", (data, reply) -> dispatch(() -> {
            List<String> formats = new ArrayList<>();
            if (isOpusEncoderAvailable()) formats.add("opus-20ms");
            formats.add("pcm16-16k");
            Map<String, Object> caps = new LinkedHashMap<>();
            caps.put("audioFormats", formats);
            caps.put("driverRuntime", "native");
            caps.put("maximumSeconds", 60L);
            return caps;
        }, reply));

        view.handle("asrDirect.driverLoad", (data, reply) -> dispatch(() -> driverLoad(data), reply));
        view.handle("asrDirect.sessionStart", (data, reply) -> dispatch(() -> sessionStart(data), reply));
        view.handle("asrDirect.sessionReplay", (data, reply) -> dispatch(() -> sessionReplay(data), reply));
        view.handle("asrDirect.sessionFinish", (data, reply) -> dispatch(() -> sessionFinish(data), reply));
        view.handle("asrDirect.sessionCancel", (data, reply) -> dispatch(() -> {
            sessionCancel(data);
            return null;
        }, reply));

        observeRouteLoss();
    }

    public void setForeground(boolean active) {
        if (destroyed) return;
        foreground = active;
        if (!active) invalidate();
    }

    public void invalidate() {
        String sessionId;
        DirectCapture capture;
        synchronized (captureLock) {
            sessionId = activeSessionId;
            capture = activeCapture;
            activeSessionId = null;
            activeCapture = null;
            cancelledBeforeStart.clear();
        }
        if (capture != null) capture.cancel();
        driverRuntime.invalidateAll();
        if (sessionId != null) {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("sessionId", sessionId);
            view.send("asrDirect.invalidated", payload);
        }
    }

    public void shutdown() {
        destroyed = true;
        unregisterRouteLoss();
        invalidate();
        driverRuntime.destroy();
        wsWrite.shutdownNow();
        io.shutdownNow();
    }

    private void observeRouteLoss() {
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) {
                if (intent != null && AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                    invalidate();
                }
            }
        };
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                activity.registerReceiver(receiver, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                        Context.RECEIVER_NOT_EXPORTED);
            } else {
                activity.registerReceiver(receiver, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
            }
            noisy = receiver;
        } catch (RuntimeException ignored) {
            noisy = null;
        }
    }

    private void unregisterRouteLoss() {
        BroadcastReceiver receiver = noisy;
        noisy = null;
        if (receiver == null) return;
        try {
            activity.unregisterReceiver(receiver);
        } catch (RuntimeException ignored) {
            // already unregistered
        }
    }

    private interface Work {
        Object run() throws Exception;
    }

    private void dispatch(Work work, NshHostReply reply) {
        if (destroyed) {
            reply.reject("asr_direct_cancelled");
            return;
        }
        io.execute(() -> {
            try {
                reply.resolve(work.run());
            } catch (Exception error) {
                Throwable root = error instanceof ExecutionException && error.getCause() != null
                        ? error.getCause() : error;
                String msg = root.getMessage();
                reply.reject(msg == null || msg.isEmpty() ? "asr_direct_failed" : msg);
            }
        });
    }

    private boolean isOpusEncoderAvailable() {
        Boolean cached = opusSupportedCache;
        if (cached != null) return cached;
        if (Build.VERSION.SDK_INT < 29) {
            opusSupportedCache = false;
            return false;
        }
        MediaCodec probe = null;
        try {
            probe = createOpusCodec();
            opusSupportedCache = true;
            return true;
        } catch (Exception ignored) {
            opusSupportedCache = false;
            return false;
        } finally {
            if (probe != null) {
                try { probe.release(); } catch (RuntimeException ignored) { /* released */ }
            }
        }
    }

    private static MediaCodec createOpusCodec() throws IOException {
        MediaFormat fmt = MediaFormat.createAudioFormat("audio/opus", SAMPLE_RATE, 1);
        fmt.setInteger(MediaFormat.KEY_BIT_RATE, 20_000);
        fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 4096);
        MediaCodec codec = MediaCodec.createEncoderByType("audio/opus");
        codec.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        return codec;
    }

    private Map<String, Object> driverLoad(Object raw) throws Exception {
        if (!(raw instanceof Map<?, ?> map)) throw new IllegalArgumentException("asr_direct_invalid");
        String hash = asNonEmptyString(map.get("hash"));
        Object codeObj = map.get("code");
        if (hash == null || hash.length() > 128 || !(codeObj instanceof String code)) {
            throw new IllegalArgumentException("asr_direct_invalid");
        }
        if (code.trim().isEmpty() || code.getBytes(StandardCharsets.UTF_8).length > MAX_DRIVER_CODE_BYTES) {
            throw new IllegalArgumentException("asr_direct_invalid");
        }
        boolean compiled = driverRuntime.loadDriver(hash, code);
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("hash", hash);
        res.put("compiled", compiled);
        return res;
    }

    private Map<String, Object> sessionStart(Object raw) throws Exception {
        if (!(raw instanceof Map<?, ?> map)) throw new IllegalArgumentException("asr_direct_invalid");
        String sessionId = asNonEmptyString(map.get("sessionId"));
        String hash = asNonEmptyString(map.get("hash"));
        String format = asNonEmptyString(map.get("format"));
        Object ticketObj = map.get("ticket");
        List<String> allowedOrigins = extractStringList(map.get("allowedOrigins"));
        if (sessionId == null || sessionId.length() > 128 || hash == null || hash.length() > 128
                || format == null || !(ticketObj instanceof Map<?, ?>) || allowedOrigins.isEmpty()) {
            throw new IllegalArgumentException("asr_direct_invalid");
        }
        boolean opus = "opus-20ms".equals(format);
        if (!opus && !"pcm16-16k".equals(format)) {
            throw new IllegalArgumentException("asr_direct_invalid");
        }
        if (opus && !isOpusEncoderAvailable()) {
            throw new IllegalStateException("asr_direct_opus_unavailable");
        }
        if (!foreground || destroyed) throw new IllegalStateException("asr_direct_background");

        String ticketJson = RuntimeBridgeJson.stringify(ticketObj);
        int maxSeconds = 60;
        Object maxRaw = map.get("maximumSeconds");
        if (maxRaw instanceof Number num) {
            maxSeconds = Math.max(1, Math.min(60, num.intValue()));
        }

        Runnable hook = beforeCapture;
        if (hook != null) hook.run();

        boolean granted = VoiceRecognitionPermissions.granted(activity, Manifest.permission.RECORD_AUDIO)
                || VoiceRecognitionPermissions.request(activity, Manifest.permission.RECORD_AUDIO);
        if (!granted) throw new IllegalStateException("asr_direct_permission_denied");
        if (!foreground || destroyed) throw new IllegalStateException("asr_direct_background");

        DirectCapture capture;
        synchronized (captureLock) {
            if (cancelledBeforeStart.remove(sessionId)) {
                throw new IllegalStateException("asr_direct_cancelled");
            }
            if (activeCapture != null || activeSessionId != null) {
                throw new IllegalStateException("asr_direct_busy");
            }
            capture = new DirectCapture(sessionId, opus, maxSeconds);
            capture.start();
            activeSessionId = sessionId;
            activeCapture = capture;
        }

        try {
            driverRuntime.startSession(sessionId, hash, ticketJson, allowedOrigins, false);
            synchronized (captureLock) {
                if (!sessionId.equals(activeSessionId)) {
                    throw new IllegalStateException("asr_direct_cancelled");
                }
            }
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("sessionId", sessionId);
            return result;
        } catch (Exception err) {
            DirectCapture toCancel = null;
            synchronized (captureLock) {
                if (sessionId.equals(activeSessionId)) {
                    activeSessionId = null;
                    toCancel = activeCapture;
                    activeCapture = null;
                }
            }
            if (toCancel != null) toCancel.cancel();
            driverRuntime.cancelSession(sessionId);
            throw err;
        }
    }

    private Map<String, Object> sessionReplay(Object raw) throws Exception {
        if (!(raw instanceof Map<?, ?> map)) throw new IllegalArgumentException("asr_direct_invalid");
        String sessionId = asNonEmptyString(map.get("sessionId"));
        String hash = asNonEmptyString(map.get("hash"));
        Object ticketObj = map.get("ticket");
        List<String> allowedOrigins = extractStringList(map.get("allowedOrigins"));
        if (sessionId == null || hash == null || !(ticketObj instanceof Map<?, ?>) || allowedOrigins.isEmpty()) {
            throw new IllegalArgumentException("asr_direct_invalid");
        }
        synchronized (captureLock) {
            if (!sessionId.equals(activeSessionId)) {
                throw new IllegalStateException("asr_direct_session_missing");
            }
        }
        String ticketJson = RuntimeBridgeJson.stringify(ticketObj);
        driverRuntime.startSession(sessionId, hash, ticketJson, allowedOrigins, true);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("sessionId", sessionId);
        return result;
    }

    private Map<String, Object> sessionFinish(Object raw) throws Exception {
        if (!(raw instanceof Map<?, ?> map)) throw new IllegalArgumentException("asr_direct_invalid");
        String sessionId = asNonEmptyString(map.get("sessionId"));
        if (sessionId == null) throw new IllegalArgumentException("asr_direct_invalid");

        DirectCapture capture;
        synchronized (captureLock) {
            if (!sessionId.equals(activeSessionId)) {
                throw new IllegalStateException("asr_direct_session_missing");
            }
            capture = activeCapture;
            activeCapture = null;
        }
        byte[] tail = capture != null ? capture.stopAndFlushTail() : new byte[0];
        String tailBase64 = tail.length == 0 ? "" : Base64.getEncoder().encodeToString(tail);
        try {
            String text = driverRuntime.finishSession(sessionId, tailBase64);
            synchronized (captureLock) {
                if (sessionId.equals(activeSessionId)) {
                    activeSessionId = null;
                }
            }
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("text", text == null ? "" : text);
            return result;
        } catch (Exception err) {
            String msg = err.getMessage();
            boolean expired = msg != null && msg.contains("asr_direct_ticket_expired");
            if (!expired) {
                synchronized (captureLock) {
                    if (sessionId.equals(activeSessionId)) {
                        activeSessionId = null;
                    }
                }
            }
            throw err;
        }
    }

    private void sessionCancel(Object raw) {
        if (!(raw instanceof Map<?, ?> map)) return;
        String sessionId = asNonEmptyString(map.get("sessionId"));
        if (sessionId == null) return;
        DirectCapture capture = null;
        synchronized (captureLock) {
            if (sessionId.equals(activeSessionId)) {
                activeSessionId = null;
                capture = activeCapture;
                activeCapture = null;
            } else {
                cancelledBeforeStart.add(sessionId);
                if (cancelledBeforeStart.size() > 32) {
                    cancelledBeforeStart.clear();
                    cancelledBeforeStart.add(sessionId);
                }
            }
        }
        if (capture != null) capture.cancel();
        driverRuntime.cancelSession(sessionId);
    }

    private boolean isSessionActive(String sessionId) {
        synchronized (captureLock) {
            return sessionId.equals(activeSessionId);
        }
    }

    private static List<String> extractStringList(Object raw) {
        List<String> out = new ArrayList<>();
        if (raw instanceof List<?> list) {
            for (Object item : list) {
                if (item instanceof String s && !s.isBlank()) {
                    out.add(s);
                }
            }
        }
        return out;
    }

    static String normalizedWssOrigin(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        RuntimeHostUri.Parts parts = RuntimeHostUri.parse(trimmed);
        if (parts == null || !parts.authority || parts.scheme == null || parts.host == null) return null;
        if (!"wss".equalsIgnoreCase(parts.scheme)) return null;
        if (trimmed.contains("@")) return null;
        String host = parts.host.toLowerCase(Locale.ROOT);
        if (isForbiddenHost(host)) return null;
        if (parts.port != null && parts.port != 443) {
            return "wss://" + host + ":" + parts.port;
        }
        return "wss://" + host;
    }

    static void validateWssUrl(String url, List<String> allowedOrigins) {
        String targetOrigin = normalizedWssOrigin(url);
        if (targetOrigin == null) throw new SecurityException("asr_direct_origin_not_allowed");
        Set<String> allowed = new HashSet<>();
        for (String origin : allowedOrigins) {
            String norm = normalizedWssOrigin(origin);
            if (norm != null) allowed.add(norm);
        }
        if (allowed.isEmpty() || !allowed.contains(targetOrigin)) {
            throw new SecurityException("asr_direct_origin_not_allowed");
        }
    }

    static boolean isForbiddenHost(String rawHost) {
        if (rawHost == null) return true;
        String host = rawHost.trim().toLowerCase(Locale.ROOT);
        if (host.startsWith("[") && host.endsWith("]")) {
            host = host.substring(1, host.length() - 1);
        }
        if (host.isEmpty() || "localhost".equals(host) || host.endsWith(".localhost") || host.endsWith(".local")) {
            return true;
        }
        if ("::1".equals(host) || "::".equals(host) || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
            return true;
        }
        if (host.startsWith("::ffff:")) {
            return isForbiddenHost(host.substring(7));
        }
        String[] parts = host.split("\\.");
        if (parts.length == 4) {
            try {
                int a = Integer.parseInt(parts[0]);
                int b = Integer.parseInt(parts[1]);
                int c = Integer.parseInt(parts[2]);
                int d = Integer.parseInt(parts[3]);
                if (a >= 0 && a <= 255 && b >= 0 && b <= 255 && c >= 0 && c <= 255 && d >= 0 && d <= 255) {
                    if (a == 0 || a == 10 || a == 127) return true;
                    if (a == 169 && b == 254) return true;
                    if (a == 172 && b >= 16 && b <= 31) return true;
                    if (a == 192 && b == 168) return true;
                    if (a == 100 && b >= 64 && b <= 127) return true;
                }
            } catch (NumberFormatException ignored) {
                // DNS name, not IPv4 literal
            }
        }
        return false;
    }

    private static String asNonEmptyString(Object value) {
        if (!(value instanceof String s)) return null;
        String trimmed = s.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static String jsLiteral(String value) {
        try {
            return RuntimeBridgeJson.stringify(value == null ? "" : value)
                    .replace("\u2028", "\\u2028")
                    .replace("\u2029", "\\u2029");
        } catch (RuntimeBridgeFailure err) {
            return "\"\"";
        }
    }

    /**
     * Pure-JVM cryptographic primitives bridged into the headless driver WebView.
     */
    static final class Crypto {
        private static final SecureRandom RNG = new SecureRandom();
        private static final char[] HEX = "0123456789abcdef".toCharArray();

        static String md5Hex(byte[] data) {
            return digestHex("MD5", data);
        }

        static String sha256Hex(byte[] data) {
            return digestHex("SHA-256", data);
        }

        private static String digestHex(String algorithm, byte[] data) {
            try {
                MessageDigest md = MessageDigest.getInstance(algorithm);
                byte[] out = md.digest(data == null ? new byte[0] : data);
                char[] chars = new char[out.length * 2];
                for (int i = 0; i < out.length; i++) {
                    int v = out[i] & 0xff;
                    chars[i * 2] = HEX[v >>> 4];
                    chars[i * 2 + 1] = HEX[v & 0x0f];
                }
                return new String(chars);
            } catch (Exception err) {
                throw new IllegalStateException("digest_failed", err);
            }
        }

        static byte[] randomBytes(int count) {
            int n = Math.max(0, Math.min(4096, count));
            byte[] out = new byte[n];
            if (n > 0) RNG.nextBytes(out);
            return out;
        }

        static byte[] normalizeAes256Key(byte[] raw) {
            if (raw == null) return null;
            if (raw.length == 32) return raw;
            if (raw.length == 64) {
                String text = new String(raw, StandardCharsets.UTF_8);
                byte[] decoded = new byte[32];
                for (int i = 0; i < 32; i++) {
                    int hi = Character.digit(text.charAt(i * 2), 16);
                    int lo = Character.digit(text.charAt(i * 2 + 1), 16);
                    if (hi < 0 || lo < 0) return null;
                    decoded[i] = (byte) ((hi << 4) | lo);
                }
                return decoded;
            }
            return null;
        }

        static byte[] aes256Ecb(byte[] rawKey, byte[] data, boolean encrypt) {
            byte[] key = normalizeAes256Key(rawKey);
            if (key == null) return null;
            try {
                Cipher cipher = Cipher.getInstance("AES/ECB/PKCS5Padding");
                cipher.init(encrypt ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"));
                return cipher.doFinal(data == null ? new byte[0] : data);
            } catch (Exception ignored) {
                return null;
            }
        }
    }

    /**
     * Persistent isolated headless WebView (V8) runtime for direct ASR plugin drivers.
     * Network loads inside the WebView are completely blocked; all sockets go through
     * {@link #validateWssUrl} and {@link RuntimeBridgeWebSocket}.
     */
    private final class DriverRuntime {
        private final Object initLock = new Object();
        private final AtomicInteger reqSeq = new AtomicInteger(0);
        private final Map<Integer, CompletableFuture<Boolean>> pendingLoad = new ConcurrentHashMap<>();
        private final Map<Integer, CompletableFuture<Void>> pendingStart = new ConcurrentHashMap<>();
        private final Map<Integer, CompletableFuture<String>> pendingFinish = new ConcurrentHashMap<>();
        private final Map<String, List<String>> allowedOriginsBySession = new ConcurrentHashMap<>();
        private final Map<String, ManagedSocket> socketsById = new ConcurrentHashMap<>();

        private CompletableFuture<Void> readyFuture;
        private WebView webView;
        private volatile boolean runtimeDestroyed = false;

        private final class ManagedSocket {
            final String sessionId;
            final RuntimeBridgeWebSocket socket;

            ManagedSocket(String sessionId, RuntimeBridgeWebSocket socket) {
                this.sessionId = sessionId;
                this.socket = socket;
            }
        }

        boolean loadDriver(String hash, String code) throws Exception {
            ensureReady();
            int reqId = reqSeq.incrementAndGet();
            CompletableFuture<Boolean> future = new CompletableFuture<>();
            pendingLoad.put(reqId, future);
            evalJs("window.__yuriAsr && window.__yuriAsr.loadDriver(" + reqId + ","
                    + jsLiteral(hash) + "," + jsLiteral(code) + ");");
            try {
                return future.get(15, TimeUnit.SECONDS);
            } finally {
                pendingLoad.remove(reqId);
            }
        }

        void startSession(String sessionId, String hash, String ticketJson,
                          List<String> allowedOrigins, boolean replayAll) throws Exception {
            ensureReady();
            allowedOriginsBySession.put(sessionId, new ArrayList<>(allowedOrigins));
            int reqId = reqSeq.incrementAndGet();
            CompletableFuture<Void> future = new CompletableFuture<>();
            pendingStart.put(reqId, future);
            evalJs("window.__yuriAsr && window.__yuriAsr.startSession(" + reqId + ","
                    + jsLiteral(sessionId) + "," + jsLiteral(hash) + ","
                    + jsLiteral(ticketJson) + "," + (replayAll ? "true" : "false") + ");");
            try {
                future.get(20, TimeUnit.SECONDS);
            } catch (Exception err) {
                if (!replayAll) {
                    closeSocketsForSession(sessionId);
                    allowedOriginsBySession.remove(sessionId);
                }
                throw err;
            } finally {
                pendingStart.remove(reqId);
            }
        }

        void pushAudio(String sessionId, byte[] data) {
            if (runtimeDestroyed || data == null || data.length == 0) return;
            CompletableFuture<Void> ready = readyFuture;
            if (ready == null || !ready.isDone() || ready.isCompletedExceptionally()) return;
            String b64 = Base64.getEncoder().encodeToString(data);
            evalJs("window.__yuriAsr && window.__yuriAsr.pushAudio("
                    + jsLiteral(sessionId) + "," + jsLiteral(b64) + ");");
        }

        String finishSession(String sessionId, String tailBase64) throws Exception {
            ensureReady();
            int reqId = reqSeq.incrementAndGet();
            CompletableFuture<String> future = new CompletableFuture<>();
            pendingFinish.put(reqId, future);
            evalJs("window.__yuriAsr && window.__yuriAsr.finishSession(" + reqId + ","
                    + jsLiteral(sessionId) + "," + jsLiteral(tailBase64) + ");");
            try {
                return future.get(20, TimeUnit.SECONDS);
            } finally {
                pendingFinish.remove(reqId);
            }
        }

        void cancelSession(String sessionId) {
            closeSocketsForSession(sessionId);
            allowedOriginsBySession.remove(sessionId);
            CompletableFuture<Void> ready = readyFuture;
            if (ready != null && ready.isDone() && !ready.isCompletedExceptionally()) {
                evalJs("window.__yuriAsr && window.__yuriAsr.cancelSession(" + jsLiteral(sessionId) + ");");
            }
        }

        void invalidateAll() {
            closeAllSockets();
            allowedOriginsBySession.clear();
            failAllPending(new IllegalStateException("asr_direct_cancelled"));
            CompletableFuture<Void> ready = readyFuture;
            if (ready != null && ready.isDone() && !ready.isCompletedExceptionally()) {
                evalJs("window.__yuriAsr && window.__yuriAsr.cancelAll();");
            }
        }

        void destroy() {
            runtimeDestroyed = true;
            invalidateAll();
            WebView target;
            synchronized (initLock) {
                target = webView;
                webView = null;
                if (readyFuture != null && !readyFuture.isDone()) {
                    readyFuture.completeExceptionally(new IllegalStateException("asr_direct_cancelled"));
                }
            }
            if (target != null) {
                activity.runOnUiThread(() -> {
                    try {
                        target.stopLoading();
                        target.removeJavascriptInterface("__yuriAsrNative");
                        target.destroy();
                    } catch (RuntimeException ignored) {
                        // already destroyed
                    }
                });
            }
        }

        private void failAllPending(Exception err) {
            for (Map.Entry<Integer, CompletableFuture<Boolean>> entry : pendingLoad.entrySet()) {
                if (pendingLoad.remove(entry.getKey(), entry.getValue())) {
                    entry.getValue().completeExceptionally(err);
                }
            }
            for (Map.Entry<Integer, CompletableFuture<Void>> entry : pendingStart.entrySet()) {
                if (pendingStart.remove(entry.getKey(), entry.getValue())) {
                    entry.getValue().completeExceptionally(err);
                }
            }
            for (Map.Entry<Integer, CompletableFuture<String>> entry : pendingFinish.entrySet()) {
                if (pendingFinish.remove(entry.getKey(), entry.getValue())) {
                    entry.getValue().completeExceptionally(err);
                }
            }
        }

        @SuppressLint("SetJavaScriptEnabled")
        private void ensureReady() throws Exception {
            if (runtimeDestroyed || destroyed) throw new IllegalStateException("asr_direct_cancelled");
            CompletableFuture<Void> future;
            boolean needCreate = false;
            synchronized (initLock) {
                if (readyFuture == null || readyFuture.isCompletedExceptionally()) {
                    readyFuture = new CompletableFuture<>();
                    needCreate = true;
                }
                future = readyFuture;
            }
            if (needCreate) {
                activity.runOnUiThread(() -> {
                    try {
                        if (runtimeDestroyed || destroyed) {
                            future.completeExceptionally(new IllegalStateException("asr_direct_cancelled"));
                            return;
                        }
                        WebView wv = new WebView(activity);
                        WebSettings settings = wv.getSettings();
                        settings.setJavaScriptEnabled(true);
                        settings.setAllowFileAccess(false);
                        settings.setAllowContentAccess(false);
                        settings.setBlockNetworkLoads(true);
                        settings.setDomStorageEnabled(false);
                        settings.setDatabaseEnabled(false);
                        settings.setGeolocationEnabled(false);
                        settings.setMediaPlaybackRequiresUserGesture(true);
                        wv.setWebViewClient(new WebViewClient() {
                            @Override
                            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                                return true;
                            }
                        });
                        wv.addJavascriptInterface(new NativeJsBridge(future), "__yuriAsrNative");
                        synchronized (initLock) {
                            webView = wv;
                        }
                        String html = "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><script>\n"
                                + bootstrapScript()
                                + "\n</script></body></html>";
                        wv.loadDataWithBaseURL("https://asr-driver.local/", html, "text/html", "utf-8", null);
                    } catch (Throwable err) {
                        future.completeExceptionally(new IllegalStateException(
                                "asr_direct_webview_init_failed:" + err.getMessage(), err));
                    }
                });
            }
            future.get(10, TimeUnit.SECONDS);
        }

        private void evalJs(String script) {
            if (runtimeDestroyed || destroyed) return;
            activity.runOnUiThread(() -> {
                WebView target;
                synchronized (initLock) {
                    target = webView;
                }
                if (target != null && !runtimeDestroyed && !destroyed) {
                    try {
                        target.evaluateJavascript(script, null);
                    } catch (RuntimeException ignored) {
                        // WebView destroyed concurrently
                    }
                }
            });
        }

        private void closeSocketsForSession(String sessionId) {
            for (Map.Entry<String, ManagedSocket> entry : socketsById.entrySet()) {
                if (sessionId.equals(entry.getValue().sessionId)
                        && socketsById.remove(entry.getKey(), entry.getValue())) {
                    entry.getValue().socket.close();
                }
            }
        }

        private void closeAllSockets() {
            for (Map.Entry<String, ManagedSocket> entry : socketsById.entrySet()) {
                if (socketsById.remove(entry.getKey(), entry.getValue())) {
                    entry.getValue().socket.close();
                }
            }
        }

        private void openSocket(int reqId, String sessionId, String socketId,
                                String url, String headersJson, String protocolsJson) {
            io.execute(() -> {
                try {
                    if (runtimeDestroyed || destroyed) {
                        throw new IllegalStateException("asr_direct_cancelled");
                    }
                    List<String> allowed = allowedOriginsBySession.get(sessionId);
                    if (allowed == null || allowed.isEmpty()) {
                        throw new SecurityException("asr_direct_origin_not_allowed");
                    }
                    if (socketsById.size() >= MAX_SOCKETS) {
                        throw new IllegalStateException("asr_direct_busy");
                    }
                    validateWssUrl(url, allowed);

                    Map<String, String> headers = new LinkedHashMap<>();
                    if (headersJson != null && !headersJson.isEmpty()) {
                        Map<String, Object> parsedHeaders = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(headersJson));
                        if (parsedHeaders != null) {
                            for (Map.Entry<String, Object> entry : parsedHeaders.entrySet()) {
                                String k = entry.getKey();
                                if (!(entry.getValue() instanceof String v)) continue;
                                String lower = k.toLowerCase(Locale.ROOT);
                                if (FORBIDDEN_HEADERS.contains(lower)) continue;
                                if (k.indexOf('\r') >= 0 || k.indexOf('\n') >= 0
                                        || v.indexOf('\r') >= 0 || v.indexOf('\n') >= 0) continue;
                                headers.put(k, v);
                            }
                        }
                    }
                    if (protocolsJson != null && !protocolsJson.isEmpty()) {
                        List<Object> parsedProtos = RuntimeBridgeJson.array(RuntimeBridgeJson.parse(protocolsJson));
                        if (parsedProtos != null && !parsedProtos.isEmpty()) {
                            List<String> clean = new ArrayList<>();
                            for (Object p : parsedProtos) {
                                if (p instanceof String s) {
                                    String trimmed = s.trim();
                                    if (!trimmed.isEmpty() && trimmed.indexOf('\r') < 0 && trimmed.indexOf('\n') < 0) {
                                        clean.add(trimmed);
                                    }
                                }
                            }
                            if (!clean.isEmpty()) {
                                headers.put("Sec-WebSocket-Protocol", String.join(", ", clean));
                            }
                        }
                    }

                    RuntimeBridgeWebSocket ws = RuntimeBridgeWebSocket.connect(
                            url,
                            headers,
                            15_000,
                            1024 * 1024,
                            new RuntimeBridgeWebSocket.Listener() {
                                @Override public void onOpen() {}

                                @Override public void onText(String text) {
                                    evalJs("window.__yuriAsr && window.__yuriAsr.onWsMessage("
                                            + jsLiteral(socketId) + ",\"text\"," + jsLiteral(text) + ");");
                                }

                                @Override public void onBinary(byte[] data) {
                                    String b64 = Base64.getEncoder().encodeToString(data);
                                    evalJs("window.__yuriAsr && window.__yuriAsr.onWsMessage("
                                            + jsLiteral(socketId) + ",\"binary\"," + jsLiteral(b64) + ");");
                                }

                                @Override public void onClosed(int code, String reason, Throwable failure) {
                                    socketsById.remove(socketId);
                                    if (failure != null) {
                                        String msg = failure.getMessage() != null
                                                ? failure.getMessage() : "asr_direct_ws_error";
                                        evalJs("window.__yuriAsr && window.__yuriAsr.onWsError("
                                                + jsLiteral(socketId) + "," + jsLiteral(msg) + ");");
                                    } else {
                                        evalJs("window.__yuriAsr && window.__yuriAsr.onWsClose("
                                                + jsLiteral(socketId) + "," + code + ","
                                                + jsLiteral(reason == null ? "" : reason) + ");");
                                    }
                                }
                            },
                            true);

                    if (runtimeDestroyed || destroyed || !allowedOriginsBySession.containsKey(sessionId)) {
                        ws.close();
                        throw new IllegalStateException("asr_direct_cancelled");
                    }
                    socketsById.put(socketId, new ManagedSocket(sessionId, ws));
                    evalJs("window.__yuriAsr && window.__yuriAsr.onWsOpen(" + reqId + ",true,\"\");");
                } catch (Exception err) {
                    String msg = err.getMessage() != null ? err.getMessage() : "asr_direct_ws_open_failed";
                    evalJs("window.__yuriAsr && window.__yuriAsr.onWsOpen("
                            + reqId + ",false," + jsLiteral(msg) + ");");
                }
            });
        }

        private final class NativeJsBridge {
            private final CompletableFuture<Void> bootFuture;

            NativeJsBridge(CompletableFuture<Void> bootFuture) {
                this.bootFuture = bootFuture;
            }

            @JavascriptInterface
            public void onBootstrapReady() {
                bootFuture.complete(null);
            }

            @JavascriptInterface
            public void onBootstrapError(String message) {
                bootFuture.completeExceptionally(new IllegalStateException(
                        message == null || message.isEmpty() ? "asr_direct_bootstrap_failed" : message));
            }

            @JavascriptInterface
            public String md5Hex(String dataB64) {
                byte[] bytes = dataB64 == null || dataB64.isEmpty()
                        ? new byte[0] : Base64.getDecoder().decode(dataB64);
                return Crypto.md5Hex(bytes);
            }

            @JavascriptInterface
            public String sha256Hex(String dataB64) {
                byte[] bytes = dataB64 == null || dataB64.isEmpty()
                        ? new byte[0] : Base64.getDecoder().decode(dataB64);
                return Crypto.sha256Hex(bytes);
            }

            @JavascriptInterface
            public String randomBytes(int count) {
                return Base64.getEncoder().encodeToString(Crypto.randomBytes(count));
            }

            @JavascriptInterface
            public String randomUUID() {
                return UUID.randomUUID().toString().toLowerCase(Locale.ROOT);
            }

            @JavascriptInterface
            public String aes256EcbEncrypt(String keyB64, String dataB64) {
                try {
                    byte[] key = Base64.getDecoder().decode(keyB64 == null ? "" : keyB64);
                    byte[] data = dataB64 == null || dataB64.isEmpty()
                            ? new byte[0] : Base64.getDecoder().decode(dataB64);
                    byte[] out = Crypto.aes256Ecb(key, data, true);
                    return out == null ? "" : Base64.getEncoder().encodeToString(out);
                } catch (IllegalArgumentException ignored) {
                    return "";
                }
            }

            @JavascriptInterface
            public String aes256EcbDecrypt(String keyB64, String dataB64) {
                try {
                    byte[] key = Base64.getDecoder().decode(keyB64 == null ? "" : keyB64);
                    byte[] data = dataB64 == null || dataB64.isEmpty()
                            ? new byte[0] : Base64.getDecoder().decode(dataB64);
                    byte[] out = Crypto.aes256Ecb(key, data, false);
                    return out == null ? "" : Base64.getEncoder().encodeToString(out);
                } catch (IllegalArgumentException ignored) {
                    return "";
                }
            }

            @JavascriptInterface
            public void wsOpen(int reqId, String sessionId, String socketId,
                               String url, String headersJson, String protocolsJson) {
                openSocket(reqId, sessionId, socketId, url, headersJson, protocolsJson);
            }

            @JavascriptInterface
            public void wsSend(String socketId, String kind, String data) {
                if (runtimeDestroyed || destroyed) return;
                wsWrite.execute(() -> {
                    ManagedSocket entry = socketsById.get(socketId);
                    if (entry == null || !entry.socket.isOpen()) return;
                    try {
                        if ("binary".equals(kind)) {
                            entry.socket.sendBinary(Base64.getDecoder().decode(data));
                        } else {
                            entry.socket.sendText(data);
                        }
                    } catch (Exception err) {
                        socketsById.remove(socketId, entry);
                        entry.socket.close();
                        String msg = err.getMessage() != null ? err.getMessage() : "asr_direct_ws_send_failed";
                        evalJs("window.__yuriAsr && window.__yuriAsr.onWsError("
                                + jsLiteral(socketId) + "," + jsLiteral(msg) + ");");
                    }
                });
            }

            @JavascriptInterface
            public void wsClose(String socketId, int code, String reason) {
                wsWrite.execute(() -> {
                    ManagedSocket entry = socketsById.remove(socketId);
                    if (entry != null) entry.socket.close();
                });
            }

            @JavascriptInterface
            public void onLoadResult(int reqId, boolean ok, boolean compiled, String errMsg) {
                CompletableFuture<Boolean> future = pendingLoad.remove(reqId);
                if (future == null) return;
                if (ok) future.complete(compiled);
                else future.completeExceptionally(new IllegalStateException(
                        errMsg == null || errMsg.isEmpty() ? "asr_direct_driver_compile_failed" : errMsg));
            }

            @JavascriptInterface
            public void onStartResult(int reqId, boolean ok, String errMsg) {
                CompletableFuture<Void> future = pendingStart.remove(reqId);
                if (future == null) return;
                if (ok) future.complete(null);
                else future.completeExceptionally(new IllegalStateException(
                        errMsg == null || errMsg.isEmpty() ? "asr_direct_start_failed" : errMsg));
            }

            @JavascriptInterface
            public void onFinishResult(int reqId, boolean ok, String textOrErr) {
                CompletableFuture<String> future = pendingFinish.remove(reqId);
                if (future == null) return;
                if (ok) future.complete(textOrErr == null ? "" : textOrErr);
                else future.completeExceptionally(new IllegalStateException(
                        textOrErr == null || textOrErr.isEmpty() ? "asr_direct_finish_failed" : textOrErr));
            }

            @JavascriptInterface
            public void onPartial(String sessionId, String text) {
                if (!isSessionActive(sessionId)) return;
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("sessionId", sessionId);
                payload.put("text", text == null ? "" : text);
                view.send("asrDirect.partial", payload);
            }

            @JavascriptInterface
            public void onError(String sessionId, String message, boolean ticketExpired) {
                if (!isSessionActive(sessionId)) return;
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("sessionId", sessionId);
                payload.put("message", message == null || message.isEmpty() ? "asr_direct_error" : message);
                payload.put("ticketExpired", ticketExpired);
                view.send("asrDirect.error", payload);
            }
        }
    }

    static String bootstrapScript() {
        return """
                (function() {
                  const N = window.__yuriAsrNative;
                  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
                  const B64_INV = new Int16Array(128);
                  B64_INV.fill(-1);
                  for (let i = 0; i < B64.length; i++) B64_INV[B64.charCodeAt(i)] = i;

                  function bytesToBase64(bytes) {
                    let out = '';
                    const len = bytes.length;
                    for (let i = 0; i < len; i += 3) {
                      const b0 = bytes[i];
                      const b1 = i + 1 < len ? bytes[i + 1] : 0;
                      const b2 = i + 2 < len ? bytes[i + 2] : 0;
                      const n = (b0 << 16) | (b1 << 8) | b2;
                      out += B64[(n >> 18) & 63];
                      out += B64[(n >> 12) & 63];
                      out += i + 1 < len ? B64[(n >> 6) & 63] : '=';
                      out += i + 2 < len ? B64[n & 63] : '=';
                    }
                    return out;
                  }

                  function base64ToBytes(str) {
                    if (!str) return new Uint8Array(0);
                    const out = [];
                    let buf = 0;
                    let bits = 0;
                    for (let i = 0; i < str.length; i++) {
                      const c = str.charCodeAt(i);
                      if (c === 61) break;
                      if (c >= 128) continue;
                      const v = B64_INV[c];
                      if (v < 0) continue;
                      buf = (buf << 6) | v;
                      bits += 6;
                      if (bits >= 8) {
                        bits -= 8;
                        out.push((buf >> bits) & 0xff);
                      }
                    }
                    return new Uint8Array(out);
                  }

                  function utf8Encode(text) {
                    const str = String(text);
                    const out = [];
                    for (let i = 0; i < str.length; i++) {
                      let code = str.charCodeAt(i);
                      if (code < 0x80) out.push(code);
                      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
                      else if ((code & 0xfc00) === 0xd800 && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
                        code = 0x10000 + (((code & 0x3ff) << 10) | (str.charCodeAt(++i) & 0x3ff));
                        out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
                      } else {
                        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
                      }
                    }
                    return new Uint8Array(out);
                  }

                  function utf8Decode(bytes) {
                    let out = '';
                    for (let i = 0; i < bytes.length;) {
                      const b0 = bytes[i++];
                      if (b0 < 0x80) out += String.fromCharCode(b0);
                      else if ((b0 & 0xe0) === 0xc0) out += String.fromCharCode(((b0 & 0x1f) << 6) | ((bytes[i++] || 0) & 0x3f));
                      else if ((b0 & 0xf0) === 0xe0) out += String.fromCharCode(((b0 & 0x0f) << 12) | (((bytes[i++] || 0) & 0x3f) << 6) | ((bytes[i++] || 0) & 0x3f));
                      else {
                        const cp = (((b0 & 0x07) << 18) | (((bytes[i++] || 0) & 0x3f) << 12) | (((bytes[i++] || 0) & 0x3f) << 6) | ((bytes[i++] || 0) & 0x3f)) - 0x10000;
                        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
                      }
                    }
                    return out;
                  }

                  function toBytes(v) {
                    return typeof v === 'string' ? utf8Encode(v) : (v instanceof Uint8Array ? v : new Uint8Array(v));
                  }

                  const drivers = new Map();
                  const sessions = new Map();
                  const earlyChunks = new Map();
                  const sockets = new Map();
                  const pendingWsOpen = new Map();
                  let wsSeq = 0;
                  let wsReqSeq = 0;
                  const MAX_DRIVERS = 16;
                  const MAX_BUFFERED_BYTES = 1920000;
                  const FINAL_TIMEOUT_MS = 15000;

                  function makeRuntime(getSessionId) {
                    return {
                      wsConnect(url, options, events) {
                        const sessionId = getSessionId();
                        if (!sessionId) return Promise.reject(new Error('asr_direct_no_active_session'));
                        const socketId = 'wv-ws-' + (++wsSeq);
                        const reqId = ++wsReqSeq;
                        const state = { open: false, sessionId, events: events || {} };
                        sockets.set(socketId, state);
                        const sess = sessions.get(sessionId);
                        if (sess) sess.socketIds.add(socketId);
                        return new Promise((resolve, reject) => {
                          pendingWsOpen.set(reqId, {
                            resolve: () => {
                              state.open = true;
                              resolve({
                                send(data) {
                                  if (!state.open) return;
                                  if (typeof data === 'string') N.wsSend(socketId, 'text', data);
                                  else N.wsSend(socketId, 'binary', bytesToBase64(toBytes(data)));
                                },
                                close(code, reason) {
                                  if (!state.open) return;
                                  state.open = false;
                                  sockets.delete(socketId);
                                  N.wsClose(socketId, typeof code === 'number' ? code : 1000, typeof reason === 'string' ? reason : '');
                                },
                                isOpen: () => state.open,
                              });
                            },
                            reject: (msg) => {
                              sockets.delete(socketId);
                              reject(new Error(msg || 'asr_direct_ws_open_failed'));
                            },
                          });
                          N.wsOpen(
                            reqId,
                            sessionId,
                            socketId,
                            String(url || ''),
                            JSON.stringify((options && options.headers) || {}),
                            JSON.stringify((options && options.protocols) || [])
                          );
                        });
                      },
                      crypto: {
                        md5Hex: (d) => String(N.md5Hex(bytesToBase64(toBytes(d)))),
                        sha256Hex: (d) => String(N.sha256Hex(bytesToBase64(toBytes(d)))),
                        randomBytes: (n) => base64ToBytes(String(N.randomBytes(n | 0))),
                        randomUUID: () => String(N.randomUUID()),
                        aes256EcbEncrypt: (key, data) => {
                          const res = String(N.aes256EcbEncrypt(bytesToBase64(toBytes(key)), bytesToBase64(toBytes(data))));
                          if (!res) throw new Error('aes256_ecb_encrypt_failed');
                          return base64ToBytes(res);
                        },
                        aes256EcbDecrypt: (key, data) => {
                          const res = String(N.aes256EcbDecrypt(bytesToBase64(toBytes(key)), bytesToBase64(toBytes(data))));
                          if (!res) throw new Error('aes256_ecb_decrypt_failed');
                          return base64ToBytes(res);
                        },
                      },
                      utf8Encode,
                      utf8Decode,
                      now: () => Date.now(),
                    };
                  }

                  function closeSessionSockets(sess) {
                    if (!sess) return;
                    for (const sid of sess.socketIds) {
                      const st = sockets.get(sid);
                      if (st) st.open = false;
                      sockets.delete(sid);
                      N.wsClose(sid, 1000, '');
                    }
                    sess.socketIds.clear();
                  }

                  const api = {
                    loadDriver(reqId, hash, code) {
                      try {
                        if (drivers.has(hash)) {
                          N.onLoadResult(reqId, true, false, '');
                          return;
                        }
                        let boundSessionId = null;
                        const rt = makeRuntime(() => boundSessionId);
                        const factory = new Function('runtime', code);
                        const inst = factory(rt);
                        if (!inst || typeof inst.createSession !== 'function') {
                          throw new Error('asr_direct_invalid_driver_export');
                        }
                        drivers.set(hash, {
                          driver: inst,
                          setSessionId(id) { boundSessionId = id; },
                        });
                        while (drivers.size > MAX_DRIVERS) {
                          const oldest = drivers.keys().next().value;
                          if (oldest === undefined) break;
                          drivers.delete(oldest);
                        }
                        N.onLoadResult(reqId, true, true, '');
                      } catch (err) {
                        const msg = err && err.message ? String(err.message) : String(err || 'asr_direct_driver_compile_failed');
                        N.onLoadResult(reqId, false, false, msg);
                      }
                    },

                    startSession(reqId, sessionId, hash, ticketJson, replayAll) {
                      const entry = drivers.get(hash);
                      if (!entry) {
                        N.onStartResult(reqId, false, 'asr_direct_driver_not_loaded');
                        return;
                      }
                      let sess = sessions.get(sessionId);
                      if (replayAll && sess) {
                        try { sess.driverSession && sess.driverSession.close(); } catch (_) {}
                        closeSessionSockets(sess);
                        sess.connected = false;
                        sess.finalText = null;
                        sess.terminalError = null;
                        sess.ticketExpired = false;
                        sess.driverEntry = entry;
                      } else {
                        if (sess) {
                          api.cancelSession(sessionId);
                        }
                        const early = earlyChunks.get(sessionId) || [];
                        earlyChunks.delete(sessionId);
                        let earlyBytes = 0;
                        for (let i = 0; i < early.length; i++) earlyBytes += early[i].length;
                        sess = {
                          sessionId,
                          driverEntry: entry,
                          driverSession: null,
                          socketIds: new Set(),
                          recordedChunks: early.slice(),
                          recordedBytes: earlyBytes,
                          pendingChunks: early.slice(),
                          connected: false,
                          cancelled: false,
                          lastPartial: '',
                          finalText: null,
                          terminalError: null,
                          ticketExpired: false,
                          finishReqId: null,
                          finishTimer: null,
                        };
                        sessions.set(sessionId, sess);
                      }

                      try {
                        const ticket = JSON.parse(ticketJson);
                        entry.setSessionId(sessionId);
                        const ds = entry.driver.createSession(ticket);
                        sess.driverSession = ds;

                        ds.onPartial((text) => {
                          if (sess.cancelled || sess.driverSession !== ds) return;
                          if (typeof text === 'string') {
                            sess.lastPartial = text;
                            N.onPartial(sessionId, text);
                          }
                        });
                        ds.onFinal((text) => {
                          if (sess.cancelled || sess.driverSession !== ds) return;
                          const resolved = typeof text === 'string' ? text : '';
                          sess.finalText = resolved;
                          if (sess.finishReqId !== null) {
                            const rid = sess.finishReqId;
                            sess.finishReqId = null;
                            if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
                            N.onFinishResult(rid, true, resolved || sess.lastPartial);
                            api.cancelSession(sessionId);
                          }
                        });
                        ds.onError((err, meta) => {
                          if (sess.cancelled || sess.driverSession !== ds) return;
                          const msg = err && err.message ? String(err.message) : String(err || 'asr_direct_error');
                          const expired = Boolean(meta && meta.ticketExpired);
                          sess.terminalError = msg;
                          sess.ticketExpired = expired;
                          if (sess.finishReqId !== null) {
                            const rid = sess.finishReqId;
                            sess.finishReqId = null;
                            if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
                            N.onFinishResult(rid, false, expired ? 'asr_direct_ticket_expired' : msg);
                            if (!expired) api.cancelSession(sessionId);
                            return;
                          }
                          N.onError(sessionId, msg, expired);
                        });

                        Promise.resolve(ds.connect()).then(() => {
                          if (sess.cancelled || sess.driverSession !== ds) {
                            N.onStartResult(reqId, false, 'asr_direct_cancelled');
                            return;
                          }
                          sess.connected = true;
                          const flush = replayAll ? sess.recordedChunks.slice() : sess.pendingChunks.splice(0, sess.pendingChunks.length);
                          sess.pendingChunks = [];
                          for (let i = 0; i < flush.length; i++) {
                            if (sess.cancelled || sess.driverSession !== ds) break;
                            ds.pushAudio(flush[i]);
                          }
                          N.onStartResult(reqId, true, '');
                        }, (err) => {
                          const msg = err && err.message ? String(err.message) : String(err || 'asr_direct_connect_failed');
                          N.onStartResult(reqId, false, msg);
                        });
                      } catch (err) {
                        const msg = err && err.message ? String(err.message) : String(err || 'asr_direct_start_failed');
                        N.onStartResult(reqId, false, msg);
                      }
                    },

                    pushAudio(sessionId, base64Chunk) {
                      if (!base64Chunk) return;
                      const bytes = base64ToBytes(base64Chunk);
                      if (bytes.length === 0) return;
                      const sess = sessions.get(sessionId);
                      if (!sess) {
                        let list = earlyChunks.get(sessionId);
                        if (!list) {
                          list = [];
                          earlyChunks.set(sessionId, list);
                        }
                        if (list.length < 32) list.push(bytes);
                        return;
                      }
                      if (sess.cancelled) return;
                      if (sess.recordedBytes + bytes.length <= MAX_BUFFERED_BYTES) {
                        sess.recordedChunks.push(bytes);
                        sess.recordedBytes += bytes.length;
                      }
                      if (sess.connected && sess.driverSession) {
                        try { sess.driverSession.pushAudio(bytes); } catch (_) {}
                      } else {
                        sess.pendingChunks.push(bytes);
                      }
                    },

                    finishSession(reqId, sessionId, tailBase64) {
                      const sess = sessions.get(sessionId);
                      if (!sess || sess.cancelled) {
                        N.onFinishResult(reqId, false, 'asr_direct_session_missing');
                        return;
                      }
                      if (tailBase64) {
                        api.pushAudio(sessionId, tailBase64);
                      }
                      if (sess.finalText !== null) {
                        const text = sess.finalText || sess.lastPartial;
                        N.onFinishResult(reqId, true, text);
                        api.cancelSession(sessionId);
                        return;
                      }
                      if (sess.terminalError !== null) {
                        const errCode = sess.ticketExpired ? 'asr_direct_ticket_expired' : sess.terminalError;
                        N.onFinishResult(reqId, false, errCode);
                        if (!sess.ticketExpired) api.cancelSession(sessionId);
                        return;
                      }
                      sess.finishReqId = reqId;
                      sess.finishTimer = setTimeout(() => {
                        if (sess.finishReqId !== reqId) return;
                        sess.finishReqId = null;
                        sess.finishTimer = null;
                        if (sess.lastPartial && sess.lastPartial.trim()) {
                          N.onFinishResult(reqId, true, sess.lastPartial);
                        } else {
                          N.onFinishResult(reqId, false, 'asr_direct_final_timeout');
                        }
                        api.cancelSession(sessionId);
                      }, FINAL_TIMEOUT_MS);
                      try {
                        sess.driverSession && sess.driverSession.commit();
                      } catch (err) {
                        if (sess.finishReqId === reqId) {
                          sess.finishReqId = null;
                          if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
                          N.onFinishResult(reqId, false, err && err.message ? String(err.message) : 'asr_direct_commit_failed');
                          api.cancelSession(sessionId);
                        }
                      }
                    },

                    cancelSession(sessionId) {
                      earlyChunks.delete(sessionId);
                      const sess = sessions.get(sessionId);
                      if (!sess) return;
                      sess.cancelled = true;
                      if (sess.finishTimer !== null) { clearTimeout(sess.finishTimer); sess.finishTimer = null; }
                      if (sess.finishReqId !== null) {
                        const rid = sess.finishReqId;
                        sess.finishReqId = null;
                        N.onFinishResult(rid, false, 'asr_direct_cancelled');
                      }
                      try { sess.driverSession && sess.driverSession.close(); } catch (_) {}
                      sess.driverSession = null;
                      closeSessionSockets(sess);
                      sessions.delete(sessionId);
                    },

                    cancelAll() {
                      earlyChunks.clear();
                      for (const sid of Array.from(sessions.keys())) {
                        api.cancelSession(sid);
                      }
                    },

                    onWsOpen(reqId, ok, errMsg) {
                      const p = pendingWsOpen.get(reqId);
                      if (!p) return;
                      pendingWsOpen.delete(reqId);
                      if (ok) p.resolve();
                      else p.reject(errMsg);
                    },

                    onWsMessage(socketId, kind, data) {
                      const st = sockets.get(socketId);
                      if (!st || !st.open) return;
                      if (kind === 'binary') st.events.onMessage && st.events.onMessage(base64ToBytes(data));
                      else st.events.onMessage && st.events.onMessage(data);
                    },

                    onWsClose(socketId, code, reason) {
                      const st = sockets.get(socketId);
                      if (!st) return;
                      st.open = false;
                      sockets.delete(socketId);
                      st.events.onClose && st.events.onClose(code, reason);
                    },

                    onWsError(socketId, message) {
                      const st = sockets.get(socketId);
                      if (!st) return;
                      st.open = false;
                      sockets.delete(socketId);
                      st.events.onError && st.events.onError(new Error(message || 'asr_direct_ws_error'));
                    },
                  };

                  window.__yuriAsr = api;
                  try {
                    N.onBootstrapReady();
                  } catch (err) {
                    N.onBootstrapError(String(err && err.message || err));
                  }
                })();
                """;
    }

    private final class DirectCapture {
        private final String sessionId;
        private final boolean opus;
        private final int maxPcmBytes;
        private final ByteArrayOutputStream pcmCarry = new ByteArrayOutputStream();
        private final ByteArrayOutputStream opusBatch = new ByteArrayOutputStream();
        private AudioRecord record;
        private MediaCodec codec;
        private Thread thread;
        private volatile boolean stopRequested;
        private volatile boolean cancelled;
        private int totalPcmBytes;
        private int opusFramesInBatch;
        private long frameIndex;

        DirectCapture(String sessionId, boolean opus, int maxSeconds) {
            this.sessionId = sessionId;
            this.opus = opus;
            this.maxPcmBytes = maxSeconds * 32_000;
        }

        void start() throws Exception {
            int minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minBuf <= 0) throw new IllegalStateException("asr_direct_audio");
            int bufSize = Math.max(minBuf, 6_400);
            AudioRecord created = new AudioRecord(
                    MediaRecorder.AudioSource.MIC,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize * 2);
            if (created.getState() != AudioRecord.STATE_INITIALIZED) {
                created.release();
                throw new IllegalStateException("asr_direct_audio");
            }
            MediaCodec createdCodec = null;
            if (opus) {
                try {
                    createdCodec = createOpusCodec();
                    createdCodec.start();
                } catch (Exception err) {
                    created.release();
                    if (createdCodec != null) {
                        try { createdCodec.release(); } catch (RuntimeException ignored) { /* released */ }
                    }
                    throw err;
                }
            }
            try {
                created.startRecording();
            } catch (RuntimeException err) {
                created.release();
                if (createdCodec != null) {
                    try { createdCodec.stop(); } catch (RuntimeException ignored) { /* stopped */ }
                    try { createdCodec.release(); } catch (RuntimeException ignored) { /* released */ }
                }
                throw new IllegalStateException("asr_direct_audio");
            }
            if (created.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                created.release();
                if (createdCodec != null) {
                    try { createdCodec.stop(); } catch (RuntimeException ignored) { /* stopped */ }
                    try { createdCodec.release(); } catch (RuntimeException ignored) { /* released */ }
                }
                throw new IllegalStateException("asr_direct_audio");
            }
            this.record = created;
            this.codec = createdCodec;
            Thread t = new Thread(this::loop, "yuri-asr-direct-capture");
            t.setDaemon(true);
            this.thread = t;
            t.start();
        }

        private void loop() {
            byte[] buf = new byte[1920]; // 60ms at 16kHz mono PCM16LE
            while (!stopRequested && !cancelled) {
                AudioRecord rec = record;
                if (rec == null) break;
                int read;
                try {
                    read = rec.read(buf, 0, buf.length);
                } catch (RuntimeException err) {
                    break;
                }
                if (read <= 0) {
                    if (read == AudioRecord.ERROR_INVALID_OPERATION || read == AudioRecord.ERROR_BAD_VALUE) break;
                    continue;
                }
                if (totalPcmBytes + read > maxPcmBytes) {
                    stopRequested = true;
                    invalidate();
                    break;
                }
                totalPcmBytes += read;
                byte[] slice = new byte[read];
                System.arraycopy(buf, 0, slice, 0, read);
                double level = VoiceRecognitionCore.Pcm.level(slice);
                if (!opus) {
                    emitChunk(slice, level);
                } else {
                    pcmCarry.write(slice, 0, slice.length);
                    processOpusCarry(false, level);
                }
            }
        }

        private void processOpusCarry(boolean flushTail, double level) {
            MediaCodec enc = codec;
            if (enc == null) return;
            byte[] raw = pcmCarry.toByteArray();
            pcmCarry.reset();
            int offset = 0;
            while (offset + FRAME_BYTES_20MS <= raw.length) {
                encodeOpusFrame(enc, raw, offset, FRAME_BYTES_20MS);
                offset += FRAME_BYTES_20MS;
            }
            int rem = raw.length - offset;
            if (rem > 0) {
                if (flushTail) {
                    byte[] padded = new byte[FRAME_BYTES_20MS];
                    System.arraycopy(raw, offset, padded, 0, rem);
                    encodeOpusFrame(enc, padded, 0, FRAME_BYTES_20MS);
                } else {
                    pcmCarry.write(raw, offset, rem);
                }
            }
            if (flushTail) {
                drainOpusEndOfStream(enc);
            } else if (opusFramesInBatch >= 3 && opusBatch.size() > 0) {
                byte[] out = opusBatch.toByteArray();
                opusBatch.reset();
                opusFramesInBatch = 0;
                emitChunk(out, level);
            }
        }

        private void encodeOpusFrame(MediaCodec enc, byte[] src, int off, int len) {
            try {
                int inIdx = enc.dequeueInputBuffer(5_000);
                if (inIdx >= 0) {
                    ByteBuffer inBuf = enc.getInputBuffer(inIdx);
                    if (inBuf != null) {
                        inBuf.clear();
                        inBuf.put(src, off, len);
                        enc.queueInputBuffer(inIdx, 0, len, frameIndex * 20_000L, 0);
                        frameIndex += 1;
                    }
                }
                drainOpusOutput(enc, 2_000, false);
            } catch (RuntimeException ignored) {
                // Codec stopped/released during cancellation
            }
        }

        private void drainOpusEndOfStream(MediaCodec enc) {
            try {
                int inIdx = enc.dequeueInputBuffer(5_000);
                if (inIdx >= 0) {
                    enc.queueInputBuffer(inIdx, 0, 0, frameIndex * 20_000L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                }
                drainOpusOutput(enc, 10_000, true);
            } catch (RuntimeException ignored) {
                // Codec stopped/released during cancellation
            }
        }

        private void drainOpusOutput(MediaCodec enc, long timeoutUs, boolean waitForEos) {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            int guard = 0;
            while (guard++ < 32) {
                int outIdx = enc.dequeueOutputBuffer(info, timeoutUs);
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    continue;
                }
                if (outIdx < 0) break;
                ByteBuffer outBuf = enc.getOutputBuffer(outIdx);
                boolean isConfig = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                if (!isConfig && outBuf != null && info.size > 0 && info.size <= 0xffff) {
                    outBuf.position(info.offset);
                    outBuf.limit(info.offset + info.size);
                    byte[] pkt = new byte[info.size];
                    outBuf.get(pkt);
                    opusBatch.write(pkt.length & 0xff);
                    opusBatch.write((pkt.length >> 8) & 0xff);
                    opusBatch.write(pkt, 0, pkt.length);
                    opusFramesInBatch += 1;
                }
                boolean eos = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                enc.releaseOutputBuffer(outIdx, false);
                if (waitForEos && eos) break;
            }
        }

        private void emitChunk(byte[] chunk, double level) {
            if (cancelled || chunk.length == 0) return;
            driverRuntime.pushAudio(sessionId, chunk);
            if (!isSessionActive(sessionId)) return;
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("sessionId", sessionId);
            payload.put("level", level);
            view.send("asrDirect.level", payload);
        }

        byte[] stopAndFlushTail() {
            stopRequested = true;
            stopAudioRecord();
            joinThread();
            byte[] tail;
            if (opus) {
                processOpusCarry(true, 0.0);
                tail = opusBatch.toByteArray();
                opusBatch.reset();
            } else {
                tail = pcmCarry.toByteArray();
                pcmCarry.reset();
            }
            releaseResources();
            return tail;
        }

        void cancel() {
            cancelled = true;
            stopRequested = true;
            stopAudioRecord();
            joinThread();
            releaseResources();
        }

        private void stopAudioRecord() {
            AudioRecord rec = record;
            if (rec != null) {
                try { rec.stop(); } catch (RuntimeException ignored) { /* already stopped */ }
            }
        }

        private void joinThread() {
            Thread t = thread;
            thread = null;
            if (t != null && t != Thread.currentThread()) {
                try { t.join(1_500); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
            }
        }

        private void releaseResources() {
            AudioRecord rec = record;
            record = null;
            if (rec != null) {
                try { rec.release(); } catch (RuntimeException ignored) { /* released */ }
            }
            MediaCodec enc = codec;
            codec = null;
            if (enc != null) {
                try { enc.stop(); } catch (RuntimeException ignored) { /* stopped */ }
                try { enc.release(); } catch (RuntimeException ignored) { /* released */ }
            }
        }
    }
}
