package com.yee94.yuri.nsh;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Dedicated mediaPlayback foreground service for Yuri TTS background and lock-screen playback.
 * Decoupled from {@link YuriNotificationService}. Uses only Android Framework APIs (minSdk 28).
 */
public final class YuriMediaPlaybackService extends Service {
    private static final String TAG = "YuriTtsMedia";
    private static final String CHANNEL_ID = "yuri.nsh.media";
    private static final int NOTIFICATION_ID = 91732;

    private static final String ACTION_UPDATE = "com.yee94.yuri.nsh.action.TTS_MEDIA_UPDATE";
    private static final String ACTION_PLAY_PAUSE = "com.yee94.yuri.nsh.action.TTS_MEDIA_PLAY_PAUSE";
    private static final String ACTION_REWIND = "com.yee94.yuri.nsh.action.TTS_MEDIA_REWIND";
    private static final String ACTION_FAST_FORWARD = "com.yee94.yuri.nsh.action.TTS_MEDIA_FAST_FORWARD";
    private static final String ACTION_STOP = "com.yee94.yuri.nsh.action.TTS_MEDIA_STOP";

    private static final String CUSTOM_ACTION_REWIND = "com.yee94.yuri.nsh.custom.REWIND_15";
    private static final String CUSTOM_ACTION_FAST_FORWARD = "com.yee94.yuri.nsh.custom.FORWARD_15";
    private static final String CUSTOM_ACTION_STOP = "com.yee94.yuri.nsh.custom.STOP";

    private static final double SKIP_SECONDS = 15.0;
    private static final long WAKE_LOCK_TIMEOUT_MS = 30 * 60_000L;
    private static final long PAUSED_LOCK_RELEASE_DELAY_MS = 30_000L;
    private static final long PLAYBACK_STATE_MIN_INTERVAL_MS = 500L;

    private static volatile Handler mainHandler;
    private static final AtomicBoolean STARTING = new AtomicBoolean();
    private static volatile SpeechPlaybackBridge.MediaServiceHost host;
    private static volatile SpeechPlaybackBridge.MediaSnapshot latestSnapshot;
    private static volatile YuriMediaPlaybackService activeInstance;

    private static Handler main() {
        Handler existing = mainHandler;
        if (existing != null) return existing;
        Handler created = new Handler(Looper.getMainLooper());
        mainHandler = created;
        return created;
    }

    private static final SpeechPlaybackBridge.MediaServiceClient CLIENT = new SpeechPlaybackBridge.MediaServiceClient() {
        @Override
        public void setHost(SpeechPlaybackBridge.MediaServiceHost nextHost) {
            host = nextHost;
        }

        @Override
        public void update(Context context, SpeechPlaybackBridge.MediaSnapshot snapshot) {
            if (context == null || snapshot == null) return;
            latestSnapshot = snapshot;
            if (!snapshot.active) {
                stop(context);
                return;
            }
            YuriMediaPlaybackService service = activeInstance;
            if (service != null) {
                service.postSnapshot(snapshot);
                return;
            }
            if (STARTING.compareAndSet(false, true)) {
                Context appContext = context.getApplicationContext();
                Intent intent = new Intent(appContext, YuriMediaPlaybackService.class).setAction(ACTION_UPDATE);
                try {
                    appContext.startForegroundService(intent);
                } catch (RuntimeException error) {
                    STARTING.set(false);
                    Log.w(TAG, "Unable to start media foreground service", error);
                }
            }
        }

        @Override
        public void stop(Context context) {
            latestSnapshot = null;
            STARTING.set(false);
            YuriMediaPlaybackService service = activeInstance;
            if (service != null) {
                service.postStop();
            } else if (context != null) {
                try {
                    context.getApplicationContext().stopService(
                            new Intent(context.getApplicationContext(), YuriMediaPlaybackService.class));
                } catch (RuntimeException ignored) {
                    // Best-effort cleanup when service is not running.
                }
            }
        }
    };

    /** Invoked by SpeechPlaybackBridge to bind the process-local media service client. */
    static SpeechPlaybackBridge.MediaServiceClient client() {
        return CLIENT;
    }

    private MediaSession mediaSession;
    private AudioManager audioManager;
    private AudioFocusRequest focusRequest;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private BroadcastReceiver noisyReceiver;

    private boolean foregroundStarted;
    private boolean hasAudioFocus;
    private boolean resumeOnFocusGain;
    private boolean destroyed;

