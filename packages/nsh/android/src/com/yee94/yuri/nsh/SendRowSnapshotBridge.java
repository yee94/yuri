package com.yee94.yuri.nsh;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Rect;
import android.view.View;
import android.view.ViewGroup;

import com.longbridge.nsh.NshComponent;
import com.longbridge.nsh.NshComponentContext;
import com.longbridge.nsh.NshView;

import java.util.Map;

final class SendRowSnapshotBridge {
    static void install(NshView surface) {
        surface.registerComponent("yuri.chat.sendRowSnapshot", context -> new Snapshot(surface.getContext(), context));
    }

    private static final class Snapshot extends View implements NshComponent {
        private final NshComponentContext context;
        private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
        private final Rect frame = new Rect();
        private final Runnable captureFrame = this::capture;
        private boolean attempted;
        private boolean destroyed;
        private boolean submittedToCanvas;
        private Bitmap bitmap;

        Snapshot(Context context, NshComponentContext component) {
            super(context);
            this.context = component;
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        }

        @Override public View view() { return this; }
        @Override public void setProp(String name, Object value) {}

        @Override protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            if (!attempted && !destroyed) postOnAnimation(captureFrame);
        }

        private void capture() {
            if (attempted || destroyed || !isAttachedToWindow()) return;
            attempted = true;
            // NSH renders the source and snapshot as the only two children of the flight row.
            View host = NativeHandlers.hostOf(this);
            if (host == null || !(NativeHandlers.ownerOf(this) instanceof ViewGroup parent) || parent.getChildCount() != 2) {
                context.emit("unavailable", Map.of());
                return;
            }
            View source = parent.getChildAt(parent.getChildAt(0) == host ? 1 : 0);
            int width = source.getWidth(), height = source.getHeight();
            if (width <= 0 || height <= 0) {
                context.emit("unavailable", Map.of());
                return;
            }
            double scale = Math.min(1, Math.sqrt(2_000_000d / ((double) width * height)));
            Bitmap snapshot = null;
            try {
                snapshot = Bitmap.createBitmap(Math.max(1, (int) (width * scale)), Math.max(1, (int) (height * scale)), Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(snapshot);
                canvas.scale((float) scale, (float) scale);
                source.draw(canvas);
            } catch (RuntimeException | OutOfMemoryError unavailable) {
                if (snapshot != null) snapshot.recycle();
                context.emit("unavailable", Map.of());
                return;
            }
            if (destroyed || !isAttachedToWindow()) {
                snapshot.recycle();
                return;
            }
            bitmap = snapshot;
            frame.set(0, 0, width, height);
            invalidate();
            float density = source.getResources().getDisplayMetrics().density;
            context.emit("ready", Map.of("width", width / density, "height", height / density));
        }

        @Override protected void onDraw(Canvas canvas) {
            if (bitmap == null) return;
            // A hardware Canvas can retain the bitmap in its display list after this call.
            submittedToCanvas = true;
            canvas.drawBitmap(bitmap, null, frame, paint);
        }

        @Override protected void onDetachedFromWindow() {
            releaseCapture();
            super.onDetachedFromWindow();
        }

        @Override public void destroy() {
            destroyed = true;
            releaseCapture();
        }

        private void releaseCapture() {
            removeCallbacks(captureFrame);
            Bitmap retired = bitmap;
            bitmap = null;
            if (retired != null && !submittedToCanvas) retired.recycle();
        }
    }
}
