package com.yee94.yuri.nsh;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaPlayer;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Ported from SpeechPlaybackBridge in ios/SpeechPlaybackBridge.swift: one page lease, one native
 * player. data-only settings, browser provider through the system synthesizer, Host providers
 * through their existing TTS route.
 *
 * <p>Android has no AVAudioSession/AVAudioUnitVarispeed: {@link android.speech.tts.TextToSpeech}
 * replaces AVSpeechSynthesizer, {@link MediaPlayer} plus {@link android.media.PlaybackParams} (speed
 * and pitch together) replaces AVAudioPlayer/Varispeed, and the synthesizer exposes no per-utterance
 * volume, so {@code speechVolume} applies only to Host audio. {@code speech.awake} keeps the iOS
 * unsupported reply because no releasable app-wide idle-timer assertion exists.
 */
public final class SpeechPlaybackBridge {
    /** RuntimeBridge capability: authenticated POST of a text/plain TTS body. */
    public interface TextPost {
        HostLease.RawResponse postText(String path, String text) throws Exception;
    }

    private static final long PLAYBACK_TIMEOUT_MILLIS = 180_000;

    /** Data-only allowlist, ported from NativeSpeechSettings. */
    static final class Settings {
        static final List<String> PROVIDERS = List.of("browser", "local", "say", "openai", "openai-compatible", "volcengine");
        static final List<String> MODES = List.of("final", "sanitized", "raw", "summarized");

        final String provider;
        final String mode;
        final boolean visible;
        final double rate;
        final double pitch;
        final double volume;
        final String voice;

        private Settings(String provider, String mode, boolean visible, double rate, double pitch, double volume, String voice) {
            this.provider = provider;
            this.mode = mode;
            this.visible = visible;
            this.rate = rate;
            this.pitch = pitch;
            this.volume = volume;
            this.voice = voice;
        }

        static Settings parse(Map<String, Object> value) throws SpeechFailure {
            Object provider = value.get("voiceProvider");
            if (!(provider instanceof String) || !PROVIDERS.contains(provider)) throw SpeechFailure.of("invalid");
            Object mode = value.get("ttsInputMode");
            if (!(mode instanceof String) || !MODES.contains(mode)) throw SpeechFailure.of("invalid");
            if (!(value.get("showMessageTTSButtons") instanceof Boolean)) throw SpeechFailure.of("invalid");
            Object voice = value.get("browserVoice");
            if (voice != null && !(voice instanceof String)) throw SpeechFailure.of("invalid");
            return new Settings((String) provider, (String) mode, (Boolean) value.get("showMessageTTSButtons"),
                    number(value, "speechRate", 0.5, 2), number(value, "speechPitch", 0.5, 2),
                    number(value, "speechVolume", 0, 1), voice == null ? "" : (String) voice);
        }

        private static double number(Map<String, Object> value, String key, double minimum, double maximum) throws SpeechFailure {
            Object raw = value.get(key);
            if (!(raw instanceof Number) || raw instanceof Boolean) throw SpeechFailure.of("invalid");
            double number = ((Number) raw).doubleValue();
            if (Double.isNaN(number) || Double.isInfinite(number) || number < minimum || number > maximum) {
                throw SpeechFailure.of("invalid");
            }
            return number;
        }

        String route() {
            switch (provider) {
                case "browser": return null;
                case "local": return "/api/dictation/tts/speak";
                case "say": return "/api/tts/say/speak";
                default: return "/api/tts/speak";
            }
        }

        Map<String, Object> publicValue() {
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("provider", provider);
            value.put("mode", mode);
            value.put("visible", visible);
            return value;
        }
    }

    /** Ported from NativeSpeechSegment. */
    static final class Segment {
        final String text;
        final int revision;
        final String source;

        private Segment(String text, int revision, String source) {
            this.text = text;
            this.revision = revision;
            this.source = source;
        }

        static Segment parse(Object input, String owner, int revision) throws SpeechFailure {
            return parse(input, owner, revision, null);
        }

        static Segment parse(Object input, String owner, int revision, String provider) throws SpeechFailure {
            if (!(input instanceof Map)) throw SpeechFailure.of("invalid");
            Map<?, ?> value = (Map<?, ?>) input;
            if (!Set.of("owner", "revision", "text", "source").containsAll(value.keySet())) throw SpeechFailure.of("invalid");
            if (!owner.equals(value.get("owner")) || owner.isEmpty()) throw SpeechFailure.of("invalid");
            Long next = TerminalProtocol.integer(value.get("revision"));
            if (next == null || next <= revision) throw SpeechFailure.of("invalid");
            Object text = value.get("text");
            if (!(text instanceof String) || ((String) text).trim().isEmpty()
                    || ("volcengine".equals(provider) ? ((String) text).length() > 10_000 : TerminalCatalogStore.utf8((String) text) > 4096)) {
                throw SpeechFailure.of("invalid");
            }
            Object source = value.containsKey("source") ? value.get("source") : "manual";
            if (!(source instanceof String) || !Set.of("manual", "auto-read", "settings-preview").contains(source)) {
                throw SpeechFailure.of("invalid");
            }
            return new Segment((String) text, next.intValue(), (String) source);
        }

