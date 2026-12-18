package com.yee94.yuri.nsh;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;

final class VolcengineTTS {
    static final int SAMPLE_RATE = 24000;
    static final int BYTES_PER_SECOND = SAMPLE_RATE * 2;
    static final int STREAM_AUDIO_LIMIT = 32 * 1024 * 1024;
    private static final int AUDIO_LIMIT = 16 * 1024 * 1024 - 44;
    private static final byte[] CLOSED = new byte[0];
    private final ArrayBlockingQueue<byte[]> inbox = new ArrayBlockingQueue<>(4096);
    private final AtomicInteger queuedBytes = new AtomicInteger();
    private volatile RuntimeBridgeWebSocket wire;
    private volatile boolean cancelled;

    /** Short-lived direct-stream synthesis ticket returned by Host /api/voice/session. */
    record TtsTicket(
            String provider,
            String url,
            String resource,
            String voice,
            double playbackRate,
            double pitch,
            double volume,
            long expiresAt) {}

    /** Failure classification distinguishing permanent config/auth errors from retryable transport drops. */
    static final class StreamFailure extends Exception {
        final String code;
        final boolean permanent;

        StreamFailure(String code, boolean permanent) {
            super(code);
            this.code = code;
            this.permanent = permanent;
        }

        static StreamFailure permanent(String code) {
            return new StreamFailure(code, true);
        }

        static StreamFailure retryable(String code) {
            return new StreamFailure(code, false);
        }
    }

    /** Direct-stream TTS provider abstraction; Volcengine is the Phase 1 implementation. */
    interface TtsStreamProvider {
        String providerId();

        TtsTicket fetchTicket(HostLease lease, BooleanSupplier current) throws StreamFailure;

        void synthesizeNode(TtsTicket ticket, String text, BooleanSupplier current, int maxBytes,
                StreamSink sink, AtomicReference<Runnable> cancelHook) throws StreamFailure;
    }

    /** Phase 1 direct-stream provider backed by Volcengine bidirectional WebSocket TTS. */
    static final class VolcengineTtsStreamProvider implements TtsStreamProvider {
        @Override
        public String providerId() {
            return "volcengine";
        }

        @Override
        public TtsTicket fetchTicket(HostLease lease, BooleanSupplier current) throws StreamFailure {
            if (!current.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                throw StreamFailure.permanent("cancelled");
            }
            if (!(lease instanceof VolcengineSpeechTicket.Source)) {
                throw StreamFailure.retryable("speech_unavailable");
            }
            HostLease.RawResponse response;
            try {
                response = ((VolcengineSpeechTicket.Source) lease).requestSpeechTicket("tts");
            } catch (Exception error) {
                if (!current.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                    throw StreamFailure.permanent("cancelled");
                }
                throw StreamFailure.retryable("speech_unavailable");
            }
            if (!current.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                throw StreamFailure.permanent("cancelled");
            }
            if (response == null) throw StreamFailure.retryable("speech_unavailable");
            if (response.status == 400 || response.status == 401 || response.status == 403) {
                throw StreamFailure.permanent("speech_not_configured");
            }
            if (response.status == 404) return null;
            if (response.status < 200 || response.status >= 300
                    || response.data == null || response.data.length > VolcengineSpeechTicket.TICKET_LIMIT) {
                throw StreamFailure.retryable("speech_unavailable");
            }
            String mime = response.mime == null ? ""
                    : response.mime.split(";", 2)[0].trim().toLowerCase(java.util.Locale.ROOT);
            if ("text/html".equals(mime)) return null;
            if (!"application/json".equals(mime)) {
                throw StreamFailure.retryable("speech_unavailable");
            }
            try {
                Map<String, Object> body = VolcengineSpeechTicket.json(response.data);
                if ("host".equals(body.get("transport"))) return null;
                VolcengineSpeechTicket parsed = new VolcengineSpeechTicket(body, "/api/v3/tts/bidirection");
                String voice = VolcengineSpeechTicket.field(body, "voice", "[A-Za-z0-9_-]{1,200}", 200);
                long expiresAt = Math.round(VolcengineSpeechTicket.number(body.get("expiresAt"),
                        System.currentTimeMillis() + 5000.0, System.currentTimeMillis() + 360000.0));
                double playbackRate = optionalNumber(body.get("playbackRate"), 0.5, 2.0, 1.0);
                double pitch = optionalNumber(body.get("pitch"), 0.5, 2.0, 1.0);
                double volume = optionalNumber(body.get("volume"), 0.0, 1.0, 1.0);
                Object rawProvider = body.get("provider");
                String provider = rawProvider instanceof String && !((String) rawProvider).isEmpty()
                        ? (String) rawProvider : "volcengine";
                return new TtsTicket(provider, parsed.url, parsed.resource, voice, playbackRate, pitch, volume, expiresAt);
            } catch (VoiceRecognitionFailure error) {
                throw StreamFailure.retryable("speech_unavailable");
            }
        }

