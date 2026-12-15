package com.yee94.yuri.nsh;

import android.Manifest;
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

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Generic direct-ASR native bridge for Android: in-memory low-latency microphone capture
 * (16kHz PCM16LE + MediaCodec 20ms Opus on API 29+) and allowlisted direct wss:// WebSocket
 * with custom headers and subprotocols. Contains zero third-party ASR protocol knowledge.
 */
public final class AsrDirectBridge {
    private static final int SAMPLE_RATE = 16_000;
    private static final int FRAME_BYTES_20MS = 640;
    private static final int MAX_SOCKETS = 8;
    private static final Set<String> FORBIDDEN_HEADERS = Set.of(
            "host", "upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "content-length");

    private final Activity activity;
    private final NshView view;
    private final ExecutorService io;
    private final Object captureLock = new Object();
    private final Map<String, RuntimeBridgeWebSocket> sockets = new ConcurrentHashMap<>();

    private Runnable beforeCapture = () -> {};
    private BroadcastReceiver noisy;
    private volatile boolean foreground = true;
    private volatile boolean destroyed = false;
    private volatile Boolean opusSupportedCache;

    private String activeCaptureId;
    private DirectCapture activeCapture;

    public AsrDirectBridge(Activity activity, NshView view) {
        this.activity = activity;
        this.view = view;
        this.io = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "yuri-asr-direct");
            t.setDaemon(true);
            return t;
        });
    }

    public void setBeforeCapture(Runnable hook) {
        this.beforeCapture = hook == null ? () -> {} : hook;
    }

    public void install() {
        view.handle("asrDirect.capabilities", (data, reply) -> {
            List<String> formats = new ArrayList<>();
            if (isOpusEncoderAvailable()) formats.add("opus-20ms");
            formats.add("pcm16-16k");
            Map<String, Object> caps = new LinkedHashMap<>();
            caps.put("audioFormats", formats);
            caps.put("websocket", true);
            caps.put("maximumSeconds", 60L);
            reply.resolve(caps);
        });

        view.handle("asrDirect.captureStart", (data, reply) -> dispatch(() -> captureStart(data), reply));
        view.handle("asrDirect.captureStop", (data, reply) -> dispatch(() -> captureStop(data), reply));
        view.handle("asrDirect.captureCancel", (data, reply) -> dispatch(() -> {
            captureCancel(data);
            return null;
        }, reply));

        view.handle("asrDirect.wsOpen", (data, reply) -> dispatch(() -> wsOpen(data), reply));
        view.handle("asrDirect.wsSend", (data, reply) -> dispatch(() -> {
            wsSend(data);
            return null;
        }, reply));
        view.handle("asrDirect.wsClose", (data, reply) -> dispatch(() -> {
            wsClose(data);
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
        String captureId;
        DirectCapture capture;
        synchronized (captureLock) {
            captureId = activeCaptureId;
            capture = activeCapture;
            activeCaptureId = null;
            activeCapture = null;
        }
        if (capture != null) capture.cancel();
        for (Map.Entry<String, RuntimeBridgeWebSocket> entry : sockets.entrySet()) {
            if (sockets.remove(entry.getKey(), entry.getValue())) {
                entry.getValue().close();
            }
        }
        if (captureId != null) {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("captureId", captureId);
            view.send("asrDirect.invalidated", payload);
        }
    }

    public void shutdown() {
        destroyed = true;
        unregisterRouteLoss();
        invalidate();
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
                String msg = error.getMessage();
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

    private Map<String, Object> captureStart(Object raw) throws Exception {
        if (!(raw instanceof Map<?, ?> map)) throw new IllegalArgumentException("asr_direct_invalid");
        String captureId = asNonEmptyString(map.get("captureId"));
        String format = asNonEmptyString(map.get("format"));
        if (captureId == null || captureId.length() > 128 || format == null) {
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

        synchronized (captureLock) {
            if (activeCapture != null) throw new IllegalStateException("asr_direct_busy");
            DirectCapture capture = new DirectCapture(captureId, opus, maxSeconds);
            capture.start();
            activeCaptureId = captureId;
            activeCapture = capture;
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("captureId", captureId);
        return result;
    }

    private Map<String, Object> captureStop(Object raw) {
        if (!(raw instanceof Map<?, ?> map)) throw new IllegalArgumentException("asr_direct_invalid");
        String captureId = asNonEmptyString(map.get("captureId"));
        if (captureId == null) throw new IllegalArgumentException("asr_direct_invalid");

        DirectCapture capture;
        synchronized (captureLock) {
            if (!captureId.equals(activeCaptureId) || activeCapture == null) {
                Map<String, Object> empty = new LinkedHashMap<>();
                empty.put("tail", "");
                return empty;
            }
            capture = activeCapture;
            activeCaptureId = null;
            activeCapture = null;
        }
        byte[] tail = capture.stopAndFlushTail();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("tail", tail.length == 0 ? "" : Base64.getEncoder().encodeToString(tail));
        return result;
    }

    private void captureCancel(Object raw) {
        if (!(raw instanceof Map<?, ?> map)) return;
        String captureId = asNonEmptyString(map.get("captureId"));
        if (captureId == null) return;
        DirectCapture capture;
        synchronized (captureLock) {
            if (!captureId.equals(activeCaptureId)) return;
            capture = activeCapture;
            activeCaptureId = null;
            activeCapture = null;
        }
        if (capture != null) capture.cancel();
    }

    private Map<String, Object> wsOpen(Object raw) throws Exception {
        if (!(raw instanceof Map<?, ?> map)) throw new IllegalArgumentException("asr_direct_invalid");
        String socketId = asNonEmptyString(map.get("socketId"));
        String url = asNonEmptyString(map.get("url"));
        Object originsRaw = map.get("allowedOrigins");
        if (socketId == null || socketId.length() > 128 || url == null || !(originsRaw instanceof List<?> originList)) {
            throw new IllegalArgumentException("asr_direct_invalid");
        }
        if (sockets.size() >= MAX_SOCKETS) throw new IllegalStateException("asr_direct_busy");

        List<String> allowedOrigins = new ArrayList<>();
        for (Object item : originList) {
            if (item instanceof String s && !s.isBlank()) allowedOrigins.add(s);
        }
        validateWssUrl(url, allowedOrigins);

        Map<String, String> headers = new LinkedHashMap<>();
        Object headersRaw = map.get("headers");
        if (headersRaw instanceof Map<?, ?> hMap) {
            for (Map.Entry<?, ?> entry : hMap.entrySet()) {
                if (!(entry.getKey() instanceof String k) || !(entry.getValue() instanceof String v)) continue;
                String lower = k.toLowerCase(Locale.ROOT);
                if (FORBIDDEN_HEADERS.contains(lower)) continue;
                if (k.indexOf('\r') >= 0 || k.indexOf('\n') >= 0 || v.indexOf('\r') >= 0 || v.indexOf('\n') >= 0) continue;
                headers.put(k, v);
            }
        }
        Object protocolsRaw = map.get("protocols");
        if (protocolsRaw instanceof List<?> protoList && !protoList.isEmpty()) {
            List<String> clean = new ArrayList<>();
            for (Object p : protoList) {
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

        RuntimeBridgeWebSocket ws = RuntimeBridgeWebSocket.connect(
                url,
                headers,
                15_000,
                1024 * 1024,
                new RuntimeBridgeWebSocket.Listener() {
                    @Override public void onOpen() {}

                    @Override public void onText(String text) {
                        Map<String, Object> payload = new LinkedHashMap<>();
                        payload.put("socketId", socketId);
                        payload.put("kind", "text");
                        payload.put("data", text);
                        view.send("asrDirect.wsMessage", payload);
                    }

                    @Override public void onBinary(byte[] data) {
                        Map<String, Object> payload = new LinkedHashMap<>();
                        payload.put("socketId", socketId);
                        payload.put("kind", "binary");
                        payload.put("data", Base64.getEncoder().encodeToString(data));
                        view.send("asrDirect.wsMessage", payload);
                    }

                    @Override public void onClosed(int code, String reason, Throwable failure) {
                        sockets.remove(socketId);
                        if (failure != null) {
                            Map<String, Object> payload = new LinkedHashMap<>();
                            payload.put("socketId", socketId);
                            payload.put("message", failure.getMessage() != null ? failure.getMessage() : "asr_direct_ws_error");
                            view.send("asrDirect.wsError", payload);
                        } else {
                            Map<String, Object> payload = new LinkedHashMap<>();
                            payload.put("socketId", socketId);
                            payload.put("code", (long) code);
                            payload.put("reason", reason == null ? "" : reason);
                            view.send("asrDirect.wsClose", payload);
                        }
                    }
                },
                true);

        if (destroyed) {
            ws.close();
            throw new IllegalStateException("asr_direct_cancelled");
        }
        sockets.put(socketId, ws);
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("socketId", socketId);
        return res;
    }

    private void wsSend(Object raw) throws IOException {
        if (!(raw instanceof Map<?, ?> map)) return;
        String socketId = asNonEmptyString(map.get("socketId"));
        String kind = asNonEmptyString(map.get("kind"));
        Object dataObj = map.get("data");
        if (socketId == null || kind == null || !(dataObj instanceof String data)) return;
        RuntimeBridgeWebSocket ws = sockets.get(socketId);
        if (ws == null || !ws.isOpen()) return;
        if ("binary".equals(kind)) {
            ws.sendBinary(Base64.getDecoder().decode(data));
        } else {
            ws.sendText(data);
        }
    }

    private void wsClose(Object raw) {
        if (!(raw instanceof Map<?, ?> map)) return;
        String socketId = asNonEmptyString(map.get("socketId"));
        if (socketId == null) return;
        RuntimeBridgeWebSocket ws = sockets.remove(socketId);
        if (ws != null) ws.close();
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

    private final class DirectCapture {
        private final String captureId;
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

        DirectCapture(String captureId, boolean opus, int maxSeconds) {
            this.captureId = captureId;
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
            if (!flushTail && opusFramesInBatch >= 3 && opusBatch.size() > 0) {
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
                MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
                while (true) {
                    int outIdx = enc.dequeueOutputBuffer(info, 2_000);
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
                    enc.releaseOutputBuffer(outIdx, false);
                }
            } catch (RuntimeException ignored) {
                // Codec stopped/released during cancellation
            }
        }

        private void emitChunk(byte[] chunk, double level) {
            if (cancelled || chunk.length == 0) return;
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("captureId", captureId);
            payload.put("data", Base64.getEncoder().encodeToString(chunk));
            payload.put("level", level);
            view.send("asrDirect.audio", payload);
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