        void validatePlayback(boolean visible, boolean current, boolean foreground) throws SpeechFailure {
            if (!(visible || source.equals("auto-read") || source.equals("settings-preview")) || !current || !foreground) {
                throw SpeechFailure.of("invalid");
            }
        }
    }

    /** Ported from NativeSpeechAwakeRequest: the awake flag stays explicitly unsupported. */
    static final class AwakeRequest {
        final int revision;
        final boolean enabled;

        private AwakeRequest(int revision, boolean enabled) {
            this.revision = revision;
            this.enabled = enabled;
        }

        static AwakeRequest parse(Object input, String owner, int revision) throws SpeechFailure {
            if (!(input instanceof Map)) throw SpeechFailure.of("invalid");
            Map<?, ?> value = (Map<?, ?>) input;
            if (!value.keySet().equals(Set.of("owner", "revision", "enabled"))) throw SpeechFailure.of("invalid");
            if (!owner.equals(value.get("owner")) || owner.isEmpty()) throw SpeechFailure.of("invalid");
            Long next = TerminalProtocol.integer(value.get("revision"));
            if (next == null || next <= revision) throw SpeechFailure.of("invalid");
            Object enabled = value.get("enabled");
            if (!(enabled instanceof Boolean)) throw SpeechFailure.of("invalid");
            return new AwakeRequest(next.intValue(), (Boolean) enabled);
        }

        Map<String, Object> response(boolean current, boolean foreground) throws SpeechFailure {
            if (enabled && !(current && foreground)) throw SpeechFailure.of("invalid");
            // No releasable app-wide idle-timer assertion exists here either; report the gap and
            // never mutate another feature's screen-on request.
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("supported", false);
            value.put("enabled", false);
            return value;
        }
    }

    /** Ported from NativeSpeechAudio: the Host headers can only weaken, never invent, settings. */
    static final class Audio {
        final double pitch;
        final double volume;
        final byte[] bytes;

        Audio(HostLease.RawResponse response, Settings settings) throws SpeechFailure {
            if (response == null) throw SpeechFailure.of("audio");
            if (response.status < 200 || response.status >= 300) throw SpeechFailure.of("audio");
            if (response.mime == null || !response.mime.toLowerCase(Locale.ROOT).startsWith("audio/")) {
                throw SpeechFailure.of("audio");
            }
            if (response.data == null || response.data.length == 0 || response.data.length > 16 * 1024 * 1024) {
                throw SpeechFailure.of("audio");
            }
            // An absent header uses the exact settings value; a present one must parse and stay in
            // range, so a malformed or stronger Host value fails instead of inventing playback.
            pitch = header(response.header("x-speech-pitch"), settings.pitch, 0.5, 2);
            volume = header(response.header("x-speech-volume"), settings.volume, 0, 1);
            bytes = response.data;
        }

        private static double header(String value, double fallback, double minimum, double maximum) throws SpeechFailure {
            if (value == null) return fallback;
            double parsed;
            try {
                parsed = Double.parseDouble(value);
            } catch (NumberFormatException error) {
                throw SpeechFailure.of("audio");
            }
            if (Double.isNaN(parsed) || Double.isInfinite(parsed) || parsed < minimum || parsed > maximum) {
                throw SpeechFailure.of("audio");
            }
            return parsed;
        }
    }

    private final Activity activity;
    private final HostLeaseProvider leases;
    private final NshView view;
    private final ExecutorService io;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();
    private final AtomicInteger utterances = new AtomicInteger();
    private Settings settings;
    private String owner = "";
    private int revision;
    private int awakeRevision;
    private long preparing;
    private volatile boolean foreground = true;
    private volatile boolean destroyed;
    private TextToSpeech tts;
    private MediaPlayer player;
    private AudioTrack track;
    private File temporary;
    private CountDownLatch completion;
    private SpeechFailure completionFailure;
    private HostLease transportLease;
    private VolcengineTTS synthesis;
    private BroadcastReceiver noisy;

    public SpeechPlaybackBridge(Activity activity, HostLeaseProvider leases, NshView view) {
        this.activity = activity;
        this.leases = leases;
        this.view = view;
        this.io = Executors.newCachedThreadPool(daemon());
    }

