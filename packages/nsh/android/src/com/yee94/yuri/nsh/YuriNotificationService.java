package com.yee94.yuri.nsh;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import java.util.Map;
import java.util.Objects;

/**
 * User-enabled, notification-only foreground service for NSH Android.
 * Connects to `/api/notifications/native-stream` (direct LAN or E2EE Relay) without FCM/GMS.
 * Credentials live only in process memory and are cleared immediately on stop or host change.
 */
public final class YuriNotificationService extends Service {
    private static final String TAG = "YuriNshNotify";
    public static final String EXTRA_EXTERNAL_RECEIPT = "yuri.nsh.externalReceipt";
    public static final String EXTRA_EXTERNAL_VERSION = "yuri.nsh.externalVersion";

    private static final String CONNECTION_CHANNEL = "yuri.nsh.background";
    private static final String ALERT_CHANNEL = "yuri.nsh.local";
    private static final String ALERT_TAG_PREFIX = "yuri.nsh.bg:";
    private static final int SERVICE_ID = 91731;

    private static final Object STATE_LOCK = new Object();
    private static volatile NotificationStreamConfig requested;
    private static volatile boolean appVisible = true;
    private static volatile boolean streamConnected;
    private static volatile String connectedHostID;
    private static volatile String connectedAuthID;
    private static volatile Runnable statusListener;
    private static final NotificationExternalInbox EXTERNAL_INBOX = new NotificationExternalInbox();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final NotificationReconnect backoff = new NotificationReconnect();
    private NotificationStreamClient client;
    private ConnectivityManager connectivity;
    private NotificationStreamConfig config;
    private Map<String, String> labels;
    private String cursor = "";
    private String state = "connecting";
    private long readyAt;
    private int generation;
    private boolean useRelay;
    private boolean destroyed;
    private boolean networkRegistered;

    private final Runnable reconnect = this::connect;
    private final Runnable watchdog = new Runnable() {
        @Override
        public void run() {
            if (destroyed) return;
            if (client != null && client.idleMillis() > 90_000L) {
                failed(NotificationStreamClient.FailureKind.NETWORK);
            }
            main.postDelayed(this, 30_000L);
        }
    };
    private final ConnectivityManager.NetworkCallback networkCallback = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onAvailable(Network network) {
            main.post(() -> {
                if (!destroyed && client == null && config != null) {
                    main.removeCallbacks(reconnect);
                    connect();
                }
            });
        }

