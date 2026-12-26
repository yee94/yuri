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
import android.media.PlaybackParams;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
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

    /**
     * RuntimeBridge lease extension allowing active TTS media playback to survive
     * foreground/background transitions while still retiring on real Host changes.
     */
    interface BackgroundSpeechLease {
        boolean isSpeechHostCurrent();
        void onSpeechHostRetired(Runnable cleanup);
    }

    /** Callbacks delivered from YuriMediaPlaybackService (MediaSession, notification, audio focus). */
    interface MediaServiceHost {
        void onMediaPause();
        void onMediaResume();
        void onMediaStop();
        void onMediaSeekBy(double deltaSeconds);
        void onMediaSeekTo(double positionSeconds);
        void onMediaDuck(boolean ducked);
    }

    /** Immutable playback snapshot pushed to YuriMediaPlaybackService. */
    static final class MediaSnapshot {
        final boolean active;
        final boolean streaming;
        final String status;
        final String title;
        final String subtitle;
        final double position;
        final double buffered;
        final Double duration;
        final double rate;

        MediaSnapshot(boolean active, boolean streaming, String status, String title, String subtitle,
                double position, double buffered, Double duration, double rate) {
            this.active = active;
            this.streaming = streaming;
            this.status = status;
            this.title = title;
            this.subtitle = subtitle;
            this.position = position;
            this.buffered = buffered;
            this.duration = duration;
            this.rate = rate;
        }
    }

    /** Thin client boundary to YuriMediaPlaybackService so JVM unit tests stay decoupled from Service. */
    interface MediaServiceClient {
        void setHost(MediaServiceHost host);
        void update(Context context, MediaSnapshot snapshot);
        void stop(Context context);
    }

    private static final AtomicInteger FOREGROUND_INVALIDATION_DEPTH = new AtomicInteger();
    private static volatile MediaServiceClient cachedMediaService;
    private static volatile boolean mediaServiceLookedUp;

    static void beginForegroundInvalidation() {
        FOREGROUND_INVALIDATION_DEPTH.incrementAndGet();
    }

    static void endForegroundInvalidation() {
        FOREGROUND_INVALIDATION_DEPTH.updateAndGet(value -> Math.max(0, value - 1));
    }

    static void clearForegroundInvalidation() {
        FOREGROUND_INVALIDATION_DEPTH.set(0);
    }

    private static MediaServiceClient mediaService() {
        if (mediaServiceLookedUp) return cachedMediaService;
        mediaServiceLookedUp = true;
        try {
            Class<?> serviceClass = Class.forName("com.yee94.yuri.nsh.YuriMediaPlaybackService");
            Object instance = serviceClass.getDeclaredMethod("client").invoke(null);
            if (instance instanceof MediaServiceClient client) {
                cachedMediaService = client;
            }
        } catch (Throwable ignored) {
            // Standalone JVM unit tests omit Android Service classes.
        }
        return cachedMediaService;
    }

    private static final long PLAYBACK_TIMEOUT_MILLIS = 180_000;
    private static final long TICKET_RENEW_WINDOW_MS = 45_000L;
    private static final long[] NODE_RETRY_BACKOFF_MS = { 500L, 1500L, 3000L, 5000L, 8000L };
    private static final int MAX_TOTAL_NODE_ATTEMPTS = 12;
    private static final int MAX_NODES = 200;
    private static final int MAX_NODE_CHARS = 4_000;
    private static final int MAX_TOTAL_CHARS = 50_000;
    private static final int STARTUP_PREBUFFER_BYTES = 19_200; // 400 ms at 24 kHz mono PCM16LE
    private static final int WRITE_CHUNK_BYTES = 2_400;        // 50 ms at 24 kHz mono PCM16LE
    private static final int PREFETCH_FRONTIER_BYTES = 8 * VolcengineTTS.BYTES_PER_SECOND;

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

        /** Normalized prepare reply including persisted playback rate (0.5..2.0). */
        Map<String, Object> prepareValue() {
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("provider", normalizeProvider(provider));
            value.put("mode", mode);
            value.put("visible", visible);
            value.put("rate", rate);
            return value;
        }

        static String normalizeProvider(String provider) {
            return "volcengine";
        }

        static Settings parseForPrepare(Map<String, Object> value) throws SpeechFailure {
            if (value == null) throw SpeechFailure.of("invalid");
            Object rawProvider = value.get("voiceProvider");
            String provider = (rawProvider instanceof String && !((String) rawProvider).trim().isEmpty())
                    ? normalizeProvider(((String) rawProvider).trim()) : "volcengine";
            Object mode = value.get("ttsInputMode");
            String resolvedMode = (mode instanceof String && MODES.contains(mode)) ? (String) mode : "final";
            Object rawVisible = value.get("showMessageTTSButtons");
            if (!(rawVisible instanceof Boolean)) throw SpeechFailure.of("invalid");
            double rate = optionalNumber(value, "speechRate", 0.5, 2.0, 1.0);
            double pitch = optionalNumber(value, "speechPitch", 0.5, 2.0, 1.0);
            double volume = optionalNumber(value, "speechVolume", 0.0, 1.0, 1.0);
            Object voice = value.get("browserVoice");
            String resolvedVoice = voice instanceof String ? (String) voice : "";
            return new Settings(provider, resolvedMode, (Boolean) rawVisible, rate, pitch, volume, resolvedVoice);
        }

        private static double optionalNumber(Map<String, Object> value, String key, double minimum, double maximum, double fallback) {
            Object raw = value.get(key);
            if (!(raw instanceof Number) || raw instanceof Boolean) return fallback;
            double parsed = ((Number) raw).doubleValue();
            if (Double.isNaN(parsed) || Double.isInfinite(parsed)) return fallback;
            return Math.max(minimum, Math.min(maximum, parsed));
        }
    }

    /** Ported from NativeSpeechSegment. */
    static final class Segment {
        final String text;
        final int revision;
        final String source;
        final HostLease.Scope expectedHost;

        private Segment(String text, int revision, String source, HostLease.Scope expectedHost) {
            this.text = text;
            this.revision = revision;
            this.source = source;
            this.expectedHost = expectedHost;
        }

        static Segment parse(Object input, String owner, int revision) throws SpeechFailure {
            return parse(input, owner, revision, null);
        }

        static Segment parse(Object input, String owner, int revision, String provider) throws SpeechFailure {
            if (!(input instanceof Map)) throw SpeechFailure.of("invalid");
            Map<?, ?> value = (Map<?, ?>) input;
            if (!Set.of("owner", "revision", "text", "source", "expectedHost").containsAll(value.keySet())) {
                throw SpeechFailure.of("invalid");
            }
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
            HostLease.Scope expectedHost = parseExpectedHost(value.get("expectedHost"));
            return new Segment((String) text, next.intValue(), (String) source, expectedHost);
        }

        void validatePlayback(boolean visible, boolean current, boolean foreground) throws SpeechFailure {
            if (!(visible || source.equals("auto-read") || source.equals("settings-preview")) || !current || !foreground) {
                throw SpeechFailure.of("invalid");
            }
        }
    }

    /** Validated multi-node speech.play request. */
    static final class PlayRequest {
        final int revision;
        final List<String> nodes;
        final double rate;
        final String source;
        final String title;
        final String subtitle;
        final String messageID;
        final HostLease.Scope expectedHost;

        private PlayRequest(int revision, List<String> nodes, double rate, String source,
                String title, String subtitle, String messageID, HostLease.Scope expectedHost) {
            this.revision = revision;
            this.nodes = nodes;
            this.rate = rate;
            this.source = source;
            this.title = title;
            this.subtitle = subtitle;
            this.messageID = messageID;
            this.expectedHost = expectedHost;
        }

        static PlayRequest parse(Object input, String owner, int revision, double defaultRate) throws SpeechFailure {
            if (!(input instanceof Map)) throw SpeechFailure.of("invalid");
            Map<?, ?> value = (Map<?, ?>) input;
            if (!Set.of("owner", "revision", "nodes", "rate", "source", "title", "subtitle", "messageID", "expectedHost")
                    .containsAll(value.keySet())) {
                throw SpeechFailure.of("invalid");
            }
            if (!owner.equals(value.get("owner")) || owner.isEmpty()) throw SpeechFailure.of("invalid");
            Long next = TerminalProtocol.integer(value.get("revision"));
            if (next == null || next <= revision) throw SpeechFailure.of("invalid");
            Object rawNodes = value.get("nodes");
            if (!(rawNodes instanceof List<?> list) || list.isEmpty() || list.size() > MAX_NODES) {
                throw SpeechFailure.of("invalid");
            }
            List<String> nodes = new ArrayList<>(list.size());
            int totalChars = 0;
            for (Object item : list) {
                if (!(item instanceof String text)) throw SpeechFailure.of("invalid");
                if (text.trim().isEmpty() || text.length() > MAX_NODE_CHARS) throw SpeechFailure.of("invalid");
                totalChars += text.length();
                if (totalChars > MAX_TOTAL_CHARS) throw SpeechFailure.of("invalid");
                nodes.add(text);
            }
            double rate = defaultRate;
            if (value.containsKey("rate") && value.get("rate") != null) {
                Object rawRate = value.get("rate");
                if (!(rawRate instanceof Number) || rawRate instanceof Boolean) throw SpeechFailure.of("invalid");
                rate = ((Number) rawRate).doubleValue();
                if (Double.isNaN(rate) || Double.isInfinite(rate) || rate < 0.5 || rate > 2.0) {
                    throw SpeechFailure.of("invalid");
                }
            }
            Object rawSource = value.containsKey("source") && value.get("source") != null ? value.get("source") : "manual";
            if (!(rawSource instanceof String) || !Set.of("manual", "auto-read", "settings-preview").contains(rawSource)) {
                throw SpeechFailure.of("invalid");
            }
            String title = optionalString(value.get("title"));
            String subtitle = optionalString(value.get("subtitle"));
            String messageID = optionalString(value.get("messageID"));
            HostLease.Scope expectedHost = parseExpectedHost(value.get("expectedHost"));
            return new PlayRequest(next.intValue(), nodes, rate, (String) rawSource, title, subtitle, messageID, expectedHost);
        }

        private static String optionalString(Object value) throws SpeechFailure {
            if (value == null) return "";
            if (!(value instanceof String)) throw SpeechFailure.of("invalid");
            return (String) value;
        }
    }

    private static HostLease.Scope parseExpectedHost(Object value) throws SpeechFailure {
        if (value == null) return null;
        if (!(value instanceof Map<?, ?> map)) throw SpeechFailure.of("invalid");
        Object hostID = map.get("hostID");
        Object lease = map.get("lease");
        if (!(hostID instanceof String) || ((String) hostID).isEmpty()
                || !(lease instanceof String) || ((String) lease).isEmpty()) {
            throw SpeechFailure.of("invalid");
        }
        return new HostLease.Scope((String) hostID, (String) lease);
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
    private final VolcengineTTS.TtsStreamProvider ttsProvider = new VolcengineTTS.VolcengineTtsStreamProvider();
    private Settings settings;
    private String owner = "";
    private int revision;
    private int awakeRevision;
    private long preparing;
    private double currentRate = 1.0;
    private volatile boolean foreground = true;
    private volatile boolean destroyed;
    private TextToSpeech tts;
    private MediaPlayer player;
    private File temporary;
    private CountDownLatch completion;
    private SpeechFailure completionFailure;
    private HostLease transportLease;
    private MediaPlaybackSession activeSession;
    private BroadcastReceiver noisy;
    private final MediaServiceHost serviceHost = new MediaServiceHost() {
        @Override public void onMediaPause() {
            MediaPlaybackSession session = currentMediaSession();
            if (session != null) session.pause();
        }

        @Override public void onMediaResume() {
            MediaPlaybackSession session = currentMediaSession();
            if (session != null) session.resume();
        }

        @Override public void onMediaStop() {
            MediaPlaybackSession session = currentMediaSession();
            if (session != null) {
                session.stop(true);
            } else {
                stopMediaService();
            }
        }

        @Override public void onMediaSeekBy(double deltaSeconds) {
            MediaPlaybackSession session = currentMediaSession();
            if (session != null) session.seek(null, deltaSeconds);
        }

        @Override public void onMediaSeekTo(double positionSeconds) {
            MediaPlaybackSession session = currentMediaSession();
            if (session != null) session.seek(positionSeconds, null);
        }

        @Override public void onMediaDuck(boolean ducked) {
            MediaPlaybackSession session = currentMediaSession();
            if (session != null) session.setDucked(ducked);
        }
    };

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
        MediaServiceClient client = mediaService();
        if (client != null) client.setHost(serviceHost);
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
        view.handle("speech.play", (data, reply) -> dispatch(() -> {
            playNodes(data);
            return null;
        }, reply));
        view.handle("speech.segment", (data, reply) -> dispatch(() -> {
            segment(data);
            return null;
        }, reply));
        view.handle("speech.pause", (data, reply) -> dispatch(() -> {
            pauseCommand(data);
            return null;
        }, reply));
        view.handle("speech.resume", (data, reply) -> dispatch(() -> {
            resumeCommand(data);
            return null;
        }, reply));
        view.handle("speech.seek", (data, reply) -> dispatch(() -> seekCommand(data), reply));
        view.handle("speech.setRate", (data, reply) -> dispatch(() -> setRateCommand(data), reply));
        view.handle("speech.stop", (data, reply) -> dispatch(() -> {
            stopCommand(data);
            return null;
        }, reply));
        view.handle("speech.release", (data, reply) -> dispatch(() -> {
            Object value = data instanceof Map ? ((Map<?, ?>) data).get("owner") : null;
            String current;
            synchronized (lock) {
                current = owner;
            }
            if (!current.isEmpty() && current.equals(value)) forceInvalidate();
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

    /** onResume/onPause: active media playback continues in background and lock screen. */
    public void setForeground(boolean active) {
        foreground = active;
        if (active) {
            MediaPlaybackSession session = currentMediaSession();
            if (session != null) session.emitCurrentState();
        }
    }

    public void invalidate() {
        if (shouldPreserveBackgroundMedia()) return;
        forceInvalidate();
    }

    private boolean shouldPreserveBackgroundMedia() {
        if (destroyed) return false;
        if (Looper.myLooper() != Looper.getMainLooper() || FOREGROUND_INVALIDATION_DEPTH.get() <= 0) {
            return false;
        }
        MediaPlaybackSession session;
        HostLease lease;
        synchronized (lock) {
            session = activeSession;
            lease = transportLease;
        }
        return session != null && !session.isStopped() && isSpeechHostCurrent(lease);
    }

    private void forceInvalidate() {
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
        clearForegroundInvalidation();
        forceInvalidate();
        MediaServiceClient client = mediaService();
        if (client != null) {
            client.setHost(null);
            client.stop(activity);
        }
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

    private MediaPlaybackSession currentMediaSession() {
        synchronized (lock) {
            return activeSession;
        }
    }

    private static boolean isSpeechHostCurrent(HostLease lease) {
        if (lease == null) return false;
        if (lease instanceof BackgroundSpeechLease bg) return bg.isSpeechHostCurrent();
        return lease.isCurrent();
    }

    private void stopMediaService() {
        MediaServiceClient client = mediaService();
        if (client != null) client.stop(activity);
    }

    private void updateMediaService(MediaSnapshot snapshot) {
        MediaServiceClient client = mediaService();
        if (client != null) client.update(activity, snapshot);
    }

    private Map<String, Object> prepare(Object data) throws SpeechFailure {
        if (!(data instanceof Map)) throw SpeechFailure.of("invalid");
        Map<?, ?> value = (Map<?, ?>) data;
        if (!Set.of("owner", "expectedHost", "remoteTarget").containsAll(value.keySet()) || !value.containsKey("owner")) {
            throw SpeechFailure.of("invalid");
        }
        Object ownerValue = value.get("owner");
        if (!(ownerValue instanceof String) || ((String) ownerValue).isEmpty()
                || TerminalCatalogStore.utf8((String) ownerValue) > 128) {
            throw SpeechFailure.of("invalid");
        }
        HostLease.Scope expectedHost = parseExpectedHost(value.get("expectedHost"));
        boolean keepLiveMedia;
        synchronized (lock) {
            keepLiveMedia = ownerValue.equals(this.owner) && activeSession != null;
        }
        if (!keepLiveMedia) forceInvalidate();
        long ticket;
        synchronized (lock) {
            ticket = ++preparing;
        }
        HostLease captured;
        try {
            captured = leases.captureVoice(expectedHost, value.get("remoteTarget"));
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
            if (stale || !isSpeechHostCurrent(captured)) throw SpeechFailure.of("cancelled");
            throw SpeechFailure.of("unavailable");
        }
        boolean current;
        synchronized (lock) {
            current = preparing == ticket;
        }
        if (!current || !isSpeechHostCurrent(captured)) throw SpeechFailure.of("cancelled");
        if (response.status < 200 || response.status >= 300) throw SpeechFailure.of("unavailable");
        Settings parsed = Settings.parseForPrepare(TerminalTransport.map(response.body));
        synchronized (lock) {
            this.owner = (String) ownerValue;
            this.transportLease = captured;
            this.settings = parsed;
            this.currentRate = parsed.rate;
            this.preparing = 0;
        }
        if (captured instanceof BackgroundSpeechLease bg) {
            bg.onSpeechHostRetired(() -> {
                boolean same;
                synchronized (lock) { same = transportLease == captured; }
                if (same) forceInvalidate();
            });
        } else {
            captured.onRetire(() -> {
                MediaPlaybackSession session;
                synchronized (lock) { session = transportLease == captured ? activeSession : null; }
                if (session != null) session.stop(false);
            });
        }
        return parsed.prepareValue();
    }

    private void playNodes(Object data) throws SpeechFailure {
        String capturedOwner;
        int currentRevision;
        Settings currentSettings;
        HostLease transport;
        double defaultRate;
        synchronized (lock) {
            capturedOwner = owner;
            currentRevision = revision;
            currentSettings = settings;
            transport = transportLease;
            defaultRate = currentRate;
        }
        if (currentSettings == null || transport == null) throw SpeechFailure.of("invalid");
        PlayRequest request = PlayRequest.parse(data, capturedOwner, currentRevision, defaultRate);
        if (request.expectedHost != null && !request.expectedHost.equals(transport.scope())) {
            throw SpeechFailure.of("cancelled");
        }
        if (!(currentSettings.visible || "auto-read".equals(request.source) || "settings-preview".equals(request.source))) {
            throw SpeechFailure.of("invalid");
        }
        if (!isSpeechHostCurrent(transport)) throw SpeechFailure.of("cancelled");
        stopForSupersede();
        synchronized (lock) {
            if (!owner.equals(capturedOwner)) throw SpeechFailure.of("cancelled");
            revision = request.revision;
            currentRate = request.rate;
        }
        runMediaSession(capturedOwner, request.revision, request.nodes, request.rate,
                currentSettings.volume, request.title, request.subtitle, transport, false);
    }

    private void segment(Object data) throws SpeechFailure {
        String capturedOwner;
        int currentRevision;
        Settings currentSettings;
        HostLease transport;
        double defaultRate;
        synchronized (lock) {
            capturedOwner = owner;
            currentRevision = revision;
            currentSettings = settings;
            transport = transportLease;
            defaultRate = currentRate;
        }
        if (currentSettings == null || transport == null) throw SpeechFailure.of("invalid");
        Segment segment = Segment.parse(data, capturedOwner, currentRevision, currentSettings.provider);
        if (segment.expectedHost != null && !segment.expectedHost.equals(transport.scope())) {
            throw SpeechFailure.of("cancelled");
        }
        if (!(currentSettings.visible || "auto-read".equals(segment.source) || "settings-preview".equals(segment.source))) {
            throw SpeechFailure.of("invalid");
        }
        if (!isSpeechHostCurrent(transport)) throw SpeechFailure.of("cancelled");
        stopForSupersede();
        synchronized (lock) {
            if (!owner.equals(capturedOwner)) throw SpeechFailure.of("cancelled");
            revision = segment.revision;
        }
        final int next = segment.revision;
        final Settings capturedSettings = currentSettings;
        final HostLease capturedTransport = transport;
        boolean handled = runMediaSession(capturedOwner, next, List.of(segment.text), defaultRate,
                capturedSettings.volume, "", "", capturedTransport, true);
        if (handled) return;

        // Legacy fallback only when an older Host reports no direct-stream session route.
        Current current = () -> {
            synchronized (lock) {
                if (!owner.equals(capturedOwner) || revision != next) return false;
            }
            return isSpeechHostCurrent(capturedTransport);
        };
        try {
            byte[] bytes = null;
            Audio audio = null;
            List<Map<String, Object>> subtitles = List.of();
            String route = capturedSettings.route();
            if (route != null) {
                if (!(capturedTransport instanceof TextPost)) throw SpeechFailure.of("unavailable");
                HostLease.RawResponse response = null;
                try {
                    if (!current.get()) throw SpeechFailure.of("cancelled");
                    response = ((TextPost) capturedTransport).postText(route, segment.text);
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

    private void pauseCommand(Object data) throws SpeechFailure {
        MediaPlaybackSession session = resolveControlSession(data, Set.of("owner", "revision"));
        if (session != null) session.pause();
    }

    private void resumeCommand(Object data) throws SpeechFailure {
        MediaPlaybackSession session = resolveControlSession(data, Set.of("owner", "revision"));
        if (session != null) session.resume();
    }

    private Map<String, Object> seekCommand(Object data) throws SpeechFailure {
        if (!(data instanceof Map<?, ?> map)) throw SpeechFailure.of("invalid");
        if (!Set.of("owner", "revision", "position", "delta").containsAll(map.keySet())) {
            throw SpeechFailure.of("invalid");
        }
        MediaPlaybackSession session = resolveControlSession(data, Set.of("owner", "revision", "position", "delta"));
        Double position = optionalFiniteNumber(map.get("position"));
        Double delta = optionalFiniteNumber(map.get("delta"));
        if (position == null && delta == null) throw SpeechFailure.of("invalid");
        if (session == null) return Map.of("position", 0.0);
        double actual = session.seek(position, delta);
        return Map.of("position", actual);
    }

    private Map<String, Object> setRateCommand(Object data) throws SpeechFailure {
        if (!(data instanceof Map<?, ?> map)) throw SpeechFailure.of("invalid");
        if (!Set.of("owner", "revision", "rate").containsAll(map.keySet()) || !map.containsKey("rate")) {
            throw SpeechFailure.of("invalid");
        }
        Double rate = optionalFiniteNumber(map.get("rate"));
        if (rate == null || rate < 0.5 || rate > 2.0) throw SpeechFailure.of("invalid");
        MediaPlaybackSession session;
        synchronized (lock) {
            if (owner.isEmpty() || !owner.equals(map.get("owner"))) throw SpeechFailure.of("invalid");
            if (map.containsKey("revision") && map.get("revision") != null) {
                Long rev = TerminalProtocol.integer(map.get("revision"));
                if (rev == null || rev.intValue() != revision) {
                    currentRate = rate;
                    return Map.of("rate", rate);
                }
            }
            currentRate = rate;
            session = activeSession;
        }
        if (session != null) session.setRate(rate);
        return Map.of("rate", rate);
    }

    private void stopCommand(Object data) {
        if (!(data instanceof Map<?, ?> value)) return;
        if (!Set.of("owner", "revision").containsAll(value.keySet()) || !value.containsKey("owner")) return;
        Long next = value.containsKey("revision") && value.get("revision") != null
                ? TerminalProtocol.integer(value.get("revision")) : null;
        synchronized (lock) {
            if (!owner.equals(value.get("owner"))) return;
            if (next != null) {
                if (next < revision) return;
                revision = next.intValue();
            }
        }
        stop();
    }

    private MediaPlaybackSession resolveControlSession(Object data, Set<String> allowedKeys) throws SpeechFailure {
        if (!(data instanceof Map<?, ?> map)) throw SpeechFailure.of("invalid");
        if (!allowedKeys.containsAll(map.keySet()) || !map.containsKey("owner")) throw SpeechFailure.of("invalid");
        Object rawOwner = map.get("owner");
        Long requestedRev = null;
        if (map.containsKey("revision") && map.get("revision") != null) {
            requestedRev = TerminalProtocol.integer(map.get("revision"));
            if (requestedRev == null) throw SpeechFailure.of("invalid");
        }
        synchronized (lock) {
            if (owner.isEmpty() || !owner.equals(rawOwner)) throw SpeechFailure.of("invalid");
            if (activeSession == null) return null;
            if (requestedRev != null && requestedRev.intValue() != activeSession.revision) return null;
            return activeSession;
        }
    }

    private static Double optionalFiniteNumber(Object raw) throws SpeechFailure {
        if (raw == null) return null;
        if (!(raw instanceof Number) || raw instanceof Boolean) throw SpeechFailure.of("invalid");
        double value = ((Number) raw).doubleValue();
        if (Double.isNaN(value) || Double.isInfinite(value)) throw SpeechFailure.of("invalid");
        return value;
    }

    /**
     * Runs the unified background media playback session for both speech.play and speech.segment.
     * Returns false only when allowLegacyFallback is true and an older Host lacks direct tickets.
     */
    private boolean runMediaSession(String capturedOwner, int next, List<String> nodes, double initialRate,
            double initialVolume, String title, String subtitle, HostLease transport,
            boolean allowLegacyFallback) throws SpeechFailure {
        MediaPlaybackSession session = new MediaPlaybackSession(
                capturedOwner, next, nodes, initialRate, initialVolume, title, subtitle, transport, allowLegacyFallback);
        synchronized (lock) {
            if (!owner.equals(capturedOwner) || revision != next || !isSpeechHostCurrent(transport)) {
                throw SpeechFailure.of("cancelled");
            }
            activeSession = session;
        }
        try {
            return session.run();
        } finally {
            boolean wasCurrent;
            synchronized (lock) {
                wasCurrent = activeSession == session;
                if (wasCurrent) activeSession = null;
            }
            if (wasCurrent) stopMediaService();
        }
    }

    /** Random-access 24 kHz mono PCM16LE paged buffer (64 KiB pages, up to 64 MiB ~22 min). */
    private static final class PcmBuffer {
        static final int PAGE_SIZE = 65_536;
        static final int MAX_BYTES = 64 * 1024 * 1024;

        private final List<byte[]> pages = new ArrayList<>();
        private int totalBytes;
        private int carry = -1;

        synchronized int size() {
            return totalBytes;
        }

        synchronized boolean isFull() {
            return totalBytes >= MAX_BYTES;
        }

        synchronized boolean append(byte[] chunk) {
            if (chunk == null || chunk.length == 0) return true;
            if (totalBytes >= MAX_BYTES) return false;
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
            if (usable == 0) return true;
            int writable = Math.min(usable, MAX_BYTES - totalBytes) & ~1;
            int srcOff = 0;
            while (srcOff < writable) {
                int pageIndex = totalBytes / PAGE_SIZE;
                int pageOff = totalBytes % PAGE_SIZE;
                if (pageIndex >= pages.size()) pages.add(new byte[PAGE_SIZE]);
                byte[] page = pages.get(pageIndex);
                int copy = Math.min(writable - srcOff, PAGE_SIZE - pageOff);
                System.arraycopy(aligned, srcOff, page, pageOff, copy);
                srcOff += copy;
                totalBytes += copy;
            }
            return totalBytes < MAX_BYTES;
        }

        synchronized int read(int byteOffset, byte[] dst, int maxLen) {
            int alignedOffset = byteOffset & ~1;
            if (alignedOffset < 0 || alignedOffset >= totalBytes || maxLen < 2) return 0;
            int toRead = Math.min(maxLen, totalBytes - alignedOffset) & ~1;
            int copied = 0;
            int cursor = alignedOffset;
            while (copied < toRead) {
                int pageIndex = cursor / PAGE_SIZE;
                int pageOff = cursor % PAGE_SIZE;
                byte[] page = pages.get(pageIndex);
                int step = Math.min(toRead - copied, PAGE_SIZE - pageOff);
                System.arraycopy(page, pageOff, dst, copied, step);
                copied += step;
                cursor += step;
            }
            return copied;
        }

        synchronized void clear() {
            pages.clear();
            totalBytes = 0;
            carry = -1;
        }
    }

    /**
     * Multi-node direct-stream media player session:
     * - Independent fetch thread with N+1 prefetch, 45s ticket renewal, and 3-layer node compensation.
     * - Playback thread driving AudioTrack (24 kHz mono PCM16LE) with real-time pitch-preserving PlaybackParams.
     * - Exact byte-cursor timeline with instant pause, resume, seek, and rate updates.
     */
    private final class MediaPlaybackSession {
        final String sessionOwner;
        final int revision;
        final List<String> nodes;
        final String title;
        final String subtitle;
        final HostLease transport;
        final boolean allowLegacyFallback;

        private final Object stateLock = new Object();
        private final PcmBuffer buffer = new PcmBuffer();
        private final int[] nodeStartBytes;
        private final List<Map<String, Object>> queuedSubtitles = new ArrayList<>();
        private final AtomicReference<Runnable> activeCancel = new AtomicReference<>();

        private AudioTrack audioTrack;
        private String status = "loading";
        private double rate;
        private float volume;
        private boolean ducked;
        private boolean paused;
        private boolean stopped;
        private boolean superseded;
        private boolean streamFinished;
        private boolean startedPlayback;
        private boolean retrying;
        private boolean fallbackToLegacyHost;
        private int failedNodes;
        private int currentNodeIndex;
        private long readPosBytes;
        private long seekBaseBytes;
        private long headAtBaseFrames;
        private long writtenSinceBaseBytes;
        private long pausedPositionBytes;
        private int seekGeneration;
        private String fatalError;
        private VolcengineTTS.TtsTicket cachedTicket;

        MediaPlaybackSession(String sessionOwner, int revision, List<String> nodes, double initialRate,
                double initialVolume, String title, String subtitle, HostLease transport, boolean allowLegacyFallback) {
            this.sessionOwner = sessionOwner;
            this.revision = revision;
            this.nodes = nodes;
            this.rate = clampRate(initialRate);
            this.volume = (float) Math.max(0.0, Math.min(1.0, initialVolume));
            this.title = title == null ? "" : title;
            this.subtitle = subtitle == null ? "" : subtitle;
            this.transport = transport;
            this.allowLegacyFallback = allowLegacyFallback;
            this.nodeStartBytes = new int[nodes.size()];
            Arrays.fill(this.nodeStartBytes, -1);
        }

        boolean isStopped() {
            synchronized (stateLock) {
                return stopped;
            }
        }

        private boolean isAlive() {
            synchronized (stateLock) {
                if (stopped || fatalError != null || fallbackToLegacyHost) return false;
            }
            synchronized (lock) {
                if (!owner.equals(sessionOwner) || SpeechPlaybackBridge.this.revision != revision) return false;
            }
            return !destroyed && isSpeechHostCurrent(transport);
        }

        boolean run() throws SpeechFailure {
            emitState(true, true);
            Future<?> fetchTask = io.submit(this::fetchLoop);
            try {
                playLoop();
                String failureCode;
                boolean wasStopped;
                boolean legacyFallback;
                synchronized (stateLock) {
                    failureCode = fatalError;
                    wasStopped = stopped;
                    legacyFallback = fallbackToLegacyHost;
                }
                if (legacyFallback) return false;
                if (wasStopped) throw SpeechFailure.of("cancelled");
                if (failureCode != null) throw SpeechFailure.of(failureCode);
                if (!isAlive()) throw SpeechFailure.of("cancelled");
                return true;
            } finally {
                Runnable cancel = activeCancel.getAndSet(null);
                if (cancel != null) cancel.run();
                synchronized (stateLock) {
                    stateLock.notifyAll();
                }
                fetchTask.cancel(true);
                try {
                    fetchTask.get(2, TimeUnit.SECONDS);
                } catch (Exception ignored) {
                    // Fetch worker exits promptly once its WebSocket is aborted.
                }
                releaseTrack();
                buffer.clear();
            }
        }

        private void fetchLoop() {
            String lastTransientError = null;
            try {
                for (int k = 0; k < nodes.size(); k++) {
                    if (!waitForPrefetchWindow(k)) return;
                    if (!isAlive()) return;
                    if (buffer.isFull()) break;
                    int nodeStart = buffer.size();
                    synchronized (stateLock) {
                        nodeStartBytes[k] = nodeStart;
                    }
                    String originalText = nodes.get(k);
                    if (!hasSpeakableContent(originalText)) {
                        continue;
                    }
                    int consumedChars = 0;
                    boolean nodeCompleted = false;
                    int retryCount = 0;
                    int totalAttempts = 0;
                    boolean needBackoff = false;
                    long nextBackoffMs = 0L;
                    while (!nodeCompleted) {
                        if (!isAlive()) return;
                        if (needBackoff) {
                            synchronized (stateLock) {
                                retrying = true;
                            }
                            emitState(true, false);
                            if (!sleepInterruptibly(nextBackoffMs)) return;
                            // Force fresh ticket on retry.
                            cachedTicket = null;
                            needBackoff = false;
                        }
                        if (!isAlive()) return;
                        totalAttempts++;
                        try {
                            ensureTicket();
                        } catch (VolcengineTTS.StreamFailure failure) {
                            if ("cancelled".equals(failure.code) || !isAlive()) return;
                            if (failure.permanent) {
                                failSession(failure.code);
                                return;
                            }
                            lastTransientError = failure.code;
                            if (retryCount < NODE_RETRY_BACKOFF_MS.length && totalAttempts < MAX_TOTAL_NODE_ATTEMPTS) {
                                nextBackoffMs = NODE_RETRY_BACKOFF_MS[retryCount++];
                                needBackoff = true;
                                continue;
                            }
                            isolateFailedNode();
                            break;
                        }
                        if (fallbackToLegacyHost) {
                            synchronized (stateLock) { stateLock.notifyAll(); }
                            return;
                        }
                        String remaining = remainingText(originalText, consumedChars);
                        if (remaining.isEmpty() || !hasSpeakableContent(remaining)) {
                            nodeCompleted = true;
                            break;
                        }
                        int remainingBudget = PcmBuffer.MAX_BYTES - buffer.size();
                        if (remainingBudget < 2) {
                            nodeCompleted = true;
                            break;
                        }
                        final int nodeIndex = k;
                        final int attemptStartBytes = buffer.size();
                        final double attemptOffsetSeconds = attemptStartBytes / (double) VolcengineTTS.BYTES_PER_SECOND;
                        final int[] consumedHolder = { consumedChars };
                        try {
                            ttsProvider.synthesizeNode(cachedTicket, remaining, this::isAlive, remainingBudget,
                                    new VolcengineTTS.StreamSink() {
                                        @Override
                                        public void onAudio(byte[] pcm) {
                                            boolean accepted = buffer.append(pcm);
                                            boolean clearRetry = false;
                                            synchronized (stateLock) {
                                                if (retrying) {
                                                    retrying = false;
                                                    clearRetry = true;
                                                }
                                                stateLock.notifyAll();
                                            }
                                            if (clearRetry) emitState(true, false);
                                            if (!accepted) {
                                                Runnable cancel = activeCancel.get();
                                                if (cancel != null) cancel.run();
                                            }
                                        }

                                        @Override
                                        public void onSubtitle(Map<String, Object> subtitleFrame) {
                                            if (!isAlive()) return;
                                            Object captionObj = subtitleFrame.get("text");
                                            if (captionObj instanceof String caption && !caption.isEmpty()) {
                                                consumedHolder[0] = advanceSpokenOffset(originalText, consumedHolder[0], caption);
                                            }
                                            Map<String, Object> shifted = shiftSubtitle(subtitleFrame, attemptOffsetSeconds);
                                            emitSubtitle(nodeIndex, attemptOffsetSeconds, shifted);
                                        }
                                    }, activeCancel);
                            consumedChars = consumedHolder[0];
                            synchronized (stateLock) {
                                if (retrying) retrying = false;
                            }
                            nodeCompleted = true;
                            break;
                        } catch (VolcengineTTS.StreamFailure failure) {
                            boolean madeProgress = consumedHolder[0] > consumedChars;
                            consumedChars = consumedHolder[0];
                            if ("cancelled".equals(failure.code) || !isAlive()) return;
                            if (buffer.isFull()) {
                                nodeCompleted = true;
                                break;
                            }
                            if (failure.permanent) {
                                failSession(failure.code);
                                return;
                            }
                            lastTransientError = failure.code;
                            if (madeProgress) {
                                retryCount = 0;
                            }
                            if (retryCount < NODE_RETRY_BACKOFF_MS.length && totalAttempts < MAX_TOTAL_NODE_ATTEMPTS) {
                                nextBackoffMs = madeProgress ? NODE_RETRY_BACKOFF_MS[0] : NODE_RETRY_BACKOFF_MS[retryCount++];
                                needBackoff = true;
                                continue;
                            }
                            isolateFailedNode();
                            break;
                        }
                    }
                    if (!nodeCompleted && !isAlive()) return;
                }
                if (!isAlive()) return;
                if (buffer.size() == 0) {
                    failSession(lastTransientError != null ? lastTransientError : "speech_unavailable");
                    return;
                }
                synchronized (stateLock) {
                    retrying = false;
                    streamFinished = true;
                    stateLock.notifyAll();
                }
                emitState(true, false);
            } catch (Throwable error) {
                if (isAlive()) failSession("speech_unavailable");
            }
        }

        private void ensureTicket() throws VolcengineTTS.StreamFailure {
            long now = System.currentTimeMillis();
            if (cachedTicket != null && cachedTicket.expiresAt() - now >= TICKET_RENEW_WINDOW_MS) {
                return;
            }
            VolcengineTTS.TtsTicket fresh = ttsProvider.fetchTicket(transport, this::isAlive);
            if (fresh == null) {
                if (allowLegacyFallback && buffer.size() == 0) {
                    synchronized (stateLock) {
                        fallbackToLegacyHost = true;
                        stateLock.notifyAll();
                    }
                    return;
                }
                throw VolcengineTTS.StreamFailure.permanent("speech_not_configured");
            }
            cachedTicket = fresh;
            synchronized (stateLock) {
                volume = (float) Math.max(0.0, Math.min(1.0, fresh.volume()));
                if (audioTrack != null) applyVolumeLocked(audioTrack);
            }
        }

        private boolean waitForPrefetchWindow(int nextNodeIndex) {
            if (nextNodeIndex == 0) return true;
            synchronized (stateLock) {
                while (isAlive()) {
                    long played = currentPlayedBytesLocked();
                    int playingNode = nodeIndexForBytesLocked(played);
                    boolean nearFrontier = (buffer.size() - played) < PREFETCH_FRONTIER_BYTES;
                    if (nextNodeIndex <= playingNode + 1 || nearFrontier) return true;
                    try {
                        stateLock.wait(250);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        return false;
                    }
                }
            }
            return false;
        }

        private boolean sleepInterruptibly(long millis) {
            long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(millis);
            synchronized (stateLock) {
                while (isAlive()) {
                    long remainingMs = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
                    if (remainingMs <= 0) return true;
                    try {
                        stateLock.wait(Math.min(remainingMs, 100L));
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        return false;
                    }
                }
            }
            return false;
        }

        private void isolateFailedNode() {
            synchronized (stateLock) {
                failedNodes++;
                retrying = false;
                stateLock.notifyAll();
            }
            emitState(true, false);
        }

        private void failSession(String code) {
            synchronized (stateLock) {
                if (fatalError == null) fatalError = code;
                retrying = false;
                status = "error";
                stateLock.notifyAll();
            }
            emitState(true, false);
        }

        private void playLoop() throws SpeechFailure {
            // Wait for initial startup prebuffer or completion/error.
            synchronized (stateLock) {
                while (isAlive() && !streamFinished && buffer.size() < STARTUP_PREBUFFER_BYTES) {
                    try {
                        stateLock.wait(100);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
                if (!isAlive() || fallbackToLegacyHost || fatalError != null) return;
                if (buffer.size() == 0) {
                    fatalError = "speech_unavailable";
                    status = "error";
                    return;
                }
            }

            AudioTrack local = createAudioTrack();
            synchronized (stateLock) {
                if (!isAlive()) {
                    try { local.release(); } catch (RuntimeException ignored) {}
                    return;
                }
                audioTrack = local;
                applyVolumeLocked(local);
                if (!paused) {
                    status = "playing";
                    local.play();
                    applyRateLocked(local);
                } else {
                    status = "paused";
                }
                startedPlayback = true;
            }
            emitPlayingEvent();
            emitState(true, true);

            byte[] chunk = new byte[WRITE_CHUNK_BYTES];
            long lastEmitNanos = System.nanoTime();
            while (isAlive()) {
                boolean isPaused;
                int gen;
                int offset;
                int readCount;
                boolean finished;
                boolean enteredBuffering = false;
                boolean resumedFromBuffering = false;
                synchronized (stateLock) {
                    isPaused = paused;
                    if (isPaused) {
                        if (!"paused".equals(status)) status = "paused";
                        try {
                            stateLock.wait(200);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                            return;
                        }
                        continue;
                    }
                    offset = (int) Math.min(readPosBytes, Integer.MAX_VALUE);
                    readCount = buffer.read(offset, chunk, chunk.length);
                    finished = streamFinished;
                    gen = seekGeneration;
                    if (readCount > 0) {
                        if (!"playing".equals(status)) {
                            status = "playing";
                            resumedFromBuffering = true;
                            if (local.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
                                local.play();
                            }
                            applyRateLocked(local);
                        }
                    } else if (!finished) {
                        if (!"buffering".equals(status)) {
                            status = "buffering";
                            enteredBuffering = true;
                        }
                        stateLock.notifyAll();
                    }
                }
                if (enteredBuffering || resumedFromBuffering) {
                    emitState(true, true);
                    lastEmitNanos = System.nanoTime();
                }
                if (readCount > 0) {
                    int written = 0;
                    while (written < readCount && isAlive()) {
                        synchronized (stateLock) {
                            if (paused || seekGeneration != gen) break;
                        }
                        int step = local.write(chunk, written, readCount - written, AudioTrack.WRITE_BLOCKING);
                        if (step < 0) {
                            if (!isAlive()) return;
                            failSession("audio");
                            return;
                        }
                        if (step == 0) break;
                        written += step;
                        synchronized (stateLock) {
                            if (seekGeneration != gen) break;
                            readPosBytes += step;
                            writtenSinceBaseBytes += step;
                            currentNodeIndex = nodeIndexForBytesLocked(currentPlayedBytesLocked());
                            stateLock.notifyAll();
                        }
                        long now = System.nanoTime();
                        if (now - lastEmitNanos >= 100_000_000L) {
                            lastEmitNanos = now;
                            emitState(false, true);
                        }
                    }
                    continue;
                }
                if (!finished) {
                    synchronized (stateLock) {
                        try {
                            stateLock.wait(100);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                            return;
                        }
                    }
                    long now = System.nanoTime();
                    if (now - lastEmitNanos >= 100_000_000L) {
                        lastEmitNanos = now;
                        emitState(false, false);
                    }
                    continue;
                }
                // Stream finished and all buffered PCM has been written to AudioTrack: drain until played out.
                if (drainUntilComplete(local)) {
                    synchronized (stateLock) {
                        status = "idle";
                    }
                    emitState(true, false);
                    return;
                }
            }
        }

        private boolean drainUntilComplete(AudioTrack local) {
            long drainStartNanos = System.nanoTime();
            long lastEmitNanos = drainStartNanos;
            long maxDrainMs;
            synchronized (stateLock) {
                long remainingBytes = Math.max(0L, buffer.size() - currentPlayedBytesLocked());
                double remainingSec = remainingBytes / (double) VolcengineTTS.BYTES_PER_SECOND;
                maxDrainMs = (long) Math.ceil((remainingSec / Math.max(0.5, rate)) * 1000.0) + 2500L;
            }
            while (isAlive()) {
                long played;
                int total;
                synchronized (stateLock) {
                    if (paused || readPosBytes < buffer.size()) {
                        // User paused or sought backwards during drain; resume main play loop.
                        return false;
                    }
                    total = buffer.size();
                    played = currentPlayedBytesLocked();
                    currentNodeIndex = nodeIndexForBytesLocked(played);
                    if (played >= total) return true;
                }
                long now = System.nanoTime();
                if (now - lastEmitNanos >= 100_000_000L) {
                    lastEmitNanos = now;
                    emitState(false, true);
                }
                if (TimeUnit.NANOSECONDS.toMillis(now - drainStartNanos) >= maxDrainMs) {
                    return true;
                }
                synchronized (stateLock) {
                    try {
                        stateLock.wait(50);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        return false;
                    }
                }
            }
            return false;
        }

        private AudioTrack createAudioTrack() {
            int minBuffer = AudioTrack.getMinBufferSize(
                    VolcengineTTS.SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
            int bufferBytes = Math.max(Math.max(minBuffer, 4096), 24_000);
            return new AudioTrack.Builder()
                    .setAudioAttributes(new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build())
                    .setAudioFormat(new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(VolcengineTTS.SAMPLE_RATE)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .build())
                    .setBufferSizeInBytes(bufferBytes)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();
        }

        void pause() {
            AudioTrack local;
            synchronized (stateLock) {
                if (stopped || paused) return;
                pausedPositionBytes = currentPlayedBytesLocked();
                paused = true;
                status = "paused";
                local = audioTrack;
                stateLock.notifyAll();
            }
            if (local != null) {
                try { local.pause(); } catch (RuntimeException ignored) {}
            }
            emitState(true, true);
        }

        void resume() {
            AudioTrack local;
            synchronized (stateLock) {
                if (stopped || !paused) return;
                paused = false;
                if (startedPlayback) {
                    status = (readPosBytes < buffer.size() || streamFinished) ? "playing" : "buffering";
                }
                local = audioTrack;
                if (local != null && "playing".equals(status)) {
                    try {
                        local.play();
                        applyRateLocked(local);
                    } catch (RuntimeException ignored) {}
                }
                stateLock.notifyAll();
            }
            emitState(true, true);
        }

        double seek(Double absoluteSeconds, Double deltaSeconds) {
            AudioTrack local;
            double actualSeconds;
            boolean shouldPlayAfter;
            synchronized (stateLock) {
                if (stopped) return 0.0;
                double currentSec = currentPlayedBytesLocked() / (double) VolcengineTTS.BYTES_PER_SECOND;
                double bufferedSec = buffer.size() / (double) VolcengineTTS.BYTES_PER_SECOND;
                double upperBound = bufferedSec;
                double target = absoluteSeconds != null ? absoluteSeconds : (currentSec + (deltaSeconds == null ? 0.0 : deltaSeconds));
                boolean hitFrontier = !streamFinished && deltaSeconds != null && deltaSeconds > 0 && target >= upperBound;
                target = Math.max(0.0, Math.min(upperBound, target));
                long targetBytes = ((long) Math.round(target * VolcengineTTS.BYTES_PER_SECOND)) & ~1L;
                targetBytes = Math.max(0L, Math.min(buffer.size() & ~1L, targetBytes));
                seekGeneration++;
                readPosBytes = targetBytes;
                seekBaseBytes = targetBytes;
                writtenSinceBaseBytes = 0;
                pausedPositionBytes = targetBytes;
                currentNodeIndex = nodeIndexForBytesLocked(targetBytes);
                if (hitFrontier && !paused) {
                    status = "buffering";
                } else if (!paused && startedPlayback) {
                    status = "playing";
                }
                local = audioTrack;
                shouldPlayAfter = !paused && startedPlayback && "playing".equals(status);
                actualSeconds = targetBytes / (double) VolcengineTTS.BYTES_PER_SECOND;
                if (local != null) {
                    try {
                        local.pause();
                        local.flush();
                        headAtBaseFrames = local.getPlaybackHeadPosition() & 0xffffffffL;
                        if (shouldPlayAfter) {
                            local.play();
                            applyRateLocked(local);
                        }
                    } catch (RuntimeException ignored) {}
                }
                stateLock.notifyAll();
            }
            emitState(true, true);
            return actualSeconds;
        }

        void setRate(double nextRate) {
            double clamped = clampRate(nextRate);
            synchronized (stateLock) {
                if (stopped) return;
                rate = clamped;
                if (audioTrack != null && !paused && audioTrack.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) {
                    applyRateLocked(audioTrack);
                }
            }
            emitState(true, false);
        }

        void setDucked(boolean value) {
            synchronized (stateLock) {
                if (ducked == value) return;
                ducked = value;
                if (audioTrack != null) applyVolumeLocked(audioTrack);
            }
        }

        void stop(boolean emitIdle) {
            AudioTrack local;
            boolean alreadyStopped;
            synchronized (stateLock) {
                alreadyStopped = stopped;
                stopped = true;
                superseded = !emitIdle;
                status = "idle";
                local = audioTrack;
                stateLock.notifyAll();
            }
            Runnable cancel = activeCancel.getAndSet(null);
            if (cancel != null) cancel.run();
            if (local != null) {
                try { local.pause(); } catch (RuntimeException ignored) {}
                try { local.flush(); } catch (RuntimeException ignored) {}
                try { local.stop(); } catch (RuntimeException ignored) {}
            }
            if (emitIdle && !alreadyStopped) {
                emitState(true, false);
                stopMediaService();
            }
        }

        void emitCurrentState() {
            synchronized (stateLock) {
                if (stopped) return;
            }
            emitState(true, true);
        }

        private void applyRateLocked(AudioTrack track) {
            if (track == null || track.getState() != AudioTrack.STATE_INITIALIZED) return;
            try {
                PlaybackParams params = new PlaybackParams();
                params.setSpeed((float) rate);
                params.setPitch(1.0f);
                params.setAudioFallbackMode(PlaybackParams.AUDIO_FALLBACK_MODE_DEFAULT);
                track.setPlaybackParams(params);
            } catch (RuntimeException ignored) {
                // Keep playing at existing rate if device audio HAL rejects transient params.
            }
        }

        private void applyVolumeLocked(AudioTrack track) {
            if (track == null || track.getState() != AudioTrack.STATE_INITIALIZED) return;
            float effective = ducked ? volume * 0.25f : volume;
            try { track.setVolume(effective); } catch (RuntimeException ignored) {}
        }

        private void releaseTrack() {
            AudioTrack local;
            synchronized (stateLock) {
                local = audioTrack;
                audioTrack = null;
            }
            if (local != null) {
                try { local.pause(); } catch (RuntimeException ignored) {}
                try { local.flush(); } catch (RuntimeException ignored) {}
                try { local.stop(); } catch (RuntimeException ignored) {}
                try { local.release(); } catch (RuntimeException ignored) {}
            }
        }

        private long currentPlayedBytesLocked() {
            if (paused) return pausedPositionBytes;
            AudioTrack local = audioTrack;
            if (local == null || !startedPlayback) return seekBaseBytes;
            try {
                long head = local.getPlaybackHeadPosition() & 0xffffffffL;
                long deltaFrames = (head - headAtBaseFrames) & 0xffffffffL;
                long deltaBytes = Math.min(writtenSinceBaseBytes, deltaFrames * 2L);
                return Math.min(buffer.size(), seekBaseBytes + deltaBytes);
            } catch (IllegalStateException ignored) {
                return Math.min(buffer.size(), seekBaseBytes + writtenSinceBaseBytes);
            }
        }

        private int nodeIndexForBytesLocked(long bytePos) {
            int resolved = 0;
            for (int i = 0; i < nodeStartBytes.length; i++) {
                if (nodeStartBytes[i] >= 0 && nodeStartBytes[i] <= bytePos) {
                    resolved = i;
                }
            }
            return resolved;
        }

        private void emitPlayingEvent() {
            List<Map<String, Object>> initialSubtitles;
            synchronized (queuedSubtitles) {
                initialSubtitles = queuedSubtitles.isEmpty() ? List.of() : new ArrayList<>(queuedSubtitles);
                queuedSubtitles.clear();
            }
            Map<String, Object> event = new LinkedHashMap<>();
            event.put("owner", sessionOwner);
            event.put("revision", (long) revision);
            if (!initialSubtitles.isEmpty()) event.put("subtitles", initialSubtitles);
            view.send("speech.playing", event);
        }

        private void emitSubtitle(int nodeIndex, double offsetSeconds, Map<String, Object> shiftedSubtitle) {
            boolean sendNow;
            synchronized (stateLock) {
                sendNow = startedPlayback;
            }
            if (!sendNow) {
                synchronized (queuedSubtitles) {
                    queuedSubtitles.add(shiftedSubtitle);
                }
            }
            Map<String, Object> event = new LinkedHashMap<>();
            event.put("owner", sessionOwner);
            event.put("revision", (long) revision);
            event.put("nodeIndex", nodeIndex);
            event.put("offsetSeconds", offsetSeconds);
            event.put("subtitle", shiftedSubtitle);
            view.send("speech.subtitle", event);
        }

        private void emitState(boolean updateServiceNow, boolean alsoPosition) {
            Map<String, Object> payload = new LinkedHashMap<>();
            MediaSnapshot snapshot;
            double posSeconds;
            boolean isActive;
            boolean isSuperseded;
            synchronized (stateLock) {
                isSuperseded = superseded;
                long played = currentPlayedBytesLocked();
                int bufferedBytes = buffer.size();
                posSeconds = played / (double) VolcengineTTS.BYTES_PER_SECOND;
                double bufferedSeconds = bufferedBytes / (double) VolcengineTTS.BYTES_PER_SECOND;
                Double durationSeconds = streamFinished ? bufferedSeconds : null;
                int nodeIdx = nodeIndexForBytesLocked(played);
                currentNodeIndex = nodeIdx;

                payload.put("owner", sessionOwner);
                payload.put("revision", (long) revision);
                payload.put("status", status);
                payload.put("position", posSeconds);
                payload.put("buffered", bufferedSeconds);
                payload.put("duration", durationSeconds);
                payload.put("rate", rate);
                payload.put("nodeIndex", nodeIdx);
                payload.put("nodeCount", nodes.size());
                payload.put("failedNodes", failedNodes);
                payload.put("retrying", retrying);

                isActive = !"idle".equals(status) && !"error".equals(status) && !stopped;
                snapshot = new MediaSnapshot(
                        isActive,
                        !streamFinished && !stopped,
                        status,
                        title,
                        subtitle,
                        posSeconds,
                        bufferedSeconds,
                        durationSeconds,
                        rate);
            }
            if (isSuperseded) return;
            view.send("speech.state", payload);
            if (alsoPosition && isActive) {
                view.send("speech.position", Map.of(
                        "owner", sessionOwner,
                        "revision", (long) revision,
                        "position", posSeconds));
            }
            if (updateServiceNow || isActive) {
                if (isActive) {
                    updateMediaService(snapshot);
                } else {
                    stopMediaService();
                }
            }
        }
    }

    private static double clampRate(double rate) {
        if (Double.isNaN(rate) || Double.isInfinite(rate)) return 1.0;
        return Math.max(0.5, Math.min(2.0, rate));
    }

    private static String remainingText(String original, int consumedChars) {
        if (original == null) return "";
        int start = Math.max(0, Math.min(consumedChars, original.length()));
        return original.substring(start).trim();
    }

    static boolean hasSpeakableContent(String value) {
        if (value == null || value.isEmpty()) return false;
        for (int i = 0; i < value.length(); ) {
            int cp = value.codePointAt(i);
            if (Character.isLetterOrDigit(cp)) return true;
            i += Character.charCount(cp);
        }
        return false;
    }

    private static int advanceSpokenOffset(String original, int currentOffset, String caption) {
        if (original == null || caption == null || caption.isEmpty()) return currentOffset;
        String trimmed = caption.trim();
        if (trimmed.isEmpty()) return currentOffset;
        int start = Math.max(0, Math.min(currentOffset, original.length()));
        int direct = original.indexOf(trimmed, start);
        if (direct >= 0) return Math.min(original.length(), direct + trimmed.length());
        // Fallback: match the first few non-whitespace characters of caption inside remaining text.
        String probe = trimmed.length() > 12 ? trimmed.substring(0, 12) : trimmed;
        int partial = original.indexOf(probe, start);
        if (partial >= 0) return Math.min(original.length(), partial + trimmed.length());
        return Math.min(original.length(), start + trimmed.length());
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> shiftSubtitle(Map<String, Object> subtitle, double offsetSeconds) {
        if (subtitle == null) return Map.of();
        Map<String, Object> shifted = new LinkedHashMap<>();
        Object text = subtitle.get("text");
        if (text != null) shifted.put("text", text);
        Object rawWords = subtitle.get("words");
        if (rawWords instanceof List<?> words) {
            List<Map<String, Object>> shiftedWords = new ArrayList<>(words.size());
            for (Object item : words) {
                if (item instanceof Map<?, ?> word
                        && word.get("word") instanceof String value
                        && word.get("startTime") instanceof Number start
                        && word.get("endTime") instanceof Number end) {
                    Map<String, Object> entry = new LinkedHashMap<>();
                    entry.put("word", value);
                    entry.put("startTime", start.doubleValue() + offsetSeconds);
                    entry.put("endTime", end.doubleValue() + offsetSeconds);
                    shiftedWords.add(entry);
                }
            }
            shifted.put("words", shiftedWords);
        } else {
            shifted.put("words", List.of());
        }
        return shifted;
    }

    private void stopForSupersede() {
        stopInternal(false);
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
        stopInternal(true);
    }

    private void stopInternal(boolean emitIdle) {
        CountDownLatch pending;
        MediaPlayer playing;
        File file;
        TextToSpeech engine;
        MediaPlaybackSession session;
        synchronized (lock) {
            session = activeSession;
            activeSession = null;
            pending = completion;
            completion = null;
            completionFailure = null;
            playing = player;
            player = null;
            file = temporary;
            temporary = null;
            engine = tts;
        }
        if (session != null) {
            session.stop(emitIdle);
        } else if (emitIdle) {
            stopMediaService();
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
                // A route addition need not stop playback; unplugging headphones must pause media playback.
                if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                    MediaPlaybackSession session = currentMediaSession();
                    if (session != null) {
                        session.pause();
                    } else {
                        forceInvalidate();
                    }
                }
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