    private static ThreadFactory daemon() {
        return runnable -> {
            Thread thread = new Thread(runnable, "yuri-speech");
            thread.setDaemon(true);
            return thread;
        };
    }

    public void install() {
        view.handle("speech.voices", (data, reply) -> dispatch(() -> SpeechVoiceCatalogPolicy.read(data, leases,
                () -> foreground, () -> {
                    TextToSpeech engine = ensureTts();
                    List<SpeechVoiceCatalogPolicy.Identity> voices = new ArrayList<>();
                    for (android.speech.tts.Voice voice : engine.getVoices()) {
                        voices.add(new SpeechVoiceCatalogPolicy.Identity(voice.getName(), voice.getName(),
                                voice.getLocale().toLanguageTag()));
                    }
                    return voices;
                }), reply));
        view.handle("speech.prepare", (data, reply) -> dispatch(() -> prepare(data), reply));
        view.handle("speech.segment", (data, reply) -> dispatch(() -> {
            segment(data);
            return null;
        }, reply));
        view.handle("speech.stop", (data, reply) -> dispatch(() -> {
            if (!(data instanceof Map)) return null;
            Map<?, ?> value = (Map<?, ?>) data;
            if (!value.keySet().equals(Set.of("owner", "revision"))) return null;
            Long next = TerminalProtocol.integer(value.get("revision"));
            synchronized (lock) {
                if (!owner.equals(value.get("owner")) || next == null || next < revision) return null;
                revision = next.intValue();
            }
            stop();
            return null;
        }, reply));
        view.handle("speech.release", (data, reply) -> dispatch(() -> {
            Object value = data instanceof Map ? ((Map<?, ?>) data).get("owner") : null;
            String current;
            synchronized (lock) {
                current = owner;
            }
            if (!current.isEmpty() && current.equals(value)) invalidate();
            return null;
        }, reply));
        view.handle("speech.awake", (data, reply) -> dispatch(() -> {
            AwakeRequest request;
            int currentRevision;
            String currentOwner;
            boolean current;
            synchronized (lock) {
                currentOwner = owner;
                currentRevision = awakeRevision;
            }
            request = AwakeRequest.parse(data, currentOwner, currentRevision);
            boolean hasSettings;
            boolean currentLease;
            synchronized (lock) {
                hasSettings = settings != null;
                currentLease = transportLease != null && transportLease.isCurrent();
            }
            current = hasSettings && currentLease;
            Map<String, Object> response = request.response(current, foreground);
            synchronized (lock) {
                awakeRevision = request.revision;
            }
            return response;
        }, reply));
        observeRouteLoss();
    }

    /** onResume/onPause: hidden or backgrounded speech never keeps playing. */
    public void setForeground(boolean active) {
        foreground = active;
        if (!active) invalidate();
    }

    public void invalidate() {
        String previous;
        synchronized (lock) {
            previous = owner;
            owner = "";
            preparing++;
            settings = null;
            transportLease = null;
            revision = 0;
            awakeRevision = 0;
        }
        stop();
        if (!previous.isEmpty()) {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("owner", previous);
            view.send("speech.invalidated", payload);
        }
    }

    /** Called from bridge shutdown. */
    public void release() {
        destroyed = true;
        invalidate();
        BroadcastReceiver receiver = noisy;
        noisy = null;
        if (receiver != null) {
            try {
                activity.unregisterReceiver(receiver);
            } catch (RuntimeException ignored) {
                // The activity may already be gone.
            }
        }
        TextToSpeech engine = tts;
        tts = null;
        if (engine != null) onMain(engine::shutdown);
        io.shutdownNow();
    }