        @Override
        public void synthesizeNode(TtsTicket ticket, String text, BooleanSupplier current, int maxBytes,
                StreamSink sink, AtomicReference<Runnable> cancelHook) throws StreamFailure {
            VolcengineTTS operation = new VolcengineTTS();
            Runnable cancel = operation::cancel;
            if (cancelHook != null) cancelHook.set(cancel);
            try {
                operation.streamWithTicket(ticket, text, current, maxBytes, sink);
            } finally {
                if (cancelHook != null) cancelHook.compareAndSet(cancel, null);
                operation.cancel();
            }
        }

        private static double optionalNumber(Object value, double min, double max, double fallback) {
            if (!(value instanceof Number) || value instanceof Boolean) return fallback;
            double parsed = ((Number) value).doubleValue();
            if (!Double.isFinite(parsed) || parsed < min || parsed > max) return fallback;
            return parsed;
        }
    }

    interface Socket {
        void send(byte[] frame) throws IOException;
        byte[] receive() throws IOException, InterruptedException;
    }

    interface StreamSink {
        void onAudio(byte[] pcm) throws Exception;
        void onSubtitle(Map<String, Object> subtitle);
    }

    record StreamInfo(double pitch, double volume) {}
    record Result(byte[] wav, List<Map<String, Object>> subtitles) {}
    record Response(HostLease.RawResponse audio, List<Map<String, Object>> subtitles) {}

    interface StreamStart {
        void onStart(StreamInfo info) throws Exception;
    }

    boolean stream(HostLease lease, String text, BooleanSupplier current, StreamStart onStart, StreamSink sink) throws Exception {
        Map<String, Object> body = VolcengineSpeechTicket.request(lease, "tts");
        check(current);
        if (body == null) return false;
        VolcengineSpeechTicket ticket = new VolcengineSpeechTicket(body, "/api/v3/tts/bidirection");
        String voice = VolcengineSpeechTicket.field(body, "voice", "[A-Za-z0-9_-]{1,200}", 200);
        double speed = VolcengineSpeechTicket.number(body.get("speed"), 0.5, 2);
        double pitch = VolcengineSpeechTicket.number(body.get("pitch"), 0.5, 2);
        double volume = VolcengineSpeechTicket.number(body.get("volume"), 0, 1);
        onStart.onStart(new StreamInfo(pitch, volume));
        try {
            wire = RuntimeBridgeWebSocket.connect(ticket.url, Map.of(), 10000, VolcengineSpeechTicket.FRAME_LIMIT,
                new RuntimeBridgeWebSocket.Listener() {
                    @Override public void onOpen() {}
                    @Override public void onText(String value) { cancel(); }
                    @Override public void onBinary(byte[] data) {
                        if (!cancelled && (queuedBytes.addAndGet(data.length) > STREAM_AUDIO_LIMIT || !inbox.offer(data))) cancel();
                    }
                    @Override public void onClosed(int code, String reason, Throwable error) { inbox.offer(CLOSED); }
                }, true);
            RuntimeBridgeWebSocket connected = wire;
            synthesizeStream(text, voice, ticket.resource, speed, new Socket() {
                @Override public void send(byte[] frame) throws IOException { connected.sendBinary(frame); }
                @Override public byte[] receive() throws IOException, InterruptedException {
                    byte[] frame = inbox.poll(60, TimeUnit.SECONDS);
                    if (frame == null || frame == CLOSED) throw new IOException("speech connection ended");
                    queuedBytes.addAndGet(-frame.length);
                    return frame;
                }
            }, () -> !cancelled && current.getAsBoolean(), STREAM_AUDIO_LIMIT, sink);
            return true;
        } finally {
            cancel();
        }
    }

