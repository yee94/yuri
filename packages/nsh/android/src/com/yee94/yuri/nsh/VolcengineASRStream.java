package com.yee94.yuri.nsh;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPInputStream;

/** Native counterpart to WebView's direct PCM16 speech stream. */
final class VolcengineASRStream implements VoiceRecognitionCore.RecognitionStream {
    private static final int MAX_FRAME = VolcengineSpeechTicket.FRAME_LIMIT;
    private static final byte[] CLOSED = new byte[0];
    private final ArrayBlockingQueue<byte[]> inbox = new ArrayBlockingQueue<>(32);
    private final VoiceRecognitionCore.Stream.Current current;
    private final VoiceRecognitionCore.Stream.Partial partial;
    private final String url;
    private final String context;
    private volatile RuntimeBridgeWebSocket socket;
    private volatile boolean closed, finishing;
    private volatile VoiceRecognitionFailure failure;
    private final java.util.concurrent.CompletableFuture<String> result = new java.util.concurrent.CompletableFuture<>();

    VolcengineASRStream(Map<String, Object> ticket, VoiceRecognitionCore.Stream.Current current, VoiceRecognitionCore.Stream.Partial partial) throws VoiceRecognitionFailure {
        this.current = current;
        this.partial = partial;
        url = new VolcengineSpeechTicket(ticket, "/api/v3/sauc/bigmodel_async").url;
        Object hint = ticket.getOrDefault("asrContext", "");
        if (!(hint instanceof String)
                || ((String) hint).length() > 2000 || ((String) hint).indexOf('\0') >= 0) throw failed();
        context = ((String) hint).trim();
    }

    @Override public void start() throws VoiceRecognitionFailure {
        try {
            socket = RuntimeBridgeWebSocket.connect(url, Map.of(), 10_000, MAX_FRAME, new RuntimeBridgeWebSocket.Listener() {
                @Override public void onOpen() {}
                @Override public void onText(String text) { fail(); }
                @Override public void onBinary(byte[] data) { if (!closed && !inbox.offer(data)) fail(); }
                @Override public void onClosed(int code, String reason, Throwable error) { inbox.offer(CLOSED); }
            }, true);
            check();
            Map<String, Object> request = new LinkedHashMap<>(Map.of("model_name", "bigmodel", "result_type", "full", "enable_itn", true,
                    "enable_punc", true, "enable_nonstream", true, "show_utterances", true));
            if (!context.isEmpty()) request.put("corpus", Map.of("context", TerminalProtocol.encode(Map.of("context_type", "dialog_ctx", "context_data", List.of(Map.of("text", context))))));
            byte[] json = TerminalProtocol.encode(Map.of("user", Map.of("uid", "yuri"), "audio", Map.of("format", "pcm", "codec", "raw", "rate", 16000, "bits", 16, "channel", 1), "request", request)).getBytes(StandardCharsets.UTF_8);
            send(frame(json, false, false));
            Thread reader = new Thread(this::read, "yuri-volcengine-asr");
            reader.setDaemon(true);
            reader.start();
        } catch (IOException error) { throw failed(); }
    }

    @Override public void append(byte[] bytes) throws VoiceRecognitionFailure {
        for (int offset = 0; offset < bytes.length; offset += VoiceRecognitionCore.CHUNK_BYTES) {
            send(frame(Arrays.copyOfRange(bytes, offset, Math.min(bytes.length, offset + VoiceRecognitionCore.CHUNK_BYTES)), true, false));
        }
    }

    @Override public String finish() throws VoiceRecognitionFailure {
        finishing = true;
        send(frame(CLOSED, true, true));
        try { return VoiceRecognitionRuntime.await(result, 30); }
        finally { cancel(); }
    }

    @Override public void cancel() {
        closed = true;
        inbox.clear();
        inbox.offer(CLOSED);
        result.completeExceptionally(VoiceRecognitionFailure.of("cancelled"));
        RuntimeBridgeWebSocket wire = socket;
        if (wire != null) wire.abort();
    }