    private Map<String, Object> prepare(Object data) throws SpeechFailure {
        if (!(data instanceof Map)) throw SpeechFailure.of("invalid");
        Map<?, ?> value = (Map<?, ?>) data;
        if (!value.keySet().equals(Set.of("owner"))) throw SpeechFailure.of("invalid");
        Object ownerValue = value.get("owner");
        if (!(ownerValue instanceof String) || ((String) ownerValue).isEmpty()
                || TerminalCatalogStore.utf8((String) ownerValue) > 128) {
            throw SpeechFailure.of("invalid");
        }
        invalidate();
        long ticket;
        synchronized (lock) {
            ticket = ++preparing;
        }
        HostLease captured;
        try {
            captured = leases.capture(null);
        } catch (Exception error) {
            throw SpeechFailure.of("unavailable");
        }
        if (captured == null) throw SpeechFailure.of("unavailable");
        HostLease.JsonResponse response;
        try {
            response = captured.json("/api/voice/settings", "GET", null).get(90, TimeUnit.SECONDS);
        } catch (Exception error) {
            // A read another owner took over, a retired lease or the background ended is a lost
            // race, not an unavailable Host: report it as the guard below does.
            boolean stale;
            synchronized (lock) {
                stale = preparing != ticket;
            }
            if (stale || !captured.isCurrent() || !foreground) throw SpeechFailure.of("cancelled");
            throw SpeechFailure.of("unavailable");
        }
        boolean current;
        synchronized (lock) {
            current = preparing == ticket;
        }
        if (!current || !captured.isCurrent() || !foreground) throw SpeechFailure.of("cancelled");
        if (response.status < 200 || response.status >= 300) throw SpeechFailure.of("unavailable");
        Settings parsed = Settings.parse(TerminalTransport.map(response.body));
        synchronized (lock) {
            this.owner = (String) ownerValue;
            this.transportLease = captured;
            this.settings = parsed;
            this.preparing = 0;
        }
        captured.onRetire(() -> {
            VolcengineTTS operation;
            synchronized (lock) { operation = transportLease == captured ? synthesis : null; }
            if (operation != null) operation.cancel();
        });
        return parsed.publicValue();
    }

    private void segment(Object data) throws SpeechFailure {
        String capturedOwner;
        int currentRevision;
        Settings currentSettings;
        HostLease transport;
        synchronized (lock) {
            capturedOwner = owner;
            currentRevision = revision;
            currentSettings = settings;
            transport = transportLease;
        }
        if (currentSettings == null || transport == null) throw SpeechFailure.of("invalid");
        Segment segment = Segment.parse(data, capturedOwner, currentRevision, currentSettings.provider);
        segment.validatePlayback(currentSettings.visible, transport.isCurrent(), foreground);
        stop();
        synchronized (lock) {
            revision = segment.revision;
        }
        final int next = segment.revision;
        final Settings capturedSettings = currentSettings;
        final HostLease capturedTransport = transport;
        Current current = () -> {
            synchronized (lock) {
                if (!owner.equals(capturedOwner) || revision != next) return false;
            }
            return capturedTransport.isCurrent() && foreground;
        };
        try {
            byte[] bytes = null;
            Audio audio = null;
            List<Map<String, Object>> subtitles = List.of();
            String route = capturedSettings.route();
            if (route != null) {
                if (!(transport instanceof TextPost)) throw SpeechFailure.of("unavailable");
                if (capturedSettings.provider.equals("volcengine")) {
                    boolean streamed = playVolcengineStream(capturedTransport, segment.text, capturedOwner, next, current);
                    if (streamed) {
                        if (!current.get()) throw SpeechFailure.of("cancelled");
                        return;
                    }
                }
                HostLease.RawResponse response = null;
                try {
                    if (!current.get()) throw SpeechFailure.of("cancelled");
                    response = ((TextPost) transport).postText(route, segment.text);
                } catch (Exception error) {
                    throw SpeechFailure.of(current.get() ? "audio" : "cancelled");
                }
                if (!current.get()) throw SpeechFailure.of("cancelled");
                audio = new Audio(response, capturedSettings);
                bytes = audio.bytes;
            }
            if (!current.get()) throw SpeechFailure.of("cancelled");
            if (bytes != null) {
                play(bytes, audio, subtitles, capturedSettings.provider.equals("volcengine"), capturedOwner, next, current);
            } else {
                speak(segment.text, capturedSettings, capturedOwner, next, current);
            }
            if (!current.get()) throw SpeechFailure.of("cancelled");
        } catch (SpeechFailure failure) {
            if (current.get()) stop();
            if (failure.unavailable()) throw failure;
            throw failure.code.equals("cancelled") ? failure : SpeechFailure.of("audio");
        }
    }

