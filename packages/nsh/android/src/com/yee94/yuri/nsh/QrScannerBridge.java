package com.yee94.yuri.nsh;

import android.app.Activity;
import android.content.pm.PackageManager;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.util.Map;

/**
 * {@code camera.scan}: resolves a scanned pairing link, or rejects when the user cancels or
 * denies the camera. One scan at a time; the caller owns the camera dialog's lifetime.
 */
public final class QrScannerBridge {
    private final Activity activity;
    private NshView view;
    private NshHostReply pending;

    public QrScannerBridge(Activity activity, HostLeaseProvider leases, NshView view) {
        this.activity = activity;
        this.view = view;
    }

    public void install() {
        NshView target = view;
        if (target == null) return;
        target.handle("camera.canScan", (data, reply) ->
            reply.resolve(activity.getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)));
        target.handle("camera.scan", (data, reply) -> {
            Map<String, Object> args = ResourceJson.object(data);
            String label = args == null ? null : ResourceJson.text(args.get("backLabel"));
            scan(label == null || label.isBlank() ? activity.getString(android.R.string.cancel) : label, reply);
        });
    }

    /** Drops the pending call; the camera dialog still ends through its own cancel. */
    public void invalidate() {
        NshHostReply target;
        synchronized (this) {
            target = pending;
            pending = null;
        }
        if (target != null) target.reject("请求已取消");
        QrScanner.cancel(activity);
    }

    private void scan(String backLabel, NshHostReply reply) {
        synchronized (this) {
            if (view == null) {
                reply.reject(RuntimeHostScopeFailure.BACKGROUND);
                return;
            }
            if (pending != null) {
                reply.reject("camera_scan_busy");
                return;
            }
            pending = reply;
        }
        QrScanner.scan(activity, backLabel, (value, failure) -> {
            synchronized (this) {
                if (pending != reply) return;
                pending = null;
            }
            if (failure != null) reply.reject(failure);
            else reply.resolve(value);
        });
    }
}
