package com.yee94.yuri.nsh;

import android.Manifest;
import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.util.Size;
import android.view.Gravity;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;

import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * QR scan entry built on {@code android.hardware.camera2} + {@code ImageReader}; frames are
 * decoded by zxing core ({@link QrZxingDecoder}). Like iOS, a first scan asks for the camera
 * permission and continues into the scanner once it is granted. Camera start/stop is
 * serialized and never begins after cancellation; the dialog and the result always run on the
 * UI thread.
 */
public final class QrScanner {
    /** Decodes one QR code from the luma plane of a YUV_420_888 frame, or null. */
    public interface Decoder {
        String decode(byte[] luminance, int width, int height, int rowStride) throws Exception;
    }

    public interface Result {
        /** Exactly one of the two arguments is non-null. */
        void complete(String value, String failure);
    }

    private static final int PERMISSION_REQUEST = 0x5953;
    private static final Decoder DECODER = new QrZxingDecoder();
    private static final Object LOCK = new Object();
    private static PendingPermission permission;
    private static Session active;

    private QrScanner() {}

    private static final class PendingPermission {
        final Activity activity;
        final String backLabel;
        final Result result;

        PendingPermission(Activity activity, String backLabel, Result result) {
            this.activity = activity;
            this.backLabel = backLabel;
            this.result = result;
        }
    }

    public static void scan(Activity activity, String backLabel, Result result) {
        NativeHandlers.post(() -> begin(activity, backLabel, result));
    }

