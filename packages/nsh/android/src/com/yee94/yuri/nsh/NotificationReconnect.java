package com.yee94.yuri.nsh;

/** Backoff resets only after a healthy stream, never merely after a socket opens. */
public final class NotificationReconnect {
    private int failures;

    public long failed(boolean permanent, long healthyMillis) {
        if (healthyMillis >= 30_000L) failures = 0;
        long delay = Math.min(300_000L, 2_000L << Math.min(failures++, 8));
        return permanent ? 300_000L : delay;
    }

    public void reset() {
        failures = 0;
    }
}