    private void fail() { failure = failed(); cancel(); }
    private static VoiceRecognitionFailure failed() { return VoiceRecognitionFailure.of("transport"); }

    private void check() throws VoiceRecognitionFailure {
        if (failure != null) throw failure;
        if (closed || !current.get() || Thread.currentThread().isInterrupted()) throw VoiceRecognitionFailure.of("cancelled");
    }

    private void send(byte[] data) throws VoiceRecognitionFailure {
        check();
        try { socket.sendBinary(data); } catch (IOException error) { throw failed(); }
        check();
    }

    private void read() {
        String text = "";
        try {
            while (true) {
                check();
                byte[] data = inbox.poll(60, TimeUnit.SECONDS);
                check();
                if (data == null || data == CLOSED) throw failed();
                Reply reply = decode(data);
                if (reply.text != null) text = reply.text;
                if (reply.finalFrame) {
                    if (!finishing) throw failed();
                    result.complete(text);
                    return;
                }
                if (reply.text != null) partial.accept(text);
            }
        } catch (IOException | InterruptedException | RuntimeException | VoiceRecognitionFailure error) {
            result.completeExceptionally(failed());
            fail();
        }
    }

    static byte[] frame(byte[] bytes, boolean audio, boolean end) {
        return ByteBuffer.allocate(8 + bytes.length).put((byte) 0x11).put((byte) ((audio ? 0x20 : 0x10) | (end ? 2 : 0)))
                .put((byte) (audio ? 0 : 0x10)).put((byte) 0).putInt(bytes.length).put(bytes).array();
    }

    static final class Reply {
        final String text;
        final boolean finalFrame;
        Reply(String text, boolean finalFrame) { this.text = text; this.finalFrame = finalFrame; }
    }

    static Reply decode(byte[] bytes) throws IOException, VoiceRecognitionFailure {
        if (bytes.length < 8 || bytes.length > MAX_FRAME || (bytes[0] & 0xf0) != 0x10 || (bytes[1] & 0xf0) != 0x90) throw failed();
        int flags = bytes[1] & 15;
        int header = (bytes[0] & 15) * 4;
        int offset = header + ((flags & 1) == 0 ? 0 : 4) + ((flags & 4) == 0 ? 0 : 4);
        if (header < 4 || offset + 4 > bytes.length || ByteBuffer.wrap(bytes).getInt(offset) != bytes.length - offset - 4) throw failed();
        byte[] payload = Arrays.copyOfRange(bytes, offset + 4, bytes.length);
        int compression = bytes[2] & 15;
        if (compression == 1) payload = gunzip(payload);
        else if (compression != 0) throw failed();
        Map<?, ?> message = VolcengineSpeechTicket.json(payload);
        Object code = message.get("code"), raw = message.get("result");
        if (message.containsKey("code") && !List.of("0", "1000", "20000000").contains(String.valueOf(code))) throw failed();
        if (message.containsKey("result") && !(raw instanceof Map)) throw failed();
        Map<?, ?> result = raw == null ? Map.of() : (Map<?, ?>) raw;
        Object text = result.get("text");
        if (result.containsKey("text") && (!(text instanceof String) || ((String) text).getBytes(StandardCharsets.UTF_8).length > 65536)) throw failed();
        return new Reply((String) text, (flags & 2) != 0);
    }

    static byte[] gunzip(byte[] payload) throws IOException, VoiceRecognitionFailure {
        try (GZIPInputStream stream = new GZIPInputStream(new ByteArrayInputStream(payload)); ByteArrayOutputStream buffer = new ByteArrayOutputStream()) {
            byte[] chunk = new byte[8192];
            for (int count; (count = stream.read(chunk)) >= 0;) {
                if (buffer.size() + count > MAX_FRAME) throw failed();
                buffer.write(chunk, 0, count);
            }
            return buffer.toByteArray();
        }
    }
}
