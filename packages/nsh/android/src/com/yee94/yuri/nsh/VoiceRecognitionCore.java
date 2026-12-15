package com.yee94.yuri.nsh;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;

/**
 * Ported from VoiceRecognitionCore (and its Request/Settings/PCM/Stream types) in
 * ios/VoiceRecognitionCore.swift. The owner is the production state machine: a cancelled start
 * cannot acquire audio, and a failed finish retains bounded PCM for an explicit retry with the same
 * captured provider, never a new microphone.
 *
 * <p>UIKit actors become synchronized state plus blocking deadlines on the caller's thread, so the
 * ordering rules stay explicit: admission before TTS stop, settings, permission and audio start.
 */
public final class VoiceRecognitionCore {
    public static final int SAMPLE_RATE = 16_000;
    public static final int MAXIMUM_SECONDS = 60;
    public static final int MAXIMUM_BYTES = SAMPLE_RATE * 2 * MAXIMUM_SECONDS;
    public static final int CHUNK_BYTES = 6_400;
    public static final List<String> PROVIDERS = List.of("local", "openai-compatible", "volcengine");

    static boolean isPluginProvider(String provider) {
        if (provider == null || !provider.startsWith("plugin:")) return false;
        int len = provider.length() - "plugin:".length();
        if (len <= 0 || len > 121) return false;
        char first = provider.charAt("plugin:".length());
        if (!((first >= 'a' && first <= 'z') || (first >= '0' && first <= '9'))) return false;
        for (int i = "plugin:".length() + 1; i < provider.length(); i++) {
            char ch = provider.charAt(i);
            boolean ok = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
                    || ch == '.' || ch == '_' || ch == ':' || ch == '-';
            if (!ok) return false;
        }
        return true;
    }

    static boolean isAllowedProvider(Object provider) {
        if (!(provider instanceof String)) return false;
        String text = (String) provider;
        return PROVIDERS.contains(text) || isPluginProvider(text);
    }

    public interface AudioFactory {
        VoiceRecognitionAudio create();
    }

    public interface Listener {
        void partial(String owner, int revision, String text);

        default void level(String owner, int revision, double level) {}

        void invalidated(String owner, int revision);
    }

    /** Parsed outside the UI so admission-before-side-effect uses one production entrypoint. */
    static final class Request {
        final String owner;
        final int revision;
        final String provider;
        final HostLease.Scope expectedHost;
        final boolean streaming;

        private Request(String owner, int revision, String provider, HostLease.Scope expectedHost, boolean streaming) {
            this.owner = owner;
            this.revision = revision;
            this.provider = provider;
            this.expectedHost = expectedHost;
            this.streaming = streaming;
        }

        static Request parse(Object input, boolean start) throws VoiceRecognitionFailure {
            if (!(input instanceof Map)) throw VoiceRecognitionFailure.of("invalid");
            Map<?, ?> object = (Map<?, ?>) input;
            Object provider = object.get("provider");
            boolean streaming = start && Boolean.TRUE.equals(object.get("streaming"));
            Set<String> expected = streaming ? Set.of("owner", "revision", "provider", "expectedHost", "streaming")
                    : start ? Set.of("owner", "revision", "provider", "expectedHost") : Set.of("owner", "revision");
            if (!object.keySet().equals(expected)) throw VoiceRecognitionFailure.of("invalid");
            Object owner = object.get("owner");
            if (!(owner instanceof String) || ((String) owner).isEmpty() || TerminalCatalogStore.utf8((String) owner) > 128) {
                throw VoiceRecognitionFailure.of("invalid");
            }
            Long revision = TerminalProtocol.integer(object.get("revision"));
            if (revision == null || revision <= 0) throw VoiceRecognitionFailure.of("invalid");
            if (start && !isAllowedProvider(provider)) throw VoiceRecognitionFailure.of("invalid");
            HostLease.Scope scope = start ? scopeOf(object.get("expectedHost")) : null;
            return new Request((String) owner, revision.intValue(), (String) provider, scope, streaming);
        }

        private static HostLease.Scope scopeOf(Object value) throws VoiceRecognitionFailure {
            try {
                return TerminalBridge.scope(value);
            } catch (TerminalFailure failure) {
                throw VoiceRecognitionFailure.of("invalid");
            }
        }
    }

    /** Saved non-secret ASR settings snapshot; the Host API exposes no config revision token. */
    static final class Settings {
        static final String[] KEYS = {
            "sttProvider", "configured", "sttApiKeyConfigured", "sttServerUrl", "sttModel",
            "sttLocalModel", "sttLanguage", "asrResourceId", "asrContext", "sttPluginRevision",
        };

        final String provider;
        final List<Object> authority;

