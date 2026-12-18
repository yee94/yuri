package com.yee94.yuri.nsh;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.GZIPOutputStream;

/** Settings/segment/awake parity with SpeechPlaybackBridge.swift value types. */
public final class SpeechPayloadTest {
    public static void main(String[] args) throws Exception {
        settings();
        segments();
        awake();
        audioHeaders();
        directSpeech();
        System.out.println("SpeechPayloadTest OK");
    }

    private static void directSpeech() throws Exception {
        Map<String, Object> ticket = new LinkedHashMap<>(Map.of("transport", "volcengine-direct", "appId", "fixture",
            "resourceId", "seed-tts-2.0", "token", "test.ticket.signature", "expiresAt", System.currentTimeMillis() + 60000));
        VolcengineSpeechTicket parsed = new VolcengineSpeechTicket(ticket, "/api/v3/tts/bidirection");
        Check.isTrue(parsed.url.startsWith("wss://openspeech.bytedance.com/api/v3/tts/bidirection?"), "fixed provider origin");
        ticket.put("expiresAt", 1);
        Check.failure("transport", () -> new VolcengineSpeechTicket(ticket, "/api/v3/tts/bidirection"), "expired ticket");

        byte[] pcm = {1, 0, 2, 0};
        byte[] text = "{\"result\":{\"text\":\"recognized\"}}".getBytes(StandardCharsets.UTF_8);
        byte[] compressed = gzip(text);
        byte[] asr = ByteBuffer.allocate(12 + compressed.length).put(new byte[] {0x11, (byte) 0x93, 0x11, 0}).putInt(-2)
            .putInt(compressed.length).put(compressed).array();
        VolcengineASRStream.Reply result = VolcengineASRStream.decode(asr);
        Check.equal("recognized", result.text, "ASR provider transcript");
        Check.isTrue(result.finalFrame, "ASR provider final");
        Check.equal((byte) 0x22, VolcengineASRStream.frame(new byte[0], true, true)[1], "ASR final send");

        class FixtureSocket implements VolcengineTTS.Socket {
            final ArrayDeque<byte[]> replies = new ArrayDeque<>();
            final List<Integer> events = new ArrayList<>();
            String id;
            @Override public void send(byte[] frame) {
                ByteBuffer input = ByteBuffer.wrap(frame);
                int event = input.getInt(4);
                events.add(event);
                input.position(8);
                if (event == 1) replies.add(reply(50, "", false, new byte[0]));
                if (event == 100) {
                    byte[] session = new byte[input.getInt()];
                    input.get(session);
                    id = new String(session, StandardCharsets.UTF_8);
                    replies.add(reply(150, id, false, new byte[0]));
                }
                if (event == 200) {
                    String payload = new String(frame, StandardCharsets.UTF_8);
                    Check.isTrue(payload.contains("fixture text") && payload.contains("\"speech_rate\":25"), "text and rate sent to provider");
                }
                if (event == 102) {
                    try { replies.add(reply(352, id, true, gzip(pcm))); }
                    catch (java.io.IOException error) { throw new AssertionError(error); }
                    replies.add(reply(364, id, false, "{\"text\":\"fixture text\",\"words\":[{\"word\":\"fixture\",\"startTime\":0.1,\"endTime\":0.3}]}".getBytes(StandardCharsets.UTF_8)));
                    replies.add(reply(152, id, false, "{}".getBytes(StandardCharsets.UTF_8)));
                }
            }
            @Override public byte[] receive() { return replies.remove(); }
        }
        FixtureSocket socket = new FixtureSocket();
        VolcengineTTS.Result synthesis = VolcengineTTS.synthesize("fixture text", "fixture_voice", "seed-tts-2.0", 1.25, socket, () -> true);
        byte[] wav = synthesis.wav();
        Check.equal(1, synthesis.subtitles().size(), "TTS subtitle frame count");
        Check.equal("fixture text", synthesis.subtitles().get(0).get("text"), "TTS subtitle text");
        Check.equal(List.of(1, 100, 200, 102, 2), socket.events, "TTS provider event sequence");
        Check.equal(24000, ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN).getInt(24), "TTS PCM sample rate");
        Check.isTrue(java.util.Arrays.equals(pcm, java.util.Arrays.copyOfRange(wav, 44, wav.length)), "TTS gzipped PCM plays intact");
        FixtureSocket streamSocket = new FixtureSocket();
        List<byte[]> streamedAudio = new ArrayList<>();
        List<Map<String, Object>> streamedSubtitles = new ArrayList<>();
        VolcengineTTS.synthesizeStream("fixture text", "fixture_voice", "seed-tts-2.0", 1.25, streamSocket, () -> true, VolcengineTTS.STREAM_AUDIO_LIMIT, new VolcengineTTS.StreamSink() {
            @Override public void onAudio(byte[] chunk) { streamedAudio.add(chunk); }
            @Override public void onSubtitle(Map<String, Object> subtitle) { streamedSubtitles.add(subtitle); }
        });
        Check.equal(1, streamedAudio.size(), "TTS streaming audio chunk count");
        Check.isTrue(java.util.Arrays.equals(pcm, streamedAudio.get(0)), "TTS streaming audio chunk intact");
        Check.equal(1, streamedSubtitles.size(), "TTS streaming subtitle count");
        Check.equal("fixture text", streamedSubtitles.get(0).get("text"), "TTS streaming subtitle text");
        FixtureSocket cancelled = new FixtureSocket();
        Check.failure("cancelled", () -> VolcengineTTS.synthesize("fixture text", "fixture_voice", "seed-tts-2.0", 1, cancelled,
            () -> cancelled.events.isEmpty()), "retired operation stops before text");
        Check.equal(List.of(1), cancelled.events, "retired operation sent no text");