    private String lastMetadataTitle;
    private String lastMetadataSubtitle;
    private long lastMetadataDurationMs = Long.MIN_VALUE;
    private String lastNotificationStatus;
    private String lastNotificationTitle;
    private String lastNotificationSubtitle;
    private int lastPlaybackState = PlaybackState.STATE_NONE;
    private double lastPlaybackRate = -1.0;
    private long lastPlaybackPositionMs = -1L;
    private long lastPlaybackStateSyncMs;

    private final Runnable releaseIdleLocks = this::releaseLocks;

    private final AudioManager.OnAudioFocusChangeListener focusListener = focusChange -> {
        SpeechPlaybackBridge.MediaServiceHost target = host;
        switch (focusChange) {
            case AudioManager.AUDIOFOCUS_LOSS:
                hasAudioFocus = false;
                resumeOnFocusGain = false;
                if (target != null) {
                    target.onMediaDuck(false);
                    target.onMediaPause();
                }
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                hasAudioFocus = false;
                SpeechPlaybackBridge.MediaSnapshot current = latestSnapshot;
                resumeOnFocusGain = current != null
                        && ("playing".equals(current.status) || "buffering".equals(current.status) || "loading".equals(current.status));
                if (target != null) target.onMediaPause();
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                if (target != null) target.onMediaDuck(true);
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                hasAudioFocus = true;
                if (target != null) {
                    target.onMediaDuck(false);
                    if (resumeOnFocusGain) {
                        resumeOnFocusGain = false;
                        target.onMediaResume();
                    }
                }
                break;
            default:
                break;
        }
    };

    @Override
    @SuppressWarnings("deprecation")
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        STARTING.set(false);
        ensureChannel();
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        AudioAttributes focusAttrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
        focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(focusAttrs)
                .setAcceptsDelayedFocusGain(false)
                .setOnAudioFocusChangeListener(focusListener, main())
                .build();