        private Settings(String provider, List<Object> authority) {
            this.provider = provider;
            this.authority = authority;
        }

        static Settings parse(VoiceRecognitionRuntime.Response response, String expected) throws VoiceRecognitionFailure {
            if (response.status < 200 || response.status >= 300) throw VoiceRecognitionFailure.of("invalid");
            if (!response.mime.toLowerCase(java.util.Locale.ROOT).startsWith("application/json")) {
                throw VoiceRecognitionFailure.of("invalid");
            }
            if (response.encodedLength() > VoiceRecognitionRuntime.SETTINGS_LIMIT) throw VoiceRecognitionFailure.of("invalid");
            Object provider = response.body.get("sttProvider");
            if (!isAllowedProvider(provider)) throw VoiceRecognitionFailure.of("invalid");
            if (!provider.equals(expected)) throw VoiceRecognitionFailure.of("settingsChanged");
            if (provider.equals("volcengine") && !Boolean.TRUE.equals(response.body.get("configured"))) {
                throw VoiceRecognitionFailure.of("unavailable");
            }
            if (provider.equals("openai-compatible")) {
                Object server = response.body.get("sttServerUrl");
                if (!(server instanceof String) || ((String) server).trim().isEmpty()) {
                    throw VoiceRecognitionFailure.of("unavailable");
                }
            }
            if (isPluginProvider((String) provider)) {
                Object rawProviders = response.body.get("sttProviders");
                if (rawProviders instanceof List) {
                    for (Object item : (List<?>) rawProviders) {
                        if (item instanceof Map) {
                            Map<?, ?> meta = (Map<?, ?>) item;
                            if (provider.equals(meta.get("id"))) {
                                boolean available = !Boolean.FALSE.equals(meta.get("available"));
                                boolean configured = !Boolean.FALSE.equals(meta.get("configured"));
                                if (!available || !configured) throw VoiceRecognitionFailure.of("unavailable");
                                break;
                            }
                        }
                    }
                }
            }
            List<Object> snapshot = new ArrayList<>(KEYS.length);
            for (String key : KEYS) snapshot.add(response.body.get(key));
            return new Settings((String) provider, snapshot);
        }
    }

    /** WAV container and transcript parsing, ported from VoiceRecognitionPCM. */
    static final class Pcm {
        private Pcm() {}

        static double level(byte[] pcm) {
            if (pcm.length < 2) return 0;
            double squares = 0;
            for (int offset = 0; offset + 1 < pcm.length; offset += 2) {
                short raw = (short) ((pcm[offset] & 255) | (pcm[offset + 1] & 255) << 8);
                double sample = raw / 32768.0;
                squares += sample * sample;
            }
            return Math.min(1, Math.sqrt(squares / (pcm.length / 2)) * 4);
        }

        static byte[] wav(byte[] pcm) throws VoiceRecognitionFailure {
            return wav(pcm, SAMPLE_RATE, MAXIMUM_BYTES);
        }