        @Override
        public void onLost(Network network) {
            main.post(() -> {
                if (!destroyed && !online()) failed(NotificationStreamClient.FailureKind.NETWORK);
            });
        }
    };

    public static NotificationExternalInbox externalInbox() {
        return EXTERNAL_INBOX;
    }

    public static void setStatusListener(Runnable listener) {
        statusListener = listener;
    }

    public static void setAppVisible(boolean visible) {
        appVisible = visible;
    }

    public static boolean isConnectedFor(NotificationHostScope scope) {
        if (scope == null || !streamConnected) return false;
        return Objects.equals(connectedHostID, scope.hostID)
                && Objects.equals(connectedAuthID, scope.authorizationID);
    }

    public static void configure(Context context, NotificationStreamConfig next) {
        if (context == null) return;
        Context appContext = context.getApplicationContext();
        synchronized (STATE_LOCK) {
            if (next == null) {
                requested = null;
                setConnected(false, null, null);
            } else {
                if (next.sameConfig(requested) && streamConnected) return;
                requested = next;
            }
        }
        Intent intent = new Intent(appContext, YuriNotificationService.class);
        if (next == null) {
            appContext.stopService(intent);
            return;
        }
        try {
            appContext.startForegroundService(intent);
        } catch (RuntimeException error) {
            // Android 12+ restricts background FGS starts; next foreground resume will retry.
            Log.w(TAG, "Unable to start notification foreground service", error);
        }
    }

    public static void stop(Context context) {
        configure(context, null);
    }

    public static void clearAuthorization(Context context, String connectionID, String authorizationID) {
        EXTERNAL_INBOX.clearForAuthorization(connectionID, authorizationID);
        NotificationStreamConfig current = requested;
        if (current != null && current.sameScope(connectionID, authorizationID)) {
            stop(context);
        }
    }

    private static void setConnected(boolean connected, String hostID, String authID) {
        boolean changed;
        synchronized (STATE_LOCK) {
            changed = streamConnected != connected
                    || !Objects.equals(connectedHostID, hostID)
                    || !Objects.equals(connectedAuthID, authID);
            streamConnected = connected;
            connectedHostID = connected ? hostID : null;
            connectedAuthID = connected ? authID : null;
        }
        if (changed) {
            Runnable listener = statusListener;
            if (listener != null) listener.run();
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        connectivity = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        if (connectivity != null) {
            try {
                connectivity.registerDefaultNetworkCallback(networkCallback);
                networkRegistered = true;
            } catch (RuntimeException ignored) {
                // Timed reconnect remains available.
            }
        }
        main.postDelayed(watchdog, 30_000L);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        NotificationStreamConfig next = requested;
        if (next == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        boolean changed = !next.sameConfig(config);
        if (changed) {
            cancelConnection();
            clearAlerts();
            config = next;
            labels = NotificationStreamConfig.labels(next.language);
            cursor = "";
            backoff.reset();
            useRelay = next.preferRelay || next.baseUrl.isEmpty();
            state = "connecting";
            setConnected(false, null, null);
        }
        createChannels();
        Notification ongoing = connectionNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(SERVICE_ID, ongoing, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(SERVICE_ID, ongoing);
        }
        if (changed) connect();
        return START_NOT_STICKY;
    }

    private String label(String key) {
        if (labels == null) return "Yuri";
        String value = labels.get(key);
        return value != null ? value : "Yuri";
    }

    private NotificationManager notifications() {
        return (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    }

    private void createChannels() {
        NotificationManager manager = notifications();
        if (manager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel ongoing = new NotificationChannel(
                CONNECTION_CHANNEL, label("service"), NotificationManager.IMPORTANCE_MIN);
        ongoing.setShowBadge(false);
        NotificationChannel alerts = new NotificationChannel(
                ALERT_CHANNEL, "Yuri", NotificationManager.IMPORTANCE_DEFAULT);
        alerts.setShowBadge(true);
        try {
            manager.createNotificationChannel(ongoing);
            manager.createNotificationChannel(alerts);
        } catch (RuntimeException ignored) {
            // Channel settings remain inspectable via NotificationSystem.
        }
    }

    private Notification connectionNotification() {
        Intent launch = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent content = PendingIntent.getActivity(
                this, SERVICE_ID, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CONNECTION_CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle(label("service"))
                .setContentText(label(state))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(content)
                .build();
    }

    private void setState(String nextState) {
        state = nextState;
        NotificationManager manager = notifications();
        if (manager == null || config == null) return;
        try {
            manager.notify(SERVICE_ID, connectionNotification());
        } catch (RuntimeException ignored) {
            // Best-effort status text refresh.
        }
    }

    private boolean online() {
        if (connectivity == null) return true;
        Network active = connectivity.getActiveNetwork();
        NetworkCapabilities caps = active == null ? null : connectivity.getNetworkCapabilities(active);
        return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    private void cancelConnection() {
        generation++;
        main.removeCallbacks(reconnect);
        NotificationStreamClient active = client;
        client = null;
        if (active != null) active.close();
    }

    private void connect() {
        if (destroyed || config == null) return;
        cancelConnection();
        if (!online()) {
            setConnected(false, null, null);
            setState("reconnecting");
            main.postDelayed(reconnect, 300_000L);
            return;
        }
        final int attempt = generation;
        final NotificationStreamConfig activeConfig = config;
        client = new NotificationStreamClient(activeConfig, useRelay, cursor, new NotificationStreamClient.Listener() {
            @Override
            public void onEvent(String id, Map<String, Object> event) {
                main.post(() -> {
                    if (destroyed || attempt != generation || config != activeConfig) return;
                    Object typeObj = event.get("type");
                    String type = typeObj instanceof String ? (String) typeObj : "";
                    if ("ready".equals(type)) {
                        readyAt = SystemClock.elapsedRealtime();
                        setConnected(true, activeConfig.connectionID, activeConfig.authorizationID);
                        setState("connected");
                        if (Boolean.TRUE.equals(event.get("gap")) && !appVisible) {
                            showGapAlert(id);
                        }
                    } else if ("notification".equals(type) && !id.equals(cursor)) {
                        if (!appVisible) showAlert(activeConfig, event, id);
                    } else {
                        return;
                    }
                    cursor = id;
                });
            }

            @Override
            public void onFailure(NotificationStreamClient.FailureKind failure) {
                main.post(() -> {
                    if (!destroyed && attempt == generation && config == activeConfig) {
                        failed(failure);
                    }
                });
            }
        });
    }

    private void failed(NotificationStreamClient.FailureKind failure) {
        if (destroyed || config == null) return;
        long healthyMillis = readyAt == 0L ? 0L : SystemClock.elapsedRealtime() - readyAt;
        readyAt = 0L;
        cancelConnection();
        setConnected(false, null, null);
        setState(failure.label);
        long delay = backoff.failed(failure.permanent, healthyMillis);
        // A paired relay remains reachable when the phone leaves the LAN.
        if (!useRelay && config.relay != null && !failure.permanent) {
            useRelay = true;
            delay = 0L;
        }
        long jittered = delay == 0L ? 0L : delay + (long) (Math.random() * delay * 0.2d);
        main.postDelayed(reconnect, jittered);
    }

    private void showGapAlert(String id) {
        NotificationManager manager = notifications();
        if (manager == null) return;
        String tag = ALERT_TAG_PREFIX + "gap";
        Intent launch = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int notificationId = tag.hashCode();
        PendingIntent content = PendingIntent.getActivity(
                this, notificationId, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(this, ALERT_CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle(label("service"))
                .setContentText(label("gap"))
                .setStyle(new Notification.BigTextStyle().bigText(label("gap")))
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_EVENT)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(content)
                .build();
        try {
            manager.notify(tag, notificationId, notification);
        } catch (RuntimeException ignored) {
            // Permission may have been revoked in system settings.
        }
    }

    private void showAlert(NotificationStreamConfig activeConfig, Map<String, Object> event, String id) {
        NotificationManager manager = notifications();
        if (manager == null) return;
        String rawTag = event.get("tag") instanceof String && !((String) event.get("tag")).isEmpty()
                ? (String) event.get("tag") : id;
        String tag = ALERT_TAG_PREFIX + rawTag;
        String kind = event.get("kind") instanceof String ? (String) event.get("kind") : "";
        String rawTitle = event.get("title") instanceof String && !((String) event.get("title")).trim().isEmpty()
                ? ((String) event.get("title")).trim() : "Yuri";
        String title = "error".equals(kind) ? label("error") : rawTitle;
        String body = event.get("body") instanceof String ? (String) event.get("body") : "";

        Intent launch = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        NotificationStreamConfig.Destination destination = NotificationStreamConfig.destinationFromEvent(event);
        if (destination != null) {
            String receipt = EXTERNAL_INBOX.record(activeConfig.connectionID, activeConfig.authorizationID, destination);
            if (receipt != null) {
                launch.putExtra(EXTRA_EXTERNAL_VERSION, 1);
                launch.putExtra(EXTRA_EXTERNAL_RECEIPT, receipt);
            }
        }
        int notificationId = tag.hashCode();
        PendingIntent content = PendingIntent.getActivity(
                this, notificationId, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, ALERT_CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_EVENT)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(content);
        if (!body.isEmpty()) {
            builder.setStyle(new Notification.BigTextStyle().bigText(body));
        }
        try {
            manager.notify(tag, notificationId, builder.build());
        } catch (RuntimeException ignored) {
            // Permission may have been revoked in system settings.
        }
    }

    private void clearAlerts() {
        NotificationManager manager = notifications();
        if (manager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
        try {
            StatusBarNotification[] active = manager.getActiveNotifications();
            if (active == null) return;
            for (StatusBarNotification entry : active) {
                String tag = entry.getTag();
                if (tag != null && tag.startsWith(ALERT_TAG_PREFIX)) {
                    manager.cancel(tag, entry.getId());
                }
            }
        } catch (RuntimeException ignored) {
            // Best-effort cleanup.
        }
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        cancelConnection();
        main.removeCallbacksAndMessages(null);
        if (networkRegistered && connectivity != null) {
            try { connectivity.unregisterNetworkCallback(networkCallback); } catch (RuntimeException ignored) { /* unregistered */ }
        }
        clearAlerts();
        setConnected(false, null, null);
        config = null;
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