    /**
     * Streams Volcengine 24 kHz mono PCM16LE straight into an AudioTrack once 400 ms is buffered,
     * keeping socket receive decoupled from audio write so subtitles arrive ahead of playback.
     */
    private boolean playVolcengineStream(HostLease transport, String text, String capturedOwner, int next, Current current) throws SpeechFailure {
        final byte[] EOF = new byte[0];
        VolcengineTTS operation = new VolcengineTTS();
        synchronized (lock) {
            if (!current.get()) throw SpeechFailure.of("cancelled");
            synthesis = operation;
        }
        ArrayBlockingQueue<byte[]> pcmQueue = new ArrayBlockingQueue<>(8192);
        AtomicInteger queuedBytes = new AtomicInteger();
        AtomicBoolean started = new AtomicBoolean();
        AtomicBoolean receiveEnded = new AtomicBoolean();
        AtomicReference<Throwable> streamFailure = new AtomicReference<>();
        AtomicReference<VolcengineTTS.StreamInfo> streamInfo = new AtomicReference<>();
        List<Map<String, Object>> queuedSubtitles = new ArrayList<>();
        CountDownLatch startedLatch = new CountDownLatch(1);
        CountDownLatch readyToPlay = new CountDownLatch(1);
        AtomicReference<AudioTrack> createdTrack = new AtomicReference<>();
        AtomicLong totalWrittenFrames = new AtomicLong();
        Future<?> playbackTask = null;
        try {
            playbackTask = io.submit(() -> {
                AudioTrack local = null;
                try {
                    if (!readyToPlay.await(30, TimeUnit.SECONDS)) return;
                    VolcengineTTS.StreamInfo info = streamInfo.get();
                    if (info == null || !current.get()) return;
                    double playbackRate = Math.pow(2.0, info.pitch() - 1.0);
                    int targetSampleRate = Math.max(8000, Math.min(96000, (int) Math.round(VolcengineTTS.SAMPLE_RATE * playbackRate)));
                    int minBuffer = AudioTrack.getMinBufferSize(targetSampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
                    int bufferBytes = Math.max(Math.max(minBuffer, 4096), 48000);
                    local = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build())
                        .setAudioFormat(new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(targetSampleRate)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .build())
                        .setBufferSizeInBytes(bufferBytes)
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build();
                    local.setVolume((float) info.volume());
                    createdTrack.set(local);
                    synchronized (lock) {
                        if (!current.get()) {
                            local.release();
                            return;
                        }
                        track = local;
                    }
                    int startupBytes = Math.max(2, ((int) Math.round(0.4 * playbackRate * 48000.0)) & ~1);
                    ByteArrayOutputStream prebuffer = new ByteArrayOutputStream();
                    int carry = -1;
                    long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(720_000L);
                    while (current.get() && System.nanoTime() < deadline) {
                        byte[] chunk = pcmQueue.poll(80, TimeUnit.MILLISECONDS);
                        if (chunk == null) {
                            if (started.get()) emitTrackPosition(local, capturedOwner, next);
                            if (streamFailure.get() != null) return;
                            continue;
                        }
                        if (chunk == EOF) break;
                        queuedBytes.addAndGet(-chunk.length);
                        byte[] aligned;
                        if (carry >= 0) {
                            aligned = new byte[chunk.length + 1];
                            aligned[0] = (byte) carry;
                            System.arraycopy(chunk, 0, aligned, 1, chunk.length);
                            carry = -1;
                        } else {
                            aligned = chunk;
                        }
                        int usable = aligned.length & ~1;
                        if (usable < aligned.length) carry = aligned[aligned.length - 1] & 0xff;
                        if (usable == 0) continue;
                        if (!started.get()) {
                            prebuffer.write(aligned, 0, usable);
                            if (prebuffer.size() < startupBytes) continue;
                            byte[] initial = prebuffer.toByteArray();
                            prebuffer.reset();
                            startTrackPlayback(local, capturedOwner, next, started, queuedSubtitles);
                            startedLatch.countDown();
                            writeTrackPcm(local, initial, initial.length, capturedOwner, next, current, totalWrittenFrames);
                        } else {
                            writeTrackPcm(local, aligned, usable, capturedOwner, next, current, totalWrittenFrames);
                        }
                    }
                    if (!current.get() || streamFailure.get() != null) return;
                    if (carry >= 0) { streamFailure.compareAndSet(null, SpeechFailure.of("audio")); return; }
                    if (prebuffer.size() > 0) {
                        byte[] tail = prebuffer.toByteArray();
                        prebuffer.reset();
                        if (!started.get()) {
                            startTrackPlayback(local, capturedOwner, next, started, queuedSubtitles);
                            startedLatch.countDown();
                        }
                        writeTrackPcm(local, tail, tail.length, capturedOwner, next, current, totalWrittenFrames);
                    }
                    if (!started.get()) {
                        streamFailure.compareAndSet(null, SpeechFailure.of("audio"));
                        return;
                    }
                    long targetFrames = totalWrittenFrames.get();
                    long drainDeadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(720_000L);
                    while (current.get() && streamFailure.get() == null && System.nanoTime() < drainDeadline) {
                        long played = local.getPlaybackHeadPosition() & 0xffffffffL;
                        emitTrackPosition(local, capturedOwner, next);
                        if (played >= targetFrames) break;
                        Thread.sleep(60);
                    }
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                } catch (Throwable error) {
                    streamFailure.compareAndSet(null, error);
                } finally {
                    startedLatch.countDown();
                    if (local != null) {
                        synchronized (lock) {
                            if (track == local) track = null;
                        }
                        try { local.stop(); } catch (RuntimeException ignored) {}
                        try { local.release(); } catch (RuntimeException ignored) {}
                    }
                }
            });

            boolean handled;
            try {
                handled = operation.stream(transport, text, () -> current.get() && streamFailure.get() == null, info -> {
                    streamInfo.set(info);
                    readyToPlay.countDown();
                }, new VolcengineTTS.StreamSink() {
                    @Override public void onAudio(byte[] pcm) throws Exception {
                        if (queuedBytes.addAndGet(pcm.length) > 24 * 1024 * 1024) {
                            throw VoiceRecognitionFailure.of("limit");
                        }
                        while (current.get() && streamFailure.get() == null) {
                            if (pcmQueue.offer(pcm, 100, TimeUnit.MILLISECONDS)) return;
                        }
                        throw VoiceRecognitionFailure.of("cancelled");
                    }

                    @Override public void onSubtitle(Map<String, Object> subtitle) {
                        if (!current.get()) return;
                        synchronized (queuedSubtitles) {
                            if (!started.get()) {
                                queuedSubtitles.add(subtitle);
                                return;
                            }
                        }
                        view.send("speech.subtitle", Map.of("owner", capturedOwner, "revision", (long) next, "subtitle", subtitle));
                    }
                });
            } catch (Exception error) {
                streamFailure.compareAndSet(null, error);
                readyToPlay.countDown();
                pcmQueue.offer(EOF);
                AudioTrack active = createdTrack.get();
                if (active != null) {
                    try { active.pause(); active.flush(); } catch (RuntimeException ignored) {}
                }
                throw SpeechFailure.of(current.get() ? "audio" : "cancelled");
            }
            if (!handled) {
                readyToPlay.countDown();
                pcmQueue.offer(EOF);
                return false;
            }
            receiveEnded.set(true);
            pcmQueue.offer(EOF);
            try {
                playbackTask.get(720, TimeUnit.SECONDS);
            } catch (Exception error) {
                throw SpeechFailure.of(current.get() ? "audio" : "cancelled");
            }
            if (!current.get()) throw SpeechFailure.of("cancelled");
            if (streamFailure.get() != null) throw SpeechFailure.of("audio");
            return true;
        } finally {
            readyToPlay.countDown();
            if (!receiveEnded.get()) pcmQueue.offer(EOF);
            if (playbackTask != null && !playbackTask.isDone()) playbackTask.cancel(true);
            synchronized (lock) {
                if (synthesis == operation) synthesis = null;
            }
            operation.cancel();
        }
    }