        Check.isTrue(!SpeechPlaybackBridge.hasSpeakableContent("---"), "divider has no speakable content");
        Check.isTrue(!SpeechPlaybackBridge.hasSpeakableContent("  ===  "), "equals divider has no speakable content");
        Check.isTrue(SpeechPlaybackBridge.hasSpeakableContent("第一段"), "Chinese text is speakable");
        Check.isTrue(SpeechPlaybackBridge.hasSpeakableContent("123"), "numeric text is speakable");

        class EmptySuccessSocket implements VolcengineTTS.Socket {
            final ArrayDeque<byte[]> replies = new ArrayDeque<>();
            String id;
            @Override public void send(byte[] frame) {
                ByteBuffer input = ByteBuffer.wrap(frame);
                int event = input.getInt(4);
                input.position(8);
                if (event == 1) replies.add(reply(50, "", false, new byte[0]));
                if (event == 100) {
                    byte[] session = new byte[input.getInt()];
                    input.get(session);
                    id = new String(session, StandardCharsets.UTF_8);
                    replies.add(reply(150, id, false, new byte[0]));
                }
                if (event == 102) {
                    replies.add(reply(152, id, false, "{\"status_code\":20000000}".getBytes(StandardCharsets.UTF_8)));
                }
            }
            @Override public byte[] receive() { return replies.remove(); }
        }
        VolcengineTTS.synthesizeStream("---", "fixture_voice", "seed-tts-2.0", 1.0, new EmptySuccessSocket(), () -> true,
            VolcengineTTS.STREAM_AUDIO_LIMIT, true, new VolcengineTTS.StreamSink() {
                @Override public void onAudio(byte[] chunk) { throw new AssertionError("unexpected audio"); }
                @Override public void onSubtitle(Map<String, Object> subtitle) { throw new AssertionError("unexpected subtitle"); }
            });
        Check.failure("transport", () -> VolcengineTTS.synthesizeStream("---", "fixture_voice", "seed-tts-2.0", 1.0,
            new EmptySuccessSocket(), () -> true, VolcengineTTS.STREAM_AUDIO_LIMIT, false, new VolcengineTTS.StreamSink() {
                @Override public void onAudio(byte[] chunk) {}
                @Override public void onSubtitle(Map<String, Object> subtitle) {}
            }), "single-shot synthesis still rejects empty audio");
    }

    private static byte[] reply(int event, String session, boolean gzip, byte[] payload) {
        byte[] id = session.getBytes(StandardCharsets.UTF_8);
        return ByteBuffer.allocate(16 + id.length + payload.length)
            .put(new byte[] {0x11, (byte) (event == 352 ? 0xb4 : 0x94), (byte) (gzip ? 1 : 0), 0})
            .putInt(event).putInt(id.length).put(id).putInt(payload.length).put(payload).array();
    }

    private static byte[] gzip(byte[] bytes) throws java.io.IOException {
        ByteArrayOutputStream encoded = new ByteArrayOutputStream();
        try (GZIPOutputStream compressor = new GZIPOutputStream(encoded)) { compressor.write(bytes); }
        return encoded.toByteArray();
    }

    private static Map<String, Object> settingsBody() {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("voiceProvider", "local");
        value.put("ttsInputMode", "final");
        value.put("showMessageTTSButtons", true);
        value.put("speechRate", 1.0d);
        value.put("speechPitch", 1.0d);
        value.put("speechVolume", 1.0d);
        value.put("browserVoice", "en-us-x-sfg");
        return value;
    }

    private static void settings() throws Exception {
        SpeechPlaybackBridge.Settings parsed = SpeechPlaybackBridge.Settings.parse(settingsBody());
        Check.equal("local", parsed.provider, "provider");
        Check.equal("/api/dictation/tts/speak", parsed.route(), "local route");
        Check.equal("en-us-x-sfg", parsed.voice, "voice");
        Check.isTrue(parsed.visible, "visible");
        Map<String, Object> publicValue = parsed.publicValue();
        Check.equal(3, publicValue.size(), "public keys");

        Map<String, Object> browser = settingsBody();
        browser.put("voiceProvider", "browser");
        Check.nullValue(SpeechPlaybackBridge.Settings.parse(browser).route(), "browser route");
        Map<String, Object> say = settingsBody();
        say.put("voiceProvider", "say");
        Check.equal("/api/tts/say/speak", SpeechPlaybackBridge.Settings.parse(say).route(), "say route");
        Map<String, Object> openai = settingsBody();
        openai.put("voiceProvider", "volcengine");
        Check.equal("/api/tts/speak", SpeechPlaybackBridge.Settings.parse(openai).route(), "host route");

        Map<String, Object> unknown = settingsBody();
        unknown.put("voiceProvider", "cloud");
        Check.failure("invalid", () -> SpeechPlaybackBridge.Settings.parse(unknown), "unknown provider");
        Map<String, Object> mode = settingsBody();
        mode.put("ttsInputMode", "speech");
        Check.failure("invalid", () -> SpeechPlaybackBridge.Settings.parse(mode), "unknown mode");
        Map<String, Object> flag = settingsBody();
        flag.put("showMessageTTSButtons", "true");
        Check.failure("invalid", () -> SpeechPlaybackBridge.Settings.parse(flag), "boolean flag");
        Map<String, Object> rate = settingsBody();
        rate.put("speechRate", 2.5d);
        Check.failure("invalid", () -> SpeechPlaybackBridge.Settings.parse(rate), "rate bound");
        Map<String, Object> volume = settingsBody();
        volume.put("speechVolume", -1d);
        Check.failure("invalid", () -> SpeechPlaybackBridge.Settings.parse(volume), "volume bound");
        Map<String, Object> missing = settingsBody();
        missing.remove("speechPitch");
        Check.failure("invalid", () -> SpeechPlaybackBridge.Settings.parse(missing), "missing number");
    }

    private static Map<String, Object> segmentBody(int revision, String source) {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("owner", "chat-speech-1");
        value.put("revision", (long) revision);
        value.put("text", "Read this out loud");
        if (source != null) value.put("source", source);
        return value;
    }

    private static void segments() throws Exception {
        SpeechPlaybackBridge.Segment manual = SpeechPlaybackBridge.Segment.parse(segmentBody(2, null), "chat-speech-1", 1);
        Check.equal(2, manual.revision, "revision");
        Check.equal("manual", manual.source, "default source");
        manual.validatePlayback(true, true, true);
        Check.failure("invalid", () -> manual.validatePlayback(false, true, true), "hidden manual segment");

        SpeechPlaybackBridge.Segment automatic = SpeechPlaybackBridge.Segment.parse(
                segmentBody(3, "auto-read"), "chat-speech-1", 2);
        automatic.validatePlayback(false, true, true);

        SpeechPlaybackBridge.Segment preview = SpeechPlaybackBridge.Segment.parse(
                segmentBody(4, "settings-preview"), "chat-speech-1", 3);
        preview.validatePlayback(false, true, true);

        Check.failure("invalid", () -> SpeechPlaybackBridge.Segment.parse(segmentBody(1, null), "chat-speech-1", 1),
                "revision must advance");
        Check.failure("invalid", () -> SpeechPlaybackBridge.Segment.parse(segmentBody(2, null), "other", 1), "owner fence");
        Check.failure("invalid", () -> SpeechPlaybackBridge.Segment.parse(segmentBody(2, "stream"), "chat-speech-1", 1),
                "unknown source");
        Map<String, Object> blank = segmentBody(2, null);
        blank.put("text", "   ");
        Check.failure("invalid", () -> SpeechPlaybackBridge.Segment.parse(blank, "chat-speech-1", 1), "blank text");
        Map<String, Object> extra = segmentBody(2, null);
        extra.put("provider", "x");
        Check.failure("invalid", () -> SpeechPlaybackBridge.Segment.parse(extra, "chat-speech-1", 1), "extra key");
    }

    /** Host audio headers may narrow the settings values but never invent a stronger one. */
    private static void audioHeaders() throws Exception {
        Map<String, Object> body = settingsBody();
        body.put("speechPitch", 1.5d);
        body.put("speechVolume", 0.4d);
        SpeechPlaybackBridge.Settings settings = SpeechPlaybackBridge.Settings.parse(body);
        byte[] audio = { 1, 2, 3 };

        SpeechPlaybackBridge.Audio plain = new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(200, "audio/mpeg", audio), settings);
        Check.equal(1.5d, plain.pitch, "absent pitch header uses settings");
        Check.equal(0.4d, plain.volume, "absent volume header uses settings");

        SpeechPlaybackBridge.Audio narrowed = new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(200, "audio/mpeg", audio,
                        Map.of("x-speech-pitch", "0.8", "x-speech-volume", "1")), settings);
        Check.equal(0.8d, narrowed.pitch, "header pitch wins");
        Check.equal(1d, narrowed.volume, "header volume wins");

        Check.failure("audio", () -> new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(200, "audio/mpeg", audio, Map.of("x-speech-pitch", "3")), settings),
                "pitch above range");
        Check.failure("audio", () -> new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(200, "audio/mpeg", audio, Map.of("x-speech-pitch", "0.1")), settings),
                "pitch below range");
        Check.failure("audio", () -> new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(200, "audio/mpeg", audio, Map.of("x-speech-pitch", "loud")), settings),
                "pitch must parse");
        Check.failure("audio", () -> new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(200, "audio/mpeg", audio, Map.of("x-speech-volume", "-0.1")), settings),
                "volume below range");
        Check.failure("audio", () -> new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(500, "audio/mpeg", audio), settings), "status");
        Check.failure("audio", () -> new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(200, "application/json", audio), settings), "mime");
        Check.failure("audio", () -> new SpeechPlaybackBridge.Audio(
                new HostLease.RawResponse(200, "audio/mpeg", new byte[0]), settings), "empty audio");
    }

    private static void awake() throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("owner", "chat-speech-1");
        body.put("revision", 1L);
        body.put("enabled", true);
        SpeechPlaybackBridge.AwakeRequest request = SpeechPlaybackBridge.AwakeRequest.parse(body, "chat-speech-1", 0);
        Map<String, Object> response = request.response(true, true);
        Check.equal(false, response.get("supported"), "awake stays unsupported");
        Check.equal(false, response.get("enabled"), "awake never enabled");
        Check.failure("invalid", () -> request.response(false, true), "awake requires a live page");
        Check.failure("invalid", () -> request.response(true, false), "awake requires foreground");

        body.put("revision", 1L);
        Check.failure("invalid", () -> SpeechPlaybackBridge.AwakeRequest.parse(body, "chat-speech-1", 1),
                "revision must advance");
        body.put("enabled", "yes");
        Check.failure("invalid", () -> SpeechPlaybackBridge.AwakeRequest.parse(body, "chat-speech-1", 0),
                "enabled must be boolean");
    }
}