    /**
     * Streams a single text node using a pre-fetched direct ticket. Server synthesis rate is
     * always 1.0x (speech_rate = 0); playback speed is applied client-side via AudioTrack.
     */
    void streamWithTicket(TtsTicket ticket, String text, BooleanSupplier current, int maxBytes, StreamSink sink)
            throws StreamFailure {
        if (!current.getAsBoolean() || Thread.currentThread().isInterrupted()) {
            throw StreamFailure.permanent("cancelled");
        }
        int limit = Math.max(2, Math.min(maxBytes, 64 * 1024 * 1024));
        try {
            wire = RuntimeBridgeWebSocket.connect(ticket.url(), Map.of(), 10000, VolcengineSpeechTicket.FRAME_LIMIT,
                new RuntimeBridgeWebSocket.Listener() {
                    @Override public void onOpen() {}
                    @Override public void onText(String value) { cancel(); }
                    @Override public void onBinary(byte[] data) {
                        if (!cancelled && (queuedBytes.addAndGet(data.length) > STREAM_AUDIO_LIMIT || !inbox.offer(data))) {
                            cancel();
                        }
                    }
                    @Override public void onClosed(int code, String reason, Throwable error) { inbox.offer(CLOSED); }
                }, true);
            RuntimeBridgeWebSocket connected = wire;
            synthesizeStream(text, ticket.voice(), ticket.resource(), 1.0, new Socket() {
                @Override public void send(byte[] frame) throws IOException { connected.sendBinary(frame); }
                @Override public byte[] receive() throws IOException, InterruptedException {
                    byte[] frame = inbox.poll(60, TimeUnit.SECONDS);
                    if (frame == null || frame == CLOSED) throw new IOException("speech connection ended");
                    queuedBytes.addAndGet(-frame.length);
                    return frame;
                }
            }, () -> !cancelled && current.getAsBoolean(), limit, true, sink);
        } catch (VoiceRecognitionFailure error) {
            if ("cancelled".equals(error.code) || !current.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                throw StreamFailure.permanent("cancelled");
            }
            if ("speech_not_configured".equals(error.code)) {
                throw StreamFailure.permanent("speech_not_configured");
            }
            throw StreamFailure.retryable("speech_unavailable");
        } catch (Exception error) {
            if (!current.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                throw StreamFailure.permanent("cancelled");
            }
            String message = error.getMessage();
            if (message != null && (message.contains("401") || message.contains("403"))) {
                throw StreamFailure.permanent("speech_not_configured");
            }
            throw StreamFailure.retryable("speech_unavailable");
        } finally {
            cancel();
        }
    }

    Response read(HostLease lease, String text, BooleanSupplier current) throws Exception {
        ByteArrayOutputStream pcm = new ByteArrayOutputStream();
        List<Map<String, Object>> subtitles = new ArrayList<>();
        StreamInfo[] info = new StreamInfo[1];
        boolean handled = stream(lease, text, current, value -> info[0] = value, new StreamSink() {
            @Override public void onAudio(byte[] chunk) throws Exception {
                if (chunk.length > AUDIO_LIMIT - pcm.size()) throw VoiceRecognitionFailure.of("limit");
                pcm.writeBytes(chunk);
            }
            @Override public void onSubtitle(Map<String, Object> subtitle) {
                subtitles.add(subtitle);
            }
        });
        if (!handled) return null;
        return new Response(new HostLease.RawResponse(200, "audio/wav",
            VoiceRecognitionCore.Pcm.wav(pcm.toByteArray(), SAMPLE_RATE, AUDIO_LIMIT),
            Map.of("x-speech-pitch", Double.toString(info[0].pitch()), "x-speech-volume", Double.toString(info[0].volume()))), subtitles);
    }