    private void startTrackPlayback(AudioTrack local, String capturedOwner, int next, AtomicBoolean started, List<Map<String, Object>> queuedSubtitles) {
        local.play();
        List<Map<String, Object>> initialSubtitles;
        synchronized (queuedSubtitles) {
            started.set(true);
            initialSubtitles = queuedSubtitles.isEmpty() ? List.of() : new ArrayList<>(queuedSubtitles);
            queuedSubtitles.clear();
        }
        Map<String, Object> event = new LinkedHashMap<>();
        event.put("owner", capturedOwner);
        event.put("revision", (long) next);
        if (!initialSubtitles.isEmpty()) event.put("subtitles", initialSubtitles);
        view.send("speech.playing", event);
    }

    private void writeTrackPcm(AudioTrack local, byte[] data, int length, String capturedOwner, int next, Current current, AtomicLong totalWrittenFrames) throws SpeechFailure {
        int offset = 0;
        long lastTick = 0;
        while (offset < length) {
            if (!current.get()) throw SpeechFailure.of("cancelled");
            int chunk = Math.min(length - offset, 4800);
            int written = local.write(data, offset, chunk, AudioTrack.WRITE_BLOCKING);
            if (written < 0) throw SpeechFailure.of("audio");
            offset += written;
            totalWrittenFrames.addAndGet(written / 2L);
            long now = System.nanoTime();
            if (now - lastTick >= 80_000_000L) {
                lastTick = now;
                emitTrackPosition(local, capturedOwner, next);
            }
        }
    }

    private void emitTrackPosition(AudioTrack local, String capturedOwner, int next) {
        try {
            if (local.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) return;
            long frames = local.getPlaybackHeadPosition() & 0xffffffffL;
            double seconds = frames / (double) VolcengineTTS.SAMPLE_RATE;
            view.send("speech.position", Map.of("owner", capturedOwner, "revision", (long) next, "position", seconds));
        } catch (IllegalStateException ignored) {
            // Track may have just been stopped or released.
        }
    }