    private static void begin(Activity activity, String backLabel, Result result) {
        if (activity.isFinishing() || activity.isDestroyed()) {
            result.complete(null, "camera_scan_cancelled");
            return;
        }
        if (active != null) {
            result.complete(null, "camera_scan_busy");
            return;
        }
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            active = new Session(activity, backLabel, DECODER, (value, failure) -> {
                active = null;
                result.complete(value, failure);
            });
            active.start();
            return;
        }
        synchronized (LOCK) {
            if (permission != null) {
                result.complete(null, "camera_scan_busy");
                return;
            }
            permission = new PendingPermission(activity, backLabel, result);
        }
        try {
            activity.requestPermissions(new String[] {Manifest.permission.CAMERA}, PERMISSION_REQUEST);
        } catch (RuntimeException failure) {
            onRequestPermissionsResult(PERMISSION_REQUEST, new int[0]);
        }
    }

    /** MainActivity.onRequestPermissionsResult handoff; returns whether this scanner owned the request. */
    public static boolean onRequestPermissionsResult(int requestCode, int[] grantResults) {
        if (requestCode != PERMISSION_REQUEST) return false;
        PendingPermission pending;
        synchronized (LOCK) {
            pending = permission;
            permission = null;
        }
        if (pending == null) return true;
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (granted) begin(pending.activity, pending.backLabel, pending.result);
        else pending.result.complete(null, "camera_permission_denied");
        return true;
    }

    static void cancel(Activity activity) {
        NativeHandlers.post(() -> {
            PendingPermission pending = null;
            synchronized (LOCK) {
                if (permission != null && permission.activity == activity) {
                    pending = permission;
                    permission = null;
                }
            }
            if (pending != null) pending.result.complete(null, "camera_scan_cancelled");
            if (active != null && active.activity == activity) active.finish(null);
        });
    }

    private static final class Session {
        private final Activity activity;
        private final Decoder decoder;
        private final Result result;
        private final HandlerThread thread = new HandlerThread("yuri-nsh-qr");
        private final Handler handler;
        private final Dialog dialog;
        private final SurfaceView preview;
        private final FrameLayout container;
        private CameraDevice device;
        private CameraCaptureSession capture;
        private ImageReader reader;
        private final AtomicBoolean finished = new AtomicBoolean();
        private CameraCharacteristics characteristics;
        private Size previewSize;
        private Size decodeSize;
        private byte[] luminance;
        private long nextDecodeAt;
        /** Touched only on the camera thread: an in-flight open still needs its callback to close the device. */
        private boolean opening;

        Session(Activity activity, String backLabel, Decoder decoder, Result result) {
            this.activity = activity;
            this.decoder = decoder;
            this.result = result;
            thread.start();
            handler = new Handler(thread.getLooper());
            preview = new SurfaceView(activity);
            container = new FrameLayout(activity);
            container.setBackgroundColor(Color.BLACK);
            container.addView(preview, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
            container.addView(new Viewfinder(activity), new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            ScanBack back = new ScanBack(activity);
            back.setContentDescription(backLabel);
            FrameLayout.LayoutParams backParams = new FrameLayout.LayoutParams(dp(activity, 48), dp(activity, 48),
                Gravity.TOP | Gravity.START);
            backParams.setMarginStart(dp(activity, 16));
            backParams.topMargin = dp(activity, 12);
            container.addView(back, backParams);
            back.setOnClickListener(view -> finish(null));
            container.setOnApplyWindowInsetsListener((view, insets) -> {
                android.view.DisplayCutout cutout = insets.getDisplayCutout();
                int top = Math.max(insets.getSystemWindowInsetTop(), cutout == null ? 0 : cutout.getSafeInsetTop());
                int start = cutout == null ? 0 : view.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL
                    ? cutout.getSafeInsetRight() : cutout.getSafeInsetLeft();
                backParams.topMargin = top + dp(activity, 12);
                backParams.setMarginStart(start + dp(activity, 16));
                back.setLayoutParams(backParams);
                return insets;
            });
            container.addOnLayoutChangeListener((view, l, t, r, b, oldL, oldT, oldR, oldB) -> fitPreview());
            dialog = new Dialog(activity, android.R.style.Theme_Black_NoTitleBar_Fullscreen);
            dialog.setContentView(container);
            dialog.setOnCancelListener(ignored -> finish(null));
            dialog.setOnDismissListener(ignored -> finish(null));
        }

        void start() {
            CameraManager manager = (CameraManager) activity.getSystemService(Context.CAMERA_SERVICE);
            if (manager == null) { finish(null); return; }
            String cameraID;
            try {
                cameraID = selectCamera(manager);
                if (cameraID == null) { finish(null); return; }
                characteristics = manager.getCameraCharacteristics(cameraID);
                StreamConfigurationMap map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
                if (map != null) {
                    previewSize = pickSize(map.getOutputSizes(SurfaceHolder.class), null);
                    decodeSize = pickSize(map.getOutputSizes(ImageFormat.YUV_420_888), previewSize);
                }
                if (previewSize == null || decodeSize == null) { finish(null); return; }
            } catch (CameraAccessException | SecurityException | IllegalArgumentException failure) {
                finish(null);
                return;
            }
            preview.getHolder().setFixedSize(previewSize.getWidth(), previewSize.getHeight());
            preview.getHolder().addCallback(new SurfaceHolder.Callback() {
                @Override public void surfaceCreated(SurfaceHolder holder) {
                    Surface surface = holder.getSurface();
                    handler.post(() -> open(manager, cameraID, surface));
                }

                @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) { }

                @Override public void surfaceDestroyed(SurfaceHolder holder) { finish(null); }
            });
            try { dialog.show(); }
            catch (android.view.WindowManager.BadTokenException dismissed) { finish(null); }
        }

        private static String selectCamera(CameraManager manager) throws CameraAccessException {
            String fallback = null;
            for (String id : manager.getCameraIdList()) {
                Integer facing = manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING);
                if (Integer.valueOf(CameraCharacteristics.LENS_FACING_BACK).equals(facing)) return id;
                if (fallback == null) fallback = id;
            }
            return fallback;
        }

        /** Camera2 orients SurfaceView buffers. Size the visible layer from that oriented aspect. */
        private void fitPreview() {
            if (previewSize == null || preview.getDisplay() == null || finished.get()) return;
            int degrees;
            switch (preview.getDisplay().getRotation()) {
                case Surface.ROTATION_90: degrees = 90; break;
                case Surface.ROTATION_180: degrees = 180; break;
                case Surface.ROTATION_270: degrees = 270; break;
                default: degrees = 0;
            }
            Integer orientation = characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION);
            boolean front = Integer.valueOf(CameraCharacteristics.LENS_FACING_FRONT).equals(
                characteristics.get(CameraCharacteristics.LENS_FACING));
            boolean swap = ((orientation == null ? 0 : orientation) + (front ? -degrees : degrees)) % 180 != 0;
            int width = swap ? previewSize.getHeight() : previewSize.getWidth();
            int height = swap ? previewSize.getWidth() : previewSize.getHeight();
            float scale = Math.max((float) container.getWidth() / width, (float) container.getHeight() / height);
            FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) preview.getLayoutParams();
            int fittedWidth = Math.round(width * scale), fittedHeight = Math.round(height * scale);
            if (fittedWidth <= 0 || fittedHeight <= 0 || (params.width == fittedWidth && params.height == fittedHeight)) return;
            preview.setLayoutParams(new FrameLayout.LayoutParams(fittedWidth, fittedHeight, Gravity.CENTER));
        }

        private void open(CameraManager manager, String cameraID, Surface previewSurface) {
            if (finished.get() || !previewSurface.isValid()) return;
            try {
                reader = ImageReader.newInstance(decodeSize.getWidth(), decodeSize.getHeight(), ImageFormat.YUV_420_888, 2);
                reader.setOnImageAvailableListener(this::onFrame, handler);
                opening = true;
                manager.openCamera(cameraID, new CameraDevice.StateCallback() {
                    @Override public void onOpened(CameraDevice camera) {
                        opening = false;
                        device = camera;
                        if (finished.get()) { close(); return; }
                        createCapture(previewSurface);
                    }

                    @Override public void onDisconnected(CameraDevice camera) {
                        opening = false;
                        camera.close();
                        finish(null);
                        close();
                    }

                    @Override public void onError(CameraDevice camera, int error) {
                        opening = false;
                        camera.close();
                        finish(null);
                        close();
                    }
                }, handler);
            } catch (CameraAccessException | SecurityException | IllegalArgumentException failure) {
                opening = false;
                finish(null);
            }
        }

        private void createCapture(Surface previewSurface) {
            try {
                List<Surface> surfaces = new ArrayList<>();
                surfaces.add(previewSurface);
                surfaces.add(reader.getSurface());
                CaptureRequest.Builder builder = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                builder.addTarget(previewSurface);
                builder.addTarget(reader.getSurface());
                int[] focusModes = characteristics.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES);
                if (focusModes != null) for (int mode : focusModes) {
                    if (mode == CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE) {
                        builder.set(CaptureRequest.CONTROL_AF_MODE, mode);
                        break;
                    }
                }
                if (android.os.Build.VERSION.SDK_INT >= 31) {
                    int[] modes = characteristics.get(CameraCharacteristics.SCALER_AVAILABLE_ROTATE_AND_CROP_MODES);
                    if (modes != null) for (int mode : modes) {
                        if (mode == CaptureRequest.SCALER_ROTATE_AND_CROP_NONE) {
                            builder.set(CaptureRequest.SCALER_ROTATE_AND_CROP, mode);
                            break;
                        }
                    }
                }
                device.createCaptureSession(surfaces, new CameraCaptureSession.StateCallback() {
                    @Override public void onConfigured(CameraCaptureSession session) {
                        capture = session;
                        if (finished.get()) { close(); return; }
                        try {
                            session.setRepeatingRequest(builder.build(), null, handler);
                        } catch (CameraAccessException | IllegalStateException failure) {
                            finish(null);
                        }
                    }

                    @Override public void onConfigureFailed(CameraCaptureSession session) { finish(null); }
                }, handler);
            } catch (CameraAccessException | IllegalStateException | IllegalArgumentException failure) {
                finish(null);
            }
        }

        private void onFrame(ImageReader source) {
            Image image;
            try {
                image = source.acquireLatestImage();
            } catch (IllegalStateException closed) {
                return;
            }
            if (image == null) return;
            String value = null;
            try {
                long now = SystemClock.uptimeMillis();
                if (!finished.get() && now >= nextDecodeAt) {
                    nextDecodeAt = now + 80;
                    Image.Plane plane = image.getPlanes()[0];
                    ByteBuffer buffer = plane.getBuffer();
                    int capacity = plane.getRowStride() * image.getHeight();
                    if (luminance == null || luminance.length != capacity) luminance = new byte[capacity];
                    buffer.get(luminance, 0, Math.min(capacity, buffer.remaining()));
                    value = decoder.decode(luminance, image.getWidth(), image.getHeight(), plane.getRowStride());
                }
            } catch (Exception ignored) {
                // A single undecodable frame is not a scan failure.
            } finally {
                image.close();
            }
            if (value != null) finish(value);
        }

        /** Camera teardown stays on the camera thread; the dialog and the result return to the UI thread. */
        private void finish(String value) {
            if (!finished.compareAndSet(false, true)) return;
            handler.post(this::close);
            NativeHandlers.post(() -> {
                dialog.dismiss();
                result.complete(value, value == null ? "camera_scan_cancelled" : null);
            });
        }

        private void close() {
            if (capture != null) {
                try { capture.stopRepeating(); } catch (Exception ignored) { /* closing */ }
                capture.close();
                capture = null;
            }
            if (device != null) { device.close(); device = null; }
            if (reader != null) { reader.close(); reader = null; }
            if (!opening) thread.quitSafely();
        }
    }

    private static Size pickSize(Size[] sizes, Size preview) {
        if (sizes == null) return null;
        Size best = null;
        double bestScore = Double.POSITIVE_INFINITY;
        double ratio = preview == null ? 16.0 / 9 : (double) preview.getWidth() / preview.getHeight();
        for (Size size : sizes) {
            double aspect = (double) size.getWidth() / size.getHeight();
            double score = 3 * Math.abs(Math.log(aspect / ratio)) + Math.abs(Math.log(size.getWidth() / 1280.0));
            if (score < bestScore) { best = size; bestScore = score; }
        }
        return best;
    }

    private static int dp(Context context, float value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }

    private static final class ScanBack extends android.widget.ImageButton {
        private final Paint stroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path chevron = new Path();

        ScanBack(Context context) {
            super(context);
            GradientDrawable circle = new GradientDrawable();
            circle.setShape(GradientDrawable.OVAL);
            circle.setColor(0xAA202124);
            setBackground(new RippleDrawable(ColorStateList.valueOf(0x44FFFFFF), circle, null));
            stroke.setColor(Color.WHITE);
            stroke.setStyle(Paint.Style.STROKE);
            stroke.setStrokeWidth(dp(context, 2));
            stroke.setStrokeCap(Paint.Cap.ROUND);
            stroke.setStrokeJoin(Paint.Join.ROUND);
        }

        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            float x = getWidth() / 2f, y = getHeight() / 2f;
            float dx = dp(getContext(), 4) * (getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1 : 1);
            float dy = dp(getContext(), 7);
            chevron.reset();
            chevron.moveTo(x + dx, y - dy);
            chevron.lineTo(x - dx, y);
            chevron.lineTo(x + dx, y + dy);
            canvas.drawPath(chevron, stroke);
        }
    }

    private static final class Viewfinder extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path outside = new Path();
        private final Path corners = new Path();

        Viewfinder(Context context) {
            super(context);
            setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        }

        @Override protected void onSizeChanged(int width, int height, int oldWidth, int oldHeight) {
            float half = Math.min(Math.min(width, height) * .33f, dp(getContext(), 150));
            float x = width / 2f, y = height / 2f, radius = dp(getContext(), 16), arm = dp(getContext(), 32);
            outside.reset();
            outside.setFillType(Path.FillType.EVEN_ODD);
            outside.addRect(0, 0, width, height, Path.Direction.CW);
            outside.addRoundRect(new RectF(x - half, y - half, x + half, y + half), radius, radius, Path.Direction.CW);
            corners.reset();
            for (int horizontal : new int[] {-1, 1}) for (int vertical : new int[] {-1, 1}) {
                float cx = x + horizontal * half, cy = y + vertical * half;
                corners.moveTo(cx - horizontal * arm, cy);
                corners.lineTo(cx - horizontal * radius, cy);
                corners.quadTo(cx, cy, cx, cy - vertical * radius);
                corners.lineTo(cx, cy - vertical * arm);
            }
        }

        @Override protected void onDraw(Canvas canvas) {
            paint.setColor(0x72000000);
            paint.setStyle(Paint.Style.FILL);
            canvas.drawPath(outside, paint);
            paint.setColor(Color.WHITE);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(dp(getContext(), 3));
            paint.setStrokeCap(Paint.Cap.ROUND);
            canvas.drawPath(corners, paint);
        }
    }
}