    void cancel() {
        cancelled = true;
        inbox.clear();
        inbox.offer(CLOSED);
        RuntimeBridgeWebSocket connected = wire;
        if (connected != null) connected.abort();
    }

    static void synthesizeStream(String text, String voice, String resource, double speed, Socket socket, BooleanSupplier current, int limit, StreamSink sink) throws Exception {
        synthesizeStream(text, voice, resource, speed, socket, current, limit, false, sink);
    }

    static void synthesizeStream(String text, String voice, String resource, double speed, Socket socket, BooleanSupplier current, int limit, boolean allowEmpty, StreamSink sink) throws Exception {
        check(current);
        String session = java.util.UUID.randomUUID().toString();
        Map<String, Object> audio = new LinkedHashMap<>(Map.of("format", "pcm", "sample_rate", SAMPLE_RATE,
            "speech_rate", Math.round((speed - 1) * 100)));
        if (List.of("seed-tts-2.0", "seed-icl-2.0").contains(resource)) audio.put("enable_subtitle", true);
        Map<String, Object> params = new LinkedHashMap<>(Map.of("speaker", voice, "audio_params", audio));
        if (resource.equals("seed-tts-2.0") && voice.equals("zh_female_vv_uranus_bigtts")) {
            params.put("additions", TerminalProtocol.encode(Map.of("context_texts", List.of(
                "请用自然、温暖的对话语气朗读，根据文本内容表达恰当的情感，保持清晰自然的停顿与重音，避免夸张的播音腔。"))));
        }
        int totalBytes = 0;
        int subtitleCount = 0;
        int subtitleBytes = 0;
        int expected = 50;
        socket.send(frame(1, "", Map.of()));
        while (true) {
            Reply reply = decode(socket.receive());
            check(current);
            if (reply.event >= 100 && !session.equals(reply.id)) throw VolcengineSpeechTicket.failed();
            if (expected == 50 && reply.event == 50) {
                expected = 150;
                socket.send(request(100, session, params));
            } else if (expected == 150 && reply.event == 150) {
                expected = 152;
                params.put("text", text);
                socket.send(request(200, session, params));
                check(current);
                socket.send(frame(102, session, Map.of()));
            } else if (expected == 152 && reply.event == 352 && reply.type == 11) {
                if (reply.payload.length > limit - totalBytes) throw VoiceRecognitionFailure.of("limit");
                totalBytes += reply.payload.length;
                if (reply.payload.length > 0) sink.onAudio(reply.payload);
            } else if (expected == 152 && reply.event == 364) {
                if (subtitleCount < 1000 && reply.payload.length <= 512 * 1024 - subtitleBytes) {
                    try {
                        Map<?, ?> frame = VolcengineSpeechTicket.json(reply.payload);
                        if (frame.get("text") instanceof String caption && frame.get("words") instanceof List<?> words) {
                            List<Map<String, Object>> timings = new ArrayList<>();
                            for (Object item : words) {
                                if (item instanceof Map<?, ?> word && word.get("word") instanceof String value
                                        && word.get("startTime") instanceof Number start && word.get("endTime") instanceof Number end) {
                                    timings.add(Map.of("word", value, "startTime", start, "endTime", end));
                                }
                            }
                            subtitleCount++;
                            subtitleBytes += reply.payload.length;
                            sink.onSubtitle(Map.of("text", caption, "words", timings));
                        }
                    } catch (VoiceRecognitionFailure ignored) {
                        // Subtitle metadata is optional for playback.
                    }
                }
            } else if (expected == 152 && reply.event == 152) {
                Map<?, ?> result = VolcengineSpeechTicket.json(reply.payload);
                if (result.containsKey("status_code")) {
                    double status = VolcengineSpeechTicket.number(result.get("status_code"), 0, 20000000);
                    if (status != 0 && status != 20000000) throw VolcengineSpeechTicket.failed();
                }
                if ((!allowEmpty && totalBytes == 0) || totalBytes % 2 != 0) throw VolcengineSpeechTicket.failed();
                try { socket.send(frame(2, "", Map.of())); } catch (IOException ignored) {
                    // SessionFinished already completed synthesis.
                }
                check(current);
                return;
            } else if (!(reply.event == 350 || reply.event == 351)) {
                throw VolcengineSpeechTicket.failed();
            }
        }
    }