    /** Host audio: MediaPlayer, with speed and pitch moved together like Web playbackRate. */
    private void play(byte[] bytes, Audio audio, List<Map<String, Object>> subtitles, boolean volcengine, String capturedOwner, int next, Current current) throws SpeechFailure {
        File file = new File(activity.getCacheDir(), "yuri-speech-" + UUID.randomUUID().toString() + ".audio");
        try (FileOutputStream output = new FileOutputStream(file)) {
            output.write(bytes);
            output.getFD().sync();
        } catch (IOException error) {
            throw SpeechFailure.of("audio");
        }
        synchronized (lock) {
            temporary = file;
            completion = new CountDownLatch(1);
            completionFailure = null;
        }
        MediaPlayer created = new MediaPlayer();
        synchronized (lock) {
            player = created;
        }
        created.setOnCompletionListener(ignored -> complete(null));
        created.setOnErrorListener((ignored, what, extra) -> {
            complete(SpeechFailure.of("audio"));
            return true;
        });
        try {
            created.setDataSource(file.getPath());
            created.setVolume((float) audio.volume, (float) audio.volume);
            created.prepare();
            if (audio.pitch != 1) {
                android.media.PlaybackParams params = created.getPlaybackParams();
                params.setSpeed((float) audio.pitch);
                params.setPitch((float) audio.pitch);
                created.setPlaybackParams(params);
            }
            created.start();
        } catch (IOException | RuntimeException error) {
            throw SpeechFailure.of("audio");
        }
        Map<String, Object> event = new LinkedHashMap<>();
        event.put("owner", capturedOwner);
        event.put("revision", (long) next);
        if (!subtitles.isEmpty()) event.put("subtitles", subtitles);
        view.send("speech.playing", event);
        Runnable position = subtitles.isEmpty() ? null : () -> {
            try {
                if (created.isPlaying()) view.send("speech.position", Map.of("owner", capturedOwner,
                    "revision", (long) next, "position", created.getCurrentPosition() / 1000.0));
            } catch (IllegalStateException ignored) {
                // Playback may have just retired on the main thread.
            }
        };
        await(current, volcengine ? 720_000L : PLAYBACK_TIMEOUT_MILLIS, position);
    }