        static byte[] wav(byte[] pcm, int sampleRate, int limit) throws VoiceRecognitionFailure {
            if (pcm.length % 2 != 0 || pcm.length > limit) throw VoiceRecognitionFailure.of("limit");
            ByteArrayOutputStream out = new ByteArrayOutputStream(pcm.length + 44);
            out.writeBytes(new byte[] { 'R', 'I', 'F', 'F' });
            append(out, pcm.length + 36, 4);
            out.writeBytes(new byte[] { 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ' });
            append(out, 16, 4);
            append(out, 1, 2);
            append(out, 1, 2);
            append(out, sampleRate, 4);
            append(out, sampleRate * 2, 4);
            append(out, 2, 2);
            append(out, 16, 2);
            out.writeBytes(new byte[] { 'd', 'a', 't', 'a' });
            append(out, pcm.length, 4);
            out.writeBytes(pcm);
            return out.toByteArray();
        }

        /** Chunk traversal validating the actual fmt block; null when the header is incomplete. */
        static Integer payloadOffset(byte[] data) throws VoiceRecognitionFailure {
            if (data.length < 12) return null;
            if (!ascii(data, 0, 4).equals("RIFF") || !ascii(data, 8, 12).equals("WAVE")) {
                throw VoiceRecognitionFailure.of("audio");
            }
            int offset = 12;
            boolean validFormat = false;
            while (offset + 8 <= data.length) {
                String kind = ascii(data, offset, offset + 4);
                int size = number(data, offset + 4, 4);
                if (kind.equals("data")) {
                    if (!validFormat) throw VoiceRecognitionFailure.of("audio");
                    return offset + 8;
                }
                if (size < 0 || size > 65_536) throw VoiceRecognitionFailure.of("audio");
                if (offset + 8 + size > data.length) return null;
                if (kind.equals("fmt ")) {
                    if (size < 16 || number(data, offset + 8, 2) != 1 || number(data, offset + 10, 2) != 1
                            || number(data, offset + 12, 4) != SAMPLE_RATE || number(data, offset + 20, 2) != 2
                            || number(data, offset + 22, 2) != 16) {
                        throw VoiceRecognitionFailure.of("audio");
                    }
                    validFormat = true;
                }
                offset += 8 + size + size % 2;
            }
            return null;
        }

        static String transcript(VoiceRecognitionRuntime.Response response) throws VoiceRecognitionFailure {
            if (response.status < 200 || response.status >= 300) throw VoiceRecognitionFailure.of("transport");
            if (!response.mime.toLowerCase(java.util.Locale.ROOT).startsWith("application/json")) {
                throw VoiceRecognitionFailure.of("transport");
            }
            if (response.encodedLength() > VoiceRecognitionRuntime.RESPONSE_LIMIT) throw VoiceRecognitionFailure.of("transport");
            Object text = response.body.get("transcript");
            if (!(text instanceof String) || TerminalCatalogStore.utf8((String) text) > 65_536) {
                throw VoiceRecognitionFailure.of("transport");
            }
            return (String) text;
        }

        private static void append(ByteArrayOutputStream out, int value, int bytes) {
            for (int i = 0; i < bytes; i++) out.write((value >>> (8 * i)) & 255);
        }

        private static String ascii(byte[] data, int from, int to) {
            return new String(data, from, to - from, StandardCharsets.US_ASCII);
        }

        private static int number(byte[] data, int offset, int count) {
            int value = 0;
            for (int i = 0; i < count; i++) value |= (data[offset + i] & 255) << (8 * i);
            return value;
        }
    }

    /** One dictation stream: bounded waits, tagged messages and an adaptive finish deadline. */
    interface RecognitionStream {
        void start() throws VoiceRecognitionFailure;
        void append(byte[] bytes) throws VoiceRecognitionFailure;
        String finish() throws VoiceRecognitionFailure;
        void cancel();
    }

    static final class Stream implements RecognitionStream {
        private static final int MODE_LEGACY_JSON = 0;
        private static final int MODE_BINARY_PCM = 1;
        private static final int MODE_BINARY_IMA_ADPCM = 2;
        private static final int[] IMA_INDEX_TABLE = {
            -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8
        };
        private static final int[] IMA_STEP_TABLE = {
            7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60,
            66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371,
            408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707,
            1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132,
            7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
            27086, 29794, 32767
        };

        final VoiceRecognitionRuntime.Socket socket;
        final String id = UUID.randomUUID().toString();
        private final Current current;
        private final Partial partial;
        private Thread reader;
        private boolean ready;
        private boolean started;
        private boolean closed;
        private boolean finishing;
        private VoiceRecognitionFailure failure;
        private String text;
        private long finishDeadline;
        private int sequence;
        private int chunkMode = MODE_LEGACY_JSON;

        interface Current {
            boolean get();
        }

        interface Partial {
            void accept(String text);
        }

        Stream(VoiceRecognitionRuntime.Socket socket, Current current, Partial partial) {
            this.socket = socket;
            this.current = current;
            this.partial = partial;
            Thread thread = new Thread(this::read, "yuri-dictation-" + id);
            thread.setDaemon(true);
            reader = thread;
            thread.start();
        }

        public void start() throws VoiceRecognitionFailure {
            waitFor(10_000, () -> ready);
            Map<String, Object> message = new LinkedHashMap<>();
            message.put("type", "start");
            message.put("dictationId", id);
            message.put("format", "audio/pcm;rate=16000;bits=16;channels=1");
            send(message);
            waitFor(15_000, () -> started);
        }

        public void append(byte[] data) throws VoiceRecognitionFailure {
            for (int offset = 0; offset < data.length; offset += CHUNK_BYTES) {
                int end = Math.min(offset + CHUNK_BYTES, data.length);
                byte[] chunk = new byte[end - offset];
                System.arraycopy(data, offset, chunk, 0, chunk.length);
                int seq;
                int mode;
                synchronized (this) {
                    seq = sequence++;
                    mode = chunkMode;
                }
                if (mode == MODE_BINARY_IMA_ADPCM) {
                    byte[] frame = buildImaAdpcmFrame(chunk, seq);
                    if (frame != null) {
                        check();
                        socket.sendBinary(frame);
                        check();
                        continue;
                    }
                } else if (mode == MODE_BINARY_PCM) {
                    check();
                    socket.sendBinary(buildBinaryFrame(0, 0, seq, chunk));
                    check();
                    continue;
                }
                Map<String, Object> message = new LinkedHashMap<>();
                message.put("type", "chunk");
                message.put("dictationId", id);
                message.put("seq", (long) seq);
                message.put("audio", android.util.Base64.encodeToString(chunk, android.util.Base64.NO_WRAP));
                send(message);
            }
        }

        private static byte[] buildBinaryFrame(int codec, int flags, int seq, byte[] payload) {
            byte[] out = new byte[8 + payload.length];
            out[0] = 0x59; // 'Y'
            out[1] = 0x44; // 'D'
            out[2] = (byte) (codec & 0xff);
            out[3] = (byte) (flags & 0xff);
            out[4] = (byte) ((seq >>> 24) & 0xff);
            out[5] = (byte) ((seq >>> 16) & 0xff);
            out[6] = (byte) ((seq >>> 8) & 0xff);
            out[7] = (byte) (seq & 0xff);
            System.arraycopy(payload, 0, out, 8, payload.length);
            return out;
        }

        private static byte[] buildImaAdpcmFrame(byte[] pcm16le, int seq) {
            int sampleCount = pcm16le.length / 2;
            if (sampleCount <= 0) return null;
            int predictor = (short) ((pcm16le[0] & 0xff) | ((pcm16le[1] & 0xff) << 8));
            int stepIndex = 0;
            int remaining = sampleCount - 1;
            int dataBytes = (remaining + 1) / 2;
            byte[] adpcm = new byte[4 + dataBytes];
            adpcm[0] = (byte) (predictor & 0xff);
            adpcm[1] = (byte) ((predictor >>> 8) & 0xff);
            adpcm[2] = 0;
            adpcm[3] = 0;
            int outPos = 4;
            boolean lowHalf = true;
            int packed = 0;
            for (int i = 1; i < sampleCount; i++) {
                int sample = (short) ((pcm16le[i * 2] & 0xff) | ((pcm16le[i * 2 + 1] & 0xff) << 8));
                int diff = sample - predictor;
                int code = 0;
                if (diff < 0) {
                    code = 8;
                    diff = -diff;
                }
                int step = IMA_STEP_TABLE[stepIndex];
                int vpdiff = step >> 3;
                if (diff >= step) { code |= 4; diff -= step; vpdiff += step; }
                step >>= 1;
                if (diff >= step) { code |= 2; diff -= step; vpdiff += step; }
                step >>= 1;
                if (diff >= step) { code |= 1; vpdiff += step; }
                predictor = (code & 8) != 0 ? Math.max(-32768, predictor - vpdiff) : Math.min(32767, predictor + vpdiff);
                stepIndex = Math.max(0, Math.min(88, stepIndex + IMA_INDEX_TABLE[code]));
                if (lowHalf) {
                    packed = code & 0x0f;
                    lowHalf = false;
                } else {
                    adpcm[outPos++] = (byte) (packed | ((code & 0x0f) << 4));
                    lowHalf = true;
                }
            }
            boolean hasPad = !lowHalf;
            if (hasPad) adpcm[outPos] = (byte) packed;
            return buildBinaryFrame(1, hasPad ? 1 : 0, seq, adpcm);
        }

        public String finish() throws VoiceRecognitionFailure {
            int finalSeq;
            synchronized (this) {
                finishing = true;
                finishDeadline = System.currentTimeMillis() + 30_000;
                finalSeq = sequence - 1;
            }
            Map<String, Object> message = new LinkedHashMap<>();
            message.put("type", "finish");
            message.put("dictationId", id);
            message.put("finalSeq", (long) finalSeq);
            send(message);
            while (true) {
                check();
                String value;
                long deadline;
                synchronized (this) {
                    value = text;
                    deadline = finishDeadline;
                }
                if (value != null) return value;
                if (System.currentTimeMillis() >= deadline) throw VoiceRecognitionFailure.of("transport");
                try {
                    Thread.sleep(10);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw VoiceRecognitionFailure.of("cancelled");
                }
            }
        }

        public void cancel() {
            Thread thread;
            synchronized (this) {
                if (closed) return;
                closed = true;
                thread = reader;
                reader = null;
            }
            if (thread != null) thread.interrupt();
            socket.close();
        }

        private void send(Map<String, Object> object) throws VoiceRecognitionFailure {
            check();
            String text = TerminalProtocol.encode(object);
            socket.send(text);
            check();
        }

        private void check() throws VoiceRecognitionFailure {
            if (Thread.currentThread().isInterrupted()) throw VoiceRecognitionFailure.of("cancelled");
            boolean open;
            VoiceRecognitionFailure pending;
            synchronized (this) {
                open = !closed;
                pending = failure;
            }
            if (!open || !current.get()) throw VoiceRecognitionFailure.of("cancelled");
            if (pending != null) throw pending;
        }

        private void waitFor(long millis, java.util.function.BooleanSupplier condition) throws VoiceRecognitionFailure {
            long deadline = System.currentTimeMillis() + millis;
            while (true) {
                check();
                if (condition.getAsBoolean()) return;
                if (System.currentTimeMillis() >= deadline) throw VoiceRecognitionFailure.of("transport");
                try {
                    Thread.sleep(10);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw VoiceRecognitionFailure.of("cancelled");
                }
            }
        }

        private void read() {
            try {
                while (true) {
                    synchronized (this) {
                        if (closed) return;
                    }
                    String raw = socket.receive(305_000);
                    check();
                    Object parsed = TerminalJson.parse(raw);
                    if (!(parsed instanceof Map)) throw VoiceRecognitionFailure.of("transport");
                    Map<?, ?> value = (Map<?, ?>) parsed;
                    Object type = value.get("type");
                    if (!(type instanceof String)) throw VoiceRecognitionFailure.of("transport");
                    if (type.equals("ready")) {
                        int negotiated = MODE_LEGACY_JSON;
                        if (Boolean.TRUE.equals(value.get("binaryChunks"))) {
                            Object codecsObj = value.get("codecs");
                            if (codecsObj instanceof List<?>) {
                                List<?> codecs = (List<?>) codecsObj;
                                if (codecs.contains("ima-adpcm")) {
                                    negotiated = MODE_BINARY_IMA_ADPCM;
                                } else if (codecs.contains("pcm")) {
                                    negotiated = MODE_BINARY_PCM;
                                }
                            }
                        }
                        synchronized (this) {
                            if (ready) throw VoiceRecognitionFailure.of("transport");
                            chunkMode = negotiated;
                            ready = true;
                        }
                        continue;
                    }
                    if (!id.equals(value.get("dictationId"))) throw VoiceRecognitionFailure.of("transport");
                    if (type.equals("ack")) {
                        Long seq = TerminalProtocol.integer(value.get("ackSeq"));
                        int currentSeq;
                        synchronized (this) {
                            currentSeq = sequence;
                        }
                        if (seq == null || seq < -1 || (seq >= currentSeq && seq != -1)) {
                            throw VoiceRecognitionFailure.of("transport");
                        }
                        if (seq == -1) {
                            synchronized (this) {
                                started = true;
                            }
                        }
                    } else if (type.equals("partial") || type.equals("final")) {
                        boolean isStarted;
                        boolean isFinishing;
                        synchronized (this) {
                            isStarted = started;
                            isFinishing = finishing;
                        }
                        Object text = value.get("text");
                        if (!isStarted || (type.equals("final") && !isFinishing)) {
                            throw VoiceRecognitionFailure.of("transport");
                        }
                        if (!(text instanceof String) || TerminalCatalogStore.utf8((String) text) > 65_536) {
                            throw VoiceRecognitionFailure.of("transport");
                        }
                        if (type.equals("final")) {
                            synchronized (this) {
                                this.text = (String) text;
                            }
                            return;
                        }
                        partial.accept((String) text);
                    } else if (type.equals("finish_accepted")) {
                        boolean isFinishing;
                        synchronized (this) {
                            isFinishing = finishing;
                        }
                        Double timeout = value.get("timeoutMs") instanceof Number
                                ? ((Number) value.get("timeoutMs")).doubleValue() : null;
                        if (!isFinishing || timeout == null || Double.isNaN(timeout) || Double.isInfinite(timeout)
                                || timeout < 1 || timeout > 300_000) {
                            throw VoiceRecognitionFailure.of("transport");
                        }
                        // Same bounded adaptive budget as the Host stream manager, plus a
                        // small transport margin; never shorten valid local ASR work.
                        synchronized (this) {
                            finishDeadline = System.currentTimeMillis() + (long) timeout.doubleValue() + 5_000;
                        }
                    } else {
                        throw VoiceRecognitionFailure.of("transport");
                    }
                }
            } catch (VoiceRecognitionFailure error) {
                synchronized (this) {
                    if (!closed) failure = error;
                }
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static final class Lease {
        final String owner;
        final int revision;
        final String provider;
        final VoiceRecognitionTransport transport;
        final VoiceRecognitionAudio audio;
        final boolean streaming;
        final boolean usesFileUpload;
        final ByteArrayOutputStream pcm = new ByteArrayOutputStream();
        volatile Settings settings;
        volatile RecognitionStream stream;
        volatile boolean usedDirectSpeech;
        volatile boolean recording;
        boolean cancelled;
        boolean starting;
        volatile VoiceRecognitionFailure failure;
        volatile String result;
        Thread pump;
        Long recordingDeadline;
        CompletableFuture<String> processing;

        Lease(String owner, int revision, String provider, VoiceRecognitionTransport transport, VoiceRecognitionAudio audio,
                boolean streaming) {
            this.owner = owner;
            this.revision = revision;
            this.provider = provider;
            this.transport = transport;
            this.audio = audio;
            this.streaming = streaming;
            this.usesFileUpload = provider.equals("openai-compatible") && !streaming;
        }
    }

    private final HostLeaseProvider leases;
    private final AudioFactory audio;
    private final Runnable beforeCapture;
    private final Listener listener;
    private final Object lock = new Object();
    private volatile boolean foreground = true;
    private Lease lease;

    public VoiceRecognitionCore(HostLeaseProvider leases, AudioFactory audio, Runnable beforeCapture, Listener listener) {
        this.leases = leases;
        this.audio = audio;
        this.beforeCapture = beforeCapture;
        this.listener = listener;
    }

    public void setForeground(boolean active) {
        foreground = active;
    }

    public boolean isForeground() {
        return foreground;
    }

    public Map<String, Object> start(Object input) throws VoiceRecognitionFailure {
        Request request = Request.parse(input, true);
        return start(request.owner, request.revision, request.provider, request.expectedHost, request.streaming);
    }

    private Map<String, Object> start(String owner, int revision, String provider, HostLease.Scope expectedHost, boolean streaming)
            throws VoiceRecognitionFailure {
        if (owner.isEmpty() || TerminalCatalogStore.utf8(owner) > 128 || revision <= 0
                || !isAllowedProvider(provider) || !foreground) {
            throw VoiceRecognitionFailure.of("invalid");
        }
        synchronized (lock) {
            // A page must cancel its exact prior lease before opening another one.
            if (lease != null) throw VoiceRecognitionFailure.of("unavailable");
        }
        HostLease captured;
        try {
            captured = leases.capture(expectedHost);
        } catch (Exception error) {
            throw VoiceRecognitionRuntime.failure(error);
        }
        if (captured == null || !captured.isCurrent()) throw VoiceRecognitionFailure.of("cancelled");
        // Capture performs native synchronous Host admission. It precedes TTS stop, the recorder
        // factory, settings GET, OS permission and audio start.
        if (beforeCapture != null) beforeCapture.run();
        if (!captured.isCurrent()) throw VoiceRecognitionFailure.of("cancelled");
        Lease value = new Lease(owner, revision, provider, VoiceRecognitionTransport.of(captured), audio.create(), streaming);
        synchronized (lock) {
            value.starting = true;
            lease = value;
        }
        watch(value);
        try {
            prepare(value);
            synchronized (lock) {
                value.starting = false;
            }
            check(value);
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("provider", provider);
            result.put("owner", owner);
            result.put("revision", (long) revision);
            return result;
        } catch (VoiceRecognitionFailure failure) {
            boolean owned;
            synchronized (lock) {
                owned = lease == value;
            }
            if (owned) {
                try {
                    cancel(owner, revision);
                } catch (VoiceRecognitionFailure ignored) {
                    // Failed cleanup keeps the cancelled lease for an explicit retry.
                }
            }
            throw failure;
        }
    }

    private void prepare(Lease value) throws VoiceRecognitionFailure {
        check(value);
        Settings settings = Settings.parse(value.transport.settings(), value.provider);
        check(value);
        value.settings = settings;
        if (!value.audio.permission()) throw VoiceRecognitionFailure.of("permissionDenied");
        if (!value.streaming && !value.usesFileUpload) openStream(value);
        long deadline;
        synchronized (lock) {
            check(value);
            value.audio.start();
            value.recording = true;
            deadline = now() + MAXIMUM_SECONDS * 1000L;
            value.recordingDeadline = deadline;
        }
        Thread pump = new Thread(() -> pump(value, deadline), "yuri-dictation-pump");
        pump.setDaemon(true);
        synchronized (lock) {
            check(value);
            value.pump = pump;
            pump.start();
        }
    }

    private void pump(Lease value, long deadline) {
        try {
            // The recorder retains the first samples while the recognizer connects.
            if (value.streaming) openStream(value);
        } catch (VoiceRecognitionFailure failure) {
            synchronized (lock) {
                if (!current(value)) return;
                value.failure = failure;
                if (!value.recording) return;
            }
            invalidate(value);
            return;
        }
        try {
            while (true) {
                synchronized (lock) {
                    if (!value.recording) return;
                }
                Thread.sleep(200);
                check(value);
                synchronized (lock) {
                    if (!value.recording) return;
                }
                if (now() >= deadline) throw VoiceRecognitionFailure.of("limit");
                byte[] bytes = value.audio.readPCM();
                check(value);
                append(bytes, value);
                listener.level(value.owner, value.revision, Pcm.level(bytes));
                RecognitionStream stream;
                synchronized (lock) {
                    stream = value.stream;
                }
                if (stream != null) {
                    try {
                        stream.append(bytes);
                    } catch (VoiceRecognitionFailure failure) {
                        stream.cancel();
                        synchronized (lock) {
                            if (value.stream == stream) value.stream = null;
                        }
                    }
                }
            }
        } catch (VoiceRecognitionFailure failure) {
            boolean owned;
            synchronized (lock) {
                owned = lease == value && !value.cancelled && value.recording;
            }
            if (owned) invalidate(value);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        }
    }

    private void watch(Lease value) {
        Thread watchdog = new Thread(() -> {
            while (true) {
                synchronized (lock) {
                    if (lease != value) return;
                }
                try {
                    Thread.sleep(200);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    return;
                }
                long instant = now();
                boolean expired;
                synchronized (lock) {
                    expired = value.recordingDeadline != null && instant >= value.recordingDeadline && value.recording;
                }
                if (!current(value) || expired) {
                    invalidate(value);
                    return;
                }
            }
        }, "yuri-dictation-watchdog");
        watchdog.setDaemon(true);
        watchdog.start();
    }

    public String finish(String owner, int revision) throws VoiceRecognitionFailure {
        Lease value;
        synchronized (lock) {
            value = lease;
        }
        if (value == null || !value.owner.equals(owner) || value.revision != revision) {
            throw VoiceRecognitionFailure.of("cancelled");
        }
        if (!current(value)) {
            cancel(owner, revision);
            throw VoiceRecognitionFailure.of("cancelled");
        }
        boolean starting;
        synchronized (lock) {
            starting = value.starting;
        }
        if (starting) throw VoiceRecognitionFailure.of("unavailable");
        CompletableFuture<String> future;
        boolean owner2 = false;
        synchronized (lock) {
            if (value.result != null) return value.result;
            if (value.processing == null) {
                value.processing = new CompletableFuture<>();
                owner2 = true;
            }
            future = value.processing;
        }
        if (owner2) {
            final CompletableFuture<String> pending = future;
            Thread thread = new Thread(() -> {
                try {
                    pending.complete(process(value));
                } catch (VoiceRecognitionFailure failure) {
                    pending.completeExceptionally(failure);
                } catch (RuntimeException error) {
                    pending.completeExceptionally(VoiceRecognitionFailure.of("transport"));
                }
            }, "yuri-dictation-finish");
            thread.setDaemon(true);
            thread.start();
        }
        try {
            return future.get();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw VoiceRecognitionFailure.of("cancelled");
        } catch (ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof VoiceRecognitionFailure) throw (VoiceRecognitionFailure) cause;
            throw VoiceRecognitionRuntime.failure(cause == null ? error : cause);
        }
    }

    private String process(Lease value) throws VoiceRecognitionFailure {
        boolean recording;
        synchronized (lock) {
            recording = value.recording;
            value.recording = false;
        }
        if (recording) {
            // Stop the microphone before waiting for a slow socket, then join the sole
            // connection and incremental reader before reading the flushed tail.
            value.audio.stop();
            Thread pump;
            synchronized (lock) {
                pump = value.pump;
                value.pump = null;
            }
            if (pump != null) {
                try {
                    pump.join();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw VoiceRecognitionFailure.of("cancelled");
                }
            }
            check(value);
            byte[] tail = value.audio.readPCM();
            check(value);
            append(tail, value);
            RecognitionStream stream;
            synchronized (lock) {
                stream = value.stream;
            }
            if (stream != null) {
                try {
                    stream.append(tail);
                } catch (VoiceRecognitionFailure failure) {
                    stream.cancel();
                    synchronized (lock) {
                        if (value.stream == stream) value.stream = null;
                    }
                }
            }
        }
        VoiceRecognitionFailure failure;
        synchronized (lock) {
            failure = value.failure;
        }
        if (failure != null) throw failure;
        // Re-read before billing/replay. This Host API has no settings revision/CAS; never
        // substitute a draft or silently accept a changed provider.
        if (!value.usedDirectSpeech) {
            Settings saved = Settings.parse(value.transport.settings(), value.provider);
            check(value);
            if (value.settings == null || !saved.authority.equals(value.settings.authority)) {
                throw VoiceRecognitionFailure.of("settingsChanged");
            }
        }
        String text;
        if (value.usesFileUpload) {
            byte[] captured;
            synchronized (lock) {
                captured = value.pcm.toByteArray();
            }
            text = Pcm.transcript(value.transport.transcribe(Pcm.wav(captured)));
        } else {
            RecognitionStream stream;
            synchronized (lock) {
                stream = value.stream;
            }
            if (stream == null) {
                stream = openStream(value);
                synchronized (lock) {
                    value.stream = stream;
                }
                byte[] captured;
                synchronized (lock) {
                    captured = value.pcm.toByteArray();
                }
                try {
                    stream.append(captured);
                } catch (VoiceRecognitionFailure appendFailure) {
                    stream.cancel();
                    synchronized (lock) {
                        if (value.stream == stream) value.stream = null;
                    }
                    throw appendFailure;
                }
            }
            try {
                text = stream.finish();
            } finally {
                stream.cancel();
                synchronized (lock) {
                    if (value.stream == stream) value.stream = null;
                }
            }
        }
        check(value);
        synchronized (lock) {
            value.result = text;
            value.pcm.reset();
        }
        value.audio.cancel();
        return text;
    }

    private RecognitionStream openStream(Lease value) throws VoiceRecognitionFailure {
        check(value);
        Map<String, Object> ticket = value.provider.equals("volcengine") ? value.transport.speechTicket() : null;
        if (ticket == null && value.usedDirectSpeech) throw VoiceRecognitionFailure.of("transport");
        RecognitionStream stream = ticket != null
                ? new VolcengineASRStream(ticket, () -> current(value), text -> listener.partial(value.owner, value.revision, text))
                : new Stream(value.transport.open(), () -> current(value), text -> listener.partial(value.owner, value.revision, text));
        // Install before suspending so cancellation closes an in-flight start too.
        try {
            synchronized (lock) {
                check(value);
                value.stream = stream;
            }
            stream.start();
            check(value);
            if (ticket != null) value.usedDirectSpeech = true;
            return stream;
        } catch (VoiceRecognitionFailure failure) {
            stream.cancel();
            synchronized (lock) {
                if (value.stream == stream) value.stream = null;
            }
            throw failure;
        }
    }

    private void append(byte[] data, Lease value) throws VoiceRecognitionFailure {
        synchronized (lock) {
            if (data.length % 2 != 0 || data.length > MAXIMUM_BYTES - value.pcm.size()) {
                value.failure = VoiceRecognitionFailure.of("limit");
                throw VoiceRecognitionFailure.of("limit");
            }
            value.pcm.write(data, 0, data.length);
        }
    }

    /** Idempotent per lease; failed audio cleanup retains the cancelled lease for a retry. */
    public void cancel(String owner, int revision) throws VoiceRecognitionFailure {
        Lease value;
        synchronized (lock) {
            value = lease;
            if (value == null || !value.owner.equals(owner) || value.revision != revision) return;
        }
        cancel(value);
    }

    private void cancel(Lease value) throws VoiceRecognitionFailure {
        RecognitionStream stream;
        Thread pump;
        CompletableFuture<String> processing;
        synchronized (lock) {
            if (lease != value) return;
            value.cancelled = true;
            value.recording = false;
            stream = value.stream;
            value.stream = null;
            pump = value.pump;
            value.pump = null;
            processing = value.processing;
            value.processing = null;
        }
        if (processing != null) processing.cancel(true);
        if (pump != null) pump.interrupt();
        if (stream != null) stream.cancel();
        synchronized (lock) {
            value.pcm.reset();
        }
        value.audio.cancel();
        synchronized (lock) {
            if (lease == value) lease = null;
        }
    }

    public void invalidate() {
        Lease value;
        synchronized (lock) {
            value = lease;
        }
        if (value == null) return;
        invalidate(value);
    }

    void invalidateStale() {
        Lease value;
        synchronized (lock) {
            value = lease;
        }
        if (value != null && !current(value)) invalidate(value);
    }

    private void invalidate(Lease value) {
        try {
            cancel(value);
        } catch (VoiceRecognitionFailure ignored) {
            // The cancelled lease stays so UI cleanup can retry it.
        }
        listener.invalidated(value.owner, value.revision);
    }

    private boolean current(Lease value) {
        synchronized (lock) {
            return lease == value && !value.cancelled && value.transport.isCurrent() && foreground;
        }
    }

    private void check(Lease value) throws VoiceRecognitionFailure {
        if (Thread.currentThread().isInterrupted()) throw VoiceRecognitionFailure.of("cancelled");
        if (!current(value)) throw VoiceRecognitionFailure.of("cancelled");
    }

    private static long now() {
        return android.os.SystemClock.elapsedRealtime();
    }
}