    static Result synthesize(String text, String voice, String resource, double speed, Socket socket, BooleanSupplier current) throws Exception {
        ByteArrayOutputStream pcm = new ByteArrayOutputStream();
        List<Map<String, Object>> subtitles = new ArrayList<>();
        synthesizeStream(text, voice, resource, speed, socket, current, AUDIO_LIMIT, new StreamSink() {
            @Override public void onAudio(byte[] chunk) {
                pcm.writeBytes(chunk);
            }
            @Override public void onSubtitle(Map<String, Object> subtitle) {
                subtitles.add(subtitle);
            }
        });
        return new Result(VoiceRecognitionCore.Pcm.wav(pcm.toByteArray(), SAMPLE_RATE, AUDIO_LIMIT), subtitles);
    }

    private static void check(BooleanSupplier current) throws VoiceRecognitionFailure {
        if (!current.getAsBoolean() || Thread.currentThread().isInterrupted()) throw VoiceRecognitionFailure.of("cancelled");
    }

    private static byte[] request(int event, String session, Map<String, Object> params) {
        return frame(event, session, Map.of("user", Map.of("uid", "yuri"), "namespace", "BidirectionalTTS", "event", event, "req_params", params));
    }

    private static byte[] frame(int event, String session, Map<String, ?> payload) {
        byte[] id = session.getBytes(StandardCharsets.UTF_8);
        byte[] json = TerminalProtocol.encode(payload).getBytes(StandardCharsets.UTF_8);
        ByteBuffer buffer = ByteBuffer.allocate(12 + json.length + (id.length == 0 ? 0 : 4 + id.length));
        buffer.put(new byte[] {0x11, 0x14, 0x10, 0}).putInt(event);
        if (id.length != 0) buffer.putInt(id.length).put(id);
        return buffer.putInt(json.length).put(json).array();
    }

    private static final class Reply {
        final int type, event;
        final String id;
        final byte[] payload;

        Reply(int type, int event, String id, byte[] payload) {
            this.type = type;
            this.event = event;
            this.id = id;
            this.payload = payload;
        }
    }

    private static Reply decode(byte[] frame) throws IOException, VoiceRecognitionFailure {
        if (frame.length < 16 || frame.length > VolcengineSpeechTicket.FRAME_LIMIT) throw VolcengineSpeechTicket.failed();
        int header = (frame[0] & 15) * 4, type = (frame[1] & 255) >> 4;
        int offset = header + ((frame[1] & 1) == 0 ? 0 : 4);
        if ((frame[0] & 240) != 16 || header < 4 || (type != 9 && type != 11) || (frame[1] & 4) == 0
                || offset + 12 > frame.length) throw VolcengineSpeechTicket.failed();
        ByteBuffer input = ByteBuffer.wrap(frame);
        input.position(offset);
        int event = input.getInt(), size = input.getInt();
        if (size < 0 || size > 256 || size > input.remaining() - 4) throw VolcengineSpeechTicket.failed();
        byte[] id = new byte[size];
        input.get(id);
        int length = input.getInt();
        if (length != input.remaining()) throw VolcengineSpeechTicket.failed();
        byte[] payload = new byte[length];
        input.get(payload);
        int compression = frame[2] & 15;
        if (compression == 1) payload = VolcengineASRStream.gunzip(payload);
        else if (compression != 0) throw VolcengineSpeechTicket.failed();
        return new Reply(type, event, new String(id, StandardCharsets.UTF_8), payload);
    }
}