    /** Browser provider: the device synthesizer, resolved by exact unique voice name. */
    private void speak(String text, Settings settings, String capturedOwner, int next, Current current) throws SpeechFailure {
        TextToSpeech engine = ensureTts();
        android.speech.tts.Voice voice = null;
        java.util.Set<android.speech.tts.Voice> voices = engine.getVoices();
        if (voices != null) {
            List<android.speech.tts.Voice> matches = new ArrayList<>();
            if (!settings.voice.isEmpty()) {
                for (android.speech.tts.Voice candidate : voices) {
                    if (candidate.getName().equals(settings.voice)) matches.add(candidate);
                }
                if (matches.size() != 1) throw SpeechFailure.of("unavailable");
                voice = matches.get(0);
            }
        } else if (!settings.voice.isEmpty()) {
            throw SpeechFailure.of("unavailable");
        }
        synchronized (lock) {
            completion = new CountDownLatch(1);
            completionFailure = null;
        }
        android.speech.tts.Voice selected = voice;
        try {
            engine.setSpeechRate((float) settings.rate);
            engine.setPitch((float) settings.pitch);
            if (selected != null) engine.setVoice(selected);
        } catch (RuntimeException error) {
            throw SpeechFailure.of("unavailable");
        }
        String utterance = "yuri-" + utterances.incrementAndGet();
        int result;
        try {
            result = engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, utterance);
        } catch (RuntimeException error) {
            throw SpeechFailure.of("unavailable");
        }
        if (result != TextToSpeech.SUCCESS) throw SpeechFailure.of("unavailable");
        Map<String, Object> event = new LinkedHashMap<>();
        event.put("owner", capturedOwner);
        event.put("revision", (long) next);
        view.send("speech.playing", event);
        await(current);
    }

    private TextToSpeech ensureTts() throws SpeechFailure {
        TextToSpeech existing = tts;
        if (existing != null) return existing;
        final CountDownLatch ready = new CountDownLatch(1);
        final int[] status = { TextToSpeech.ERROR };
        onMain(() -> {
            final TextToSpeech[] holder = new TextToSpeech[1];
            holder[0] = new TextToSpeech(activity, code -> {
                status[0] = code;
                if (code == TextToSpeech.SUCCESS) {
                    holder[0].setOnUtteranceProgressListener(new UtteranceProgressListener() {
                        @Override public void onStart(String utteranceId) {
                            // speech.playing is emitted by the caller that started playback.
                        }

                        @Override public void onDone(String utteranceId) {
                            complete(null);
                        }

                        @Override public void onError(String utteranceId) {
                            complete(SpeechFailure.of("audio"));
                        }

                        @Override public void onError(String utteranceId, int errorCode) {
                            complete(SpeechFailure.of("audio"));
                        }
                    });
                    tts = holder[0];
                }
                ready.countDown();
            });
        });
        try {
            if (!ready.await(10, TimeUnit.SECONDS)) throw SpeechFailure.of("unavailable");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw SpeechFailure.of("cancelled");
        }
        TextToSpeech engine = tts;
        if (status[0] != TextToSpeech.SUCCESS || engine == null) throw SpeechFailure.of("unavailable");
        return engine;
    }

    /** Waits for the current playback, bounded by the same 180 s watchdog as iOS. */
    private void await(Current current) throws SpeechFailure {
        await(current, PLAYBACK_TIMEOUT_MILLIS, null);
    }

    private void await(Current current, long timeoutMillis, Runnable position) throws SpeechFailure {
        CountDownLatch pending;
        synchronized (lock) {
            pending = completion;
        }
        if (pending == null) throw SpeechFailure.of("audio");
        boolean done;
        try {
            if (position == null) {
                done = pending.await(timeoutMillis, TimeUnit.MILLISECONDS);
            } else {
                long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis);
                done = pending.getCount() == 0;
                while (!done && current.get() && System.nanoTime() < deadline) {
                    position.run();
                    done = pending.await(80, TimeUnit.MILLISECONDS);
                }
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw SpeechFailure.of("cancelled");
        }
        SpeechFailure failure;
        synchronized (lock) {
            failure = completionFailure;
        }
        if (!current.get()) throw SpeechFailure.of("cancelled");
        if (!done) throw SpeechFailure.of("audio");
        if (failure != null) throw failure;
    }

    private void complete(SpeechFailure failure) {
        CountDownLatch pending;
        synchronized (lock) {
            if (failure != null && completionFailure == null) completionFailure = failure;
            pending = completion;
            completion = null;
        }
        if (pending != null) pending.countDown();
    }

    private void stop() {
        CountDownLatch pending;
        MediaPlayer playing;
        AudioTrack streamingTrack;
        File file;
        TextToSpeech engine;
        VolcengineTTS operation;
        synchronized (lock) {
            operation = synthesis;
            synthesis = null;
            pending = completion;
            completion = null;
            completionFailure = null;
            playing = player;
            player = null;
            streamingTrack = track;
            track = null;
            file = temporary;
            temporary = null;
            engine = tts;
        }
        if (operation != null) operation.cancel();
        if (streamingTrack != null) {
            try { streamingTrack.pause(); } catch (RuntimeException ignored) {}
            try { streamingTrack.flush(); } catch (RuntimeException ignored) {}
            try { streamingTrack.stop(); } catch (RuntimeException ignored) {}
        }
        onMain(() -> {
            if (engine != null) {
                try {
                    engine.stop();
                } catch (RuntimeException ignored) {
                    // The engine may already be gone.
                }
            }
            if (playing != null) {
                try {
                    playing.stop();
                } catch (RuntimeException ignored) {
                    // Stop is best effort; release follows.
                }
                try {
                    playing.release();
                } catch (RuntimeException ignored) {
                    // The player may already be released.
                }
            }
        });
        if (file != null && file.exists() && !file.delete()) file.deleteOnExit();
        if (pending != null) pending.countDown();
    }

    private void observeRouteLoss() {
        if (destroyed) return;
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) {
                // A route addition need not stop playback; unplugging headphones must.
                if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) invalidate();
            }
        };
        try {
            activity.registerReceiver(receiver, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
            noisy = receiver;
        } catch (RuntimeException error) {
            noisy = null;
        }
    }

    private void onMain(Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action.run();
            return;
        }
        CountDownLatch latch = new CountDownLatch(1);
        main.post(() -> {
            try {
                action.run();
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(5, TimeUnit.SECONDS);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        }
    }

    private void dispatch(Call call, NshHostReply reply) {
        try {
            io.execute(() -> {
                try {
                    reply.resolve(call.run());
                } catch (SpeechFailure failure) {
                    reply.reject(failure.code);
                } catch (RuntimeException error) {
                    reply.reject("audio");
                }
            });
        } catch (java.util.concurrent.RejectedExecutionException error) {
            reply.reject("unavailable");
        }
    }

    private interface Call {
        Object run() throws SpeechFailure;
    }

    /** Playback fence: the captured page lease, revision and foreground admission. */
    private interface Current {
        boolean get();
    }
}