        PowerManager powerManager = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (powerManager != null) {
            wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "YuriNsh:TtsMediaPlayback");
            wakeLock.setReferenceCounted(false);
        }
        WifiManager wifiManager = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wifiManager != null) {
            int wifiMode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                    ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                    : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
            wifiLock = wifiManager.createWifiLock(wifiMode, "YuriNsh:TtsMediaWifi");
            wifiLock.setReferenceCounted(false);
        }

        mediaSession = new MediaSession(this, "YuriTTS");
        mediaSession.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() {
                SpeechPlaybackBridge.MediaServiceHost target = host;
                if (target != null) {
                    requestAudioFocus();
                    target.onMediaResume();
                }
            }

            @Override public void onPause() {
                resumeOnFocusGain = false;
                SpeechPlaybackBridge.MediaServiceHost target = host;
                if (target != null) target.onMediaPause();
            }

            @Override public void onStop() {
                handleStopAction();
            }

            @Override public void onRewind() {
                SpeechPlaybackBridge.MediaServiceHost target = host;
                if (target != null) target.onMediaSeekBy(-SKIP_SECONDS);
            }

            @Override public void onFastForward() {
                SpeechPlaybackBridge.MediaServiceHost target = host;
                if (target != null) target.onMediaSeekBy(SKIP_SECONDS);
            }

            @Override public void onSkipToPrevious() {
                SpeechPlaybackBridge.MediaServiceHost target = host;
                if (target != null) target.onMediaSeekBy(-SKIP_SECONDS);
            }

            @Override public void onSkipToNext() {
                SpeechPlaybackBridge.MediaServiceHost target = host;
                if (target != null) target.onMediaSeekBy(SKIP_SECONDS);
            }

            @Override public void onSeekTo(long posMs) {
                SpeechPlaybackBridge.MediaServiceHost target = host;
                if (target != null) target.onMediaSeekTo(Math.max(0L, posMs) / 1000.0);
            }

            @Override public void onCustomAction(String action, Bundle extras) {
                if (CUSTOM_ACTION_REWIND.equals(action)) {
                    onRewind();
                } else if (CUSTOM_ACTION_FAST_FORWARD.equals(action)) {
                    onFastForward();
                } else if (CUSTOM_ACTION_STOP.equals(action)) {
                    handleStopAction();
                }
            }
        }, main());
        mediaSession.setActive(true);
        registerNoisyReceiver();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_UPDATE : intent.getAction();
        SpeechPlaybackBridge.MediaSnapshot snapshot = latestSnapshot;
        // Always satisfy startForegroundService contract before processing stop/pause intents.
        if (!foregroundStarted) {
            SpeechPlaybackBridge.MediaSnapshot bootstrap = snapshot != null
                    ? snapshot
                    : new SpeechPlaybackBridge.MediaSnapshot(false, false, "loading", "Yuri", "", 0.0, 0.0, null, 1.0);
            promoteForeground(buildNotification(bootstrap));
        }

        if (ACTION_STOP.equals(action)) {
            handleStopAction();
            return START_NOT_STICKY;
        }
        if (ACTION_PLAY_PAUSE.equals(action)) {
            SpeechPlaybackBridge.MediaServiceHost target = host;
            if (target != null) {
                if (snapshot != null && "paused".equals(snapshot.status)) {
                    requestAudioFocus();
                    target.onMediaResume();
                } else {
                    resumeOnFocusGain = false;
                    target.onMediaPause();
                }
            }
            return START_NOT_STICKY;
        }
        if (ACTION_REWIND.equals(action)) {
            SpeechPlaybackBridge.MediaServiceHost target = host;
            if (target != null) target.onMediaSeekBy(-SKIP_SECONDS);
            return START_NOT_STICKY;
        }
        if (ACTION_FAST_FORWARD.equals(action)) {
            SpeechPlaybackBridge.MediaServiceHost target = host;
            if (target != null) target.onMediaSeekBy(SKIP_SECONDS);
            return START_NOT_STICKY;
        }

        if (snapshot == null || !snapshot.active) {
            stopSelfCleanly();
            return START_NOT_STICKY;
        }
        applySnapshotOnMain(snapshot);
        return START_NOT_STICKY;
    }

    private void postSnapshot(SpeechPlaybackBridge.MediaSnapshot snapshot) {
        main().post(() -> {
            if (!destroyed) applySnapshotOnMain(snapshot);
        });
    }

    private void postStop() {
        main().post(this::stopSelfCleanly);
    }

    private void handleStopAction() {
        resumeOnFocusGain = false;
        SpeechPlaybackBridge.MediaServiceHost target = host;
        if (target != null) target.onMediaStop();
        stopSelfCleanly();
    }

    private void applySnapshotOnMain(SpeechPlaybackBridge.MediaSnapshot snapshot) {
        if (destroyed) return;
        if (snapshot == null || !snapshot.active) {
            stopSelfCleanly();
            return;
        }

        boolean playingOrBuffering = "playing".equals(snapshot.status)
                || "buffering".equals(snapshot.status)
                || "loading".equals(snapshot.status);

        if ("playing".equals(snapshot.status) || "loading".equals(snapshot.status)) {
            if (!requestAudioFocus()) {
                SpeechPlaybackBridge.MediaServiceHost target = host;
                if (target != null) target.onMediaPause();
                return;
            }
        }

        // Hold WakeLock + WifiLock while actively playing, buffering, loading, or streaming/prefetching.
        if (playingOrBuffering || snapshot.streaming) {
            main().removeCallbacks(releaseIdleLocks);
            acquireLocks();
        } else {
            // Paused and not actively streaming: release locks after idle threshold to avoid battery drain.
            main().removeCallbacks(releaseIdleLocks);
            main().postDelayed(releaseIdleLocks, PAUSED_LOCK_RELEASE_DELAY_MS);
        }

        syncMetadata(snapshot);
        syncPlaybackState(snapshot);

        String resolvedTitle = resolveTitle(snapshot.title);
        String resolvedSubtitle = snapshot.subtitle == null ? "" : snapshot.subtitle.trim();
        boolean notificationChanged = !foregroundStarted
                || !Objects.equals(lastNotificationStatus, snapshot.status)
                || !Objects.equals(lastNotificationTitle, resolvedTitle)
                || !Objects.equals(lastNotificationSubtitle, resolvedSubtitle);
        if (notificationChanged) {
            lastNotificationStatus = snapshot.status;
            lastNotificationTitle = resolvedTitle;
            lastNotificationSubtitle = resolvedSubtitle;
            Notification notification = buildNotification(snapshot);
            if (!foregroundStarted) {
                promoteForeground(notification);
            } else {
                NotificationManager manager = getSystemService(NotificationManager.class);
                if (manager != null) {
                    try {
                        manager.notify(NOTIFICATION_ID, notification);
                    } catch (RuntimeException ignored) {
                        // Notification permission may have been revoked.
                    }
                }
            }
        }
    }

    private void syncMetadata(SpeechPlaybackBridge.MediaSnapshot snapshot) {
        if (mediaSession == null) return;
        String title = resolveTitle(snapshot.title);
        String subtitle = snapshot.subtitle == null ? "" : snapshot.subtitle.trim();
        long durationMs = snapshot.duration != null && snapshot.duration > 0
                ? Math.round(snapshot.duration * 1000.0)
                : -1L;
        if (Objects.equals(title, lastMetadataTitle)
                && Objects.equals(subtitle, lastMetadataSubtitle)
                && durationMs == lastMetadataDurationMs) {
            return;
        }
        lastMetadataTitle = title;
        lastMetadataSubtitle = subtitle;
        lastMetadataDurationMs = durationMs;
        MediaMetadata.Builder builder = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, title)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs);
        if (!subtitle.isEmpty()) {
            builder.putString(MediaMetadata.METADATA_KEY_ARTIST, subtitle);
            builder.putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, subtitle);
        }
        mediaSession.setMetadata(builder.build());
    }

    private void syncPlaybackState(SpeechPlaybackBridge.MediaSnapshot snapshot) {
        if (mediaSession == null) return;
        int pbState = mapPlaybackState(snapshot.status);
        long nowMs = SystemClock.elapsedRealtime();
        long positionMs = Math.max(0L, Math.round(snapshot.position * 1000.0));
        long expectedPosMs = lastPlaybackPositionMs >= 0 && lastPlaybackState == PlaybackState.STATE_PLAYING
                ? lastPlaybackPositionMs + Math.round((nowMs - lastPlaybackStateSyncMs) * Math.max(0.0, lastPlaybackRate))
                : lastPlaybackPositionMs;
        boolean jumped = lastPlaybackPositionMs < 0 || Math.abs(positionMs - expectedPosMs) > 900L;
        boolean stateOrRateChanged = pbState != lastPlaybackState || Math.abs(snapshot.rate - lastPlaybackRate) > 0.001;
        if (!stateOrRateChanged && !jumped && (nowMs - lastPlaybackStateSyncMs) < PLAYBACK_STATE_MIN_INTERVAL_MS) {
            return;
        }
        lastPlaybackState = pbState;
        lastPlaybackRate = snapshot.rate;
        lastPlaybackPositionMs = positionMs;
        lastPlaybackStateSyncMs = nowMs;

        long actions = PlaybackState.ACTION_PLAY
                | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_STOP
                | PlaybackState.ACTION_REWIND
                | PlaybackState.ACTION_FAST_FORWARD
                | PlaybackState.ACTION_SEEK_TO;
        long bufferedMs = Math.max(positionMs, Math.round(snapshot.buffered * 1000.0));
        float speed = pbState == PlaybackState.STATE_PLAYING ? (float) snapshot.rate : 0.0f;

        PlaybackState state = new PlaybackState.Builder()
                .setActions(actions)
                .setState(pbState, positionMs, speed, nowMs)
                .setBufferedPosition(bufferedMs)
                .addCustomAction(CUSTOM_ACTION_REWIND, "-15s", android.R.drawable.ic_media_rew)
                .addCustomAction(CUSTOM_ACTION_FAST_FORWARD, "+15s", android.R.drawable.ic_media_ff)
                .addCustomAction(CUSTOM_ACTION_STOP, "Stop", android.R.drawable.ic_menu_close_clear_cancel)
                .build();
        mediaSession.setPlaybackState(state);
    }

    private static int mapPlaybackState(String status) {
        if (status == null) return PlaybackState.STATE_NONE;
        switch (status) {
            case "playing": return PlaybackState.STATE_PLAYING;
            case "paused": return PlaybackState.STATE_PAUSED;
            case "loading":
            case "buffering": return PlaybackState.STATE_BUFFERING;
            case "error": return PlaybackState.STATE_ERROR;
            default: return PlaybackState.STATE_STOPPED;
        }
    }

    private Notification buildNotification(SpeechPlaybackBridge.MediaSnapshot snapshot) {
        String title = resolveTitle(snapshot.title);
        String subtitle = snapshot.subtitle == null ? "" : snapshot.subtitle.trim();
        boolean paused = "paused".equals(snapshot.status);
        boolean ongoing = "playing".equals(snapshot.status)
                || "buffering".equals(snapshot.status)
                || "loading".equals(snapshot.status);

        Intent launch = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Action rewindAction = new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_rew),
                "-15s",
                servicePendingIntent(ACTION_REWIND, 1)).build();
        Notification.Action playPauseAction = new Notification.Action.Builder(
                Icon.createWithResource(this, paused ? android.R.drawable.ic_media_play : android.R.drawable.ic_media_pause),
                paused ? "Play" : "Pause",
                servicePendingIntent(ACTION_PLAY_PAUSE, 2)).build();
        Notification.Action forwardAction = new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_ff),
                "+15s",
                servicePendingIntent(ACTION_FAST_FORWARD, 3)).build();
        Notification.Action stopAction = new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                "Close",
                servicePendingIntent(ACTION_STOP, 4)).build();

        Notification.MediaStyle style = new Notification.MediaStyle()
                .setShowActionsInCompactView(0, 1, 2);
        if (mediaSession != null) {
            style.setMediaSession(mediaSession.getSessionToken());
        }

        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle(title)
                .setContentIntent(contentIntent)
                .setDeleteIntent(servicePendingIntent(ACTION_STOP, 5))
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_TRANSPORT)
                .setOnlyAlertOnce(true)
                .setOngoing(ongoing)
                .setShowWhen(false)
                .addAction(rewindAction)
                .addAction(playPauseAction)
                .addAction(forwardAction)
                .addAction(stopAction)
                .setStyle(style);
        if (!subtitle.isEmpty()) {
            builder.setContentText(subtitle);
        }
        return builder.build();
    }

    private PendingIntent servicePendingIntent(String action, int requestCode) {
        Intent intent = new Intent(this, YuriMediaPlaybackService.class).setAction(action);
        return PendingIntent.getService(
                this, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private void promoteForeground(Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foregroundStarted = true;
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to promote media foreground service", error);
        }
    }

    private void ensureChannel() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Media playback", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Yuri voice playback controls");
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setShowBadge(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    private boolean requestAudioFocus() {
        if (hasAudioFocus) return true;
        if (audioManager == null || focusRequest == null) return true;
        try {
            int result = audioManager.requestAudioFocus(focusRequest);
            hasAudioFocus = (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED);
            return hasAudioFocus;
        } catch (RuntimeException error) {
            return true;
        }
    }

    private void abandonAudioFocus() {
        hasAudioFocus = false;
        resumeOnFocusGain = false;
        if (audioManager == null || focusRequest == null) return;
        try {
            audioManager.abandonAudioFocusRequest(focusRequest);
        } catch (RuntimeException ignored) {
            // Focus may already be abandoned.
        }
    }

    private void acquireLocks() {
        try {
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
            }
        } catch (RuntimeException ignored) {
            // Best-effort CPU wake lock.
        }
        try {
            if (wifiLock != null && !wifiLock.isHeld()) {
                wifiLock.acquire();
            }
        } catch (RuntimeException ignored) {
            // Best-effort Wi-Fi lock.
        }
    }

    private void releaseLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (RuntimeException ignored) {}
        try {
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        } catch (RuntimeException ignored) {}
    }

    private void registerNoisyReceiver() {
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                    resumeOnFocusGain = false;
                    SpeechPlaybackBridge.MediaServiceHost target = host;
                    if (target != null) target.onMediaPause();
                }
            }
        };
        IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(receiver, filter);
            }
            noisyReceiver = receiver;
        } catch (RuntimeException error) {
            noisyReceiver = null;
        }
    }

    private void stopSelfCleanly() {
        main().removeCallbacks(releaseIdleLocks);
        releaseLocks();
        abandonAudioFocus();
        if (mediaSession != null) {
            try {
                mediaSession.setPlaybackState(new PlaybackState.Builder()
                        .setState(PlaybackState.STATE_STOPPED, 0L, 0f)
                        .build());
                mediaSession.setActive(false);
            } catch (RuntimeException ignored) {}
        }
        if (foregroundStarted) {
            foregroundStarted = false;
            try {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } catch (RuntimeException ignored) {}
        }
        stopSelf();
    }

    private static String resolveTitle(String title) {
        if (title == null) return "Yuri";
        String trimmed = title.trim();
        return trimmed.isEmpty() ? "Yuri" : trimmed;
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        if (activeInstance == this) activeInstance = null;
        STARTING.set(false);
        main().removeCallbacks(releaseIdleLocks);
        releaseLocks();
        abandonAudioFocus();
        BroadcastReceiver receiver = noisyReceiver;
        noisyReceiver = null;
        if (receiver != null) {
            try { unregisterReceiver(receiver); } catch (RuntimeException ignored) {}
        }
        if (mediaSession != null) {
            try { mediaSession.setActive(false); } catch (RuntimeException ignored) {}
            try { mediaSession.release(); } catch (RuntimeException ignored) {}
            mediaSession = null;
        }
        SpeechPlaybackBridge.MediaSnapshot pending = latestSnapshot;
        if (pending != null && pending.active) {
            latestSnapshot = null;
            SpeechPlaybackBridge.MediaServiceHost target = host;
            if (target != null) target.onMediaStop();
        }
        if (foregroundStarted) {
            foregroundStarted = false;
            try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (RuntimeException ignored) {}
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
