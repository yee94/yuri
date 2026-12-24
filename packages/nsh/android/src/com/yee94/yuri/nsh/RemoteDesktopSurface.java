package com.yee94.yuri.nsh;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.SurfaceTexture;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;

import com.longbridge.nsh.NshComponent;
import com.longbridge.nsh.NshComponentContext;
import com.longbridge.nsh.NshView;

import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Native zero-copy remote desktop video surface ({@code yuri.remoteDesktop.surface}).
 *
 * <p>Hosts a {@link TextureView} backed by a low-latency hardware {@link MediaCodec} decoder
 * ({@code video/avc} / {@code video/hevc}) outputting directly to the texture's {@link Surface},
 * plus a fallback {@link ImageView} for JPEG frames. Frames are pushed directly from
 * {@link RemoteDesktopBridge} via {@link RemoteDesktopBridge.SurfaceSink} with zero Base64 or
 * JS-bridge byte copies.
 */
public final class RemoteDesktopSurface implements NshComponent, RemoteDesktopBridge.SurfaceSink {
    private static final long KEYFRAME_REQUEST_COOLDOWN_MS = 1000L;

    interface Emitter {
        void emit(String name, Map<String, Object> body);
    }

    private final SurfaceContainer container;
    private final Emitter emit;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object decoderLock = new Object();

    private volatile String owner;
    private volatile boolean active = true;
    private volatile boolean destroyed;

    // Decoder state guarded by decoderLock
    private Surface outputSurface;
    private MediaCodec codec;
    private int activeCodecType; // 0x01 = H.264, 0x02 = HEVC
    private int configuredWidth;
    private int configuredHeight;
    private byte[] cachedVps;
    private byte[] cachedSps;
    private byte[] cachedPps;
    private boolean waitingForKeyframe = true;
    private long lastKeyframeRequestMs;
    private long presentationUs;
    private final ScheduledExecutorService outputWorker = Executors.newSingleThreadScheduledExecutor();
    private final MediaCodec.BufferInfo outputInfo = new MediaCodec.BufferInfo();
    private long renderedUs;
    private long lastProgressMs;
    private boolean drainScheduled;
    private volatile MediaCodec presentedCodec;

    // Presentation metadata guarded on main thread
    private int videoWidth;
    private int videoHeight;
    private int lastReportedWidth;
    private int lastReportedHeight;
    private boolean reportedFirstFrame;
    private volatile long presentationGeneration;

    private RemoteDesktopSurface(Context context, Emitter emit) {
        this.emit = emit;
        this.container = new SurfaceContainer(context);
    }

    /** Registers {@code yuri.remoteDesktop.surface} on the given NshView. */
    public static void install(NshView surface) {
        Context context = surface.getContext();
        surface.registerComponent("yuri.remoteDesktop.surface", new NshComponent.Factory() {
            @Override public NshComponent create(NshComponentContext component) {
                return new RemoteDesktopSurface(context, component::emit);
            }
        });
    }

    @Override public View view() {
        return container;
    }

    @Override public void setProp(String name, Object value) {
        if ("owner".equals(name)) {
            setOwner(value instanceof String ? (String) value : null);
        } else if ("active".equals(name) && value instanceof Boolean) {
            setActive((Boolean) value);
        }
    }

    @Override public void destroy() {
        destroyed = true;
        String previous = owner;
        owner = null;
        if (previous != null) RemoteDesktopBridge.unregisterSurface(previous, this);
        releaseDecoderAndSurface();
        outputWorker.shutdownNow();
        postMain(() -> {
            presentationGeneration++;
            container.clearBitmap();
        });
    }

    @Override public boolean isActive() {
        return active && !destroyed;
    }

    @Override public void resetPresentation() {
        synchronized (decoderLock) {
            releaseCodecLocked();
            clearParameterSetsLocked();
            waitingForKeyframe = true;
        }
        postMain(() -> {
            presentationGeneration++;
            videoWidth = 0;
            videoHeight = 0;
            lastReportedWidth = 0;
            lastReportedHeight = 0;
            reportedFirstFrame = false;
            container.clearBitmap();
            container.setVideoVisible(false);
            container.setImageVisible(false);
        });
    }

    private void setOwner(String next) {
        String normalized = (next != null && !next.isEmpty()) ? next : null;
        String previous = owner;
        if (normalized == null ? previous == null : normalized.equals(previous)) return;
        if (previous != null) RemoteDesktopBridge.unregisterSurface(previous, this);
        owner = normalized;
        resetPresentation();
        if (normalized != null && active && !destroyed) {
            RemoteDesktopBridge.registerSurface(normalized, this);
        }
    }

    private void setActive(boolean next) {
        if (active == next) return;
        active = next;
        if (!next) {
            synchronized (decoderLock) {
                releaseCodecLocked();
                clearParameterSetsLocked();
                waitingForKeyframe = true;
            }
            postMain(() -> {
                presentationGeneration++;
                reportedFirstFrame = false;
                container.clearBitmap();
                container.setVideoVisible(false);
                container.setImageVisible(false);
            });
        } else if (!destroyed) {
            synchronized (decoderLock) {
                waitingForKeyframe = true;
            }
            String currentOwner = owner;
            if (currentOwner != null) {
                RemoteDesktopBridge.registerSurface(currentOwner, this);
                requestKeyframeIfNeeded(true);
            }
        }
    }

    @Override public boolean deliverVideoFrame(
            int codecType,
            int flags,
            int width,
            int height,
            long seq,
            byte[] data,
            int offset,
            int length
    ) {
        if (!isActive() || data == null || length <= 0 || offset < 0 || offset + length > data.length) {
            return false;
        }
        if (codecType == 0x03) {
            return deliverJpegFrame(data, offset, length, width, height);
        }
        if (codecType != 0x01 && codecType != 0x02) {
            emitError("unsupported_codec");
            return false;
        }

        List<NaluSlice> slices = parseAnnexB(data, offset, length);
        if (slices.isEmpty()) return false;

        boolean isKeyframe = (flags & 0x01) != 0;
        byte[] newVps = null;
        byte[] newSps = null;
        byte[] newPps = null;
        boolean hasVcl = false;

        for (NaluSlice slice : slices) {
            if (slice.length <= 0) continue;
            int first = data[slice.offset] & 0xFF;
            if (codecType == 0x01) {
                int nalType = first & 0x1F;
                if (nalType == 7) newSps = copyWithStartCode(data, slice.offset, slice.length);
                else if (nalType == 8) newPps = copyWithStartCode(data, slice.offset, slice.length);
                else if (nalType == 5) {
                    isKeyframe = true;
                    hasVcl = true;
                } else if (nalType >= 1 && nalType <= 4) {
                    hasVcl = true;
                }
            } else {
                int nalType = (first >> 1) & 0x3F;
                if (nalType == 32) newVps = copyWithStartCode(data, slice.offset, slice.length);
                else if (nalType == 33) newSps = copyWithStartCode(data, slice.offset, slice.length);
                else if (nalType == 34) newPps = copyWithStartCode(data, slice.offset, slice.length);
                else if (nalType >= 16 && nalType <= 21) {
                    isKeyframe = true;
                    hasVcl = true;
                } else if (nalType <= 15) {
                    hasVcl = true;
                }
            }
        }

        synchronized (decoderLock) {
            if (!isActive() || outputSurface == null || !outputSurface.isValid()) {
                return false;
            }
            boolean paramsChanged = false;
            if (newVps != null && !Arrays.equals(newVps, cachedVps)) {
                cachedVps = newVps;
                paramsChanged = true;
            }
            if (newSps != null && !Arrays.equals(newSps, cachedSps)) {
                cachedSps = newSps;
                paramsChanged = true;
            }
            if (newPps != null && !Arrays.equals(newPps, cachedPps)) {
                cachedPps = newPps;
                paramsChanged = true;
            }

            boolean needReconfigure = codec == null
                    || activeCodecType != codecType
                    || configuredWidth != width
                    || configuredHeight != height
                    || paramsChanged;

            if (needReconfigure) {
                if (codecType == 0x01 && (cachedSps == null || cachedPps == null)) {
                    requestKeyframeIfNeeded(false);
                    return false;
                }
                if (codecType == 0x02 && (cachedVps == null || cachedSps == null || cachedPps == null)) {
                    requestKeyframeIfNeeded(false);
                    return false;
                }
                if (!configureCodecLocked(codecType, width, height)) {
                    requestKeyframeIfNeeded(false);
                    return false;
                }
                waitingForKeyframe = true;
            }

            if (!hasVcl) return false;
            if (waitingForKeyframe) {
                if (!isKeyframe) {
                    requestKeyframeIfNeeded(false);
                    return false;
                }
                waitingForKeyframe = false;
            }

            try {
                int inputIndex = codec.dequeueInputBuffer(10_000L);
                if (inputIndex < 0) {
                    drainOutputLocked();
                    inputIndex = codec.dequeueInputBuffer(5_000L);
                }
                if (inputIndex < 0) {
                    waitingForKeyframe = true;
                    requestKeyframeIfNeeded(false);
                    return false;
                }

                ByteBuffer inputBuffer = codec.getInputBuffer(inputIndex);
                if (inputBuffer == null) throw new IllegalStateException();
                inputBuffer.clear();
                if (inputBuffer.remaining() < length) {
                    // Reconfigure with larger input buffer budget if an unusually large IDR arrives.
                    releaseCodecLocked();
                    waitingForKeyframe = true;
                    requestKeyframeIfNeeded(false);
                    return false;
                }
                inputBuffer.put(data, offset, length);
                if (renderedUs == presentationUs) lastProgressMs = SystemClock.elapsedRealtime();
                presentationUs += 16_667L;
                int bufferFlags = isKeyframe ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0;
                codec.queueInputBuffer(inputIndex, 0, length, presentationUs, bufferFlags);
                scheduleDrainLocked(0);
                return true;
            } catch (IllegalStateException | IllegalArgumentException failure) {
                releaseCodecLocked();
                waitingForKeyframe = true;
                requestKeyframeIfNeeded(false);
                return false;
            }
        }

    }

    @Override public boolean deliverJpegFrame(byte[] data, int offset, int length, int width, int height) {
        if (!isActive() || data == null || length <= 0 || offset < 0 || offset + length > data.length) {
            return false;
        }
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, offset, length, bounds);
        int decodedW = bounds.outWidth;
        int decodedH = bounds.outHeight;
        if (decodedW <= 0 || decodedH <= 0 || decodedW > 4096 || decodedH > 4096) {
            emitError("decode_failed");
            return false;
        }
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
        Bitmap bitmap = BitmapFactory.decodeByteArray(data, offset, length, opts);
        if (bitmap == null) {
            emitError("decode_failed");
            return false;
        }
        final int finalW = width > 0 ? width : decodedW;
        final int finalH = height > 0 ? height : decodedH;
        synchronized (decoderLock) {
            if (codec != null) releaseCodecLocked();
        }
        final long gen = presentationGeneration;
        postMain(() -> {
            if (!isActive() || presentationGeneration != gen) {
                bitmap.recycle();
                return;
            }
            container.setVideoVisible(false);
            container.setImageVisible(true);
            container.showBitmap(bitmap);
            reportFrameDisplayed(finalW, finalH, "jpeg");
        });
        return true;
    }

    private boolean configureCodecLocked(int codecType, int width, int height) {
        releaseCodecLocked();
        String mime = codecType == 0x01 ? MediaFormat.MIMETYPE_VIDEO_AVC : MediaFormat.MIMETYPE_VIDEO_HEVC;
        MediaCodec next = null;
        try {
            next = MediaCodec.createDecoderByType(mime);
            MediaFormat format = MediaFormat.createVideoFormat(mime, width, height);
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, Math.max(width * height, 1024 * 1024));
            if (Build.VERSION.SDK_INT >= 30) {
                format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
            }
            if (codecType == 0x01) {
                format.setByteBuffer("csd-0", ByteBuffer.wrap(cachedSps));
                format.setByteBuffer("csd-1", ByteBuffer.wrap(cachedPps));
            } else {
                byte[] combined = new byte[cachedVps.length + cachedSps.length + cachedPps.length];
                System.arraycopy(cachedVps, 0, combined, 0, cachedVps.length);
                System.arraycopy(cachedSps, 0, combined, cachedVps.length, cachedSps.length);
                System.arraycopy(cachedPps, 0, combined, cachedVps.length + cachedSps.length, cachedPps.length);
                format.setByteBuffer("csd-0", ByteBuffer.wrap(combined));
            }
            next.configure(format, outputSurface, null, 0);
            next.start();
            codec = next;
            activeCodecType = codecType;
            configuredWidth = width;
            configuredHeight = height;
            return true;
        } catch (Exception failure) {
            if (next != null) {
                try { next.release(); } catch (RuntimeException ignored) { /* best-effort cleanup */ }
            }
            emitError("codec_init_failed");
            return false;
        }
    }

    // MediaCodec can finish the final frame after input has stopped. Only poll while a
    // submitted timestamp is outstanding, never on the UI or network reader thread.
    private void scheduleDrainLocked(int delayMs) {
        if (drainScheduled || !isActive()) return;
        drainScheduled = true;
        outputWorker.schedule(() -> {
            synchronized (decoderLock) {
                drainScheduled = false;
                if (codec == null || !isActive()) return;
                try {
                    drainOutputLocked();
                    if (renderedUs >= presentationUs) return;
                    if (SystemClock.elapsedRealtime() - lastProgressMs < 500) {
                        scheduleDrainLocked(3);
                        return;
                    }
                } catch (IllegalStateException | IllegalArgumentException failure) {
                    // Reset below, including on a decoder that stops producing output.
                }
                releaseCodecLocked();
                waitingForKeyframe = true;
                requestKeyframeIfNeeded(true);
            }
        }, delayMs, TimeUnit.MILLISECONDS);
    }

    private void drainOutputLocked() {
        int newest = -1;
        while (true) {
            int outIndex = codec.dequeueOutputBuffer(outputInfo, 0L);
            if (outIndex >= 0) {
                if (newest >= 0) codec.releaseOutputBuffer(newest, false);
                newest = outIndex;
                renderedUs = outputInfo.presentationTimeUs;
            } else if (outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                continue;
            } else {
                break;
            }
        }
        if (newest < 0) return;
        codec.releaseOutputBuffer(newest, true);
        lastProgressMs = SystemClock.elapsedRealtime();
        if (presentedCodec == codec) return;
        final MediaCodec source = codec;
        presentedCodec = source;
        final int width = configuredWidth, height = configuredHeight;
        final String name = activeCodecType == 1 ? "h264" : "hevc";
        postMain(() -> {
            if (!isActive() || presentedCodec != source) return;
            container.clearBitmap();
            container.setImageVisible(false);
            container.setVideoVisible(true);
            container.updateAspect(width, height);
            reportFrameDisplayed(width, height, name);
        });
    }

    private void releaseCodecLocked() {
        MediaCodec current = codec;
        codec = null;
        presentedCodec = null;
        renderedUs = presentationUs = 0;
        activeCodecType = 0;
        configuredWidth = 0;
        configuredHeight = 0;
        if (current != null) {
            try { current.stop(); } catch (RuntimeException ignored) { /* already stopped */ }
            try { current.release(); } catch (RuntimeException ignored) { /* already released */ }
        }
    }

    private void clearParameterSetsLocked() {
        cachedVps = null;
        cachedSps = null;
        cachedPps = null;
    }

    private void releaseDecoderAndSurface() {
        synchronized (decoderLock) {
            releaseCodecLocked();
            clearParameterSetsLocked();
            Surface s = outputSurface;
            outputSurface = null;
            if (s != null) {
                try { s.release(); } catch (RuntimeException ignored) { /* already released */ }
            }
        }
    }

    private void requestKeyframeIfNeeded(boolean force) {
        String currentOwner = owner;
        if (currentOwner == null) return;
        long now = SystemClock.elapsedRealtime();
        synchronized (decoderLock) {
            if (!force && now - lastKeyframeRequestMs < KEYFRAME_REQUEST_COOLDOWN_MS) return;
            lastKeyframeRequestMs = now;
        }
        RemoteDesktopBridge.requestKeyframe(currentOwner);
    }

    private void reportFrameDisplayed(int width, int height, String codecName) {
        if (width <= 0 || height <= 0) return;
        if (width != lastReportedWidth || height != lastReportedHeight) {
            lastReportedWidth = width;
            lastReportedHeight = height;
            Map<String, Object> size = new LinkedHashMap<>();
            size.put("width", width);
            size.put("height", height);
            emit.emit("size", size);
        }
        if (!reportedFirstFrame) {
            reportedFirstFrame = true;
            Map<String, Object> first = new LinkedHashMap<>();
            first.put("width", width);
            first.put("height", height);
            first.put("codec", codecName);
            emit.emit("firstFrame", first);
        }
    }

    private void emitError(String code) {
        postMain(() -> {
            if (destroyed) return;
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("code", code);
            emit.emit("error", body);
        });
    }

    private void postMain(Runnable runnable) {
        if (Looper.myLooper() == Looper.getMainLooper()) runnable.run();
        else main.post(runnable);
    }

    private static final class NaluSlice {
        final int offset;
        final int length;

        NaluSlice(int offset, int length) {
            this.offset = offset;
            this.length = length;
        }
    }

    private static List<NaluSlice> parseAnnexB(byte[] data, int offset, int length) {
        List<NaluSlice> slices = new ArrayList<>();
        int end = offset + length;
        int i = offset;
        int naluStart = -1;
        while (i < end) {
            int scLen = 0;
            if (i + 3 < end && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) {
                scLen = 4;
            } else if (i + 2 < end && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) {
                scLen = 3;
            }
            if (scLen > 0) {
                if (naluStart >= 0 && i > naluStart) {
                    slices.add(new NaluSlice(naluStart, i - naluStart));
                }
                i += scLen;
                naluStart = i;
            } else {
                i++;
            }
        }
        if (naluStart >= 0 && end > naluStart) {
            slices.add(new NaluSlice(naluStart, end - naluStart));
        }
        return slices;
    }

    private static byte[] copyWithStartCode(byte[] data, int offset, int length) {
        byte[] out = new byte[4 + length];
        out[0] = 0;
        out[1] = 0;
        out[2] = 0;
        out[3] = 1;
        System.arraycopy(data, offset, out, 4, length);
        return out;
    }

    private final class SurfaceContainer extends FrameLayout implements TextureView.SurfaceTextureListener {
        private final TextureView textureView;
        private final ImageView imageView;

        SurfaceContainer(Context context) {
            super(context);
            setBackgroundColor(0x00000000);
            setClickable(false);
            setFocusable(false);

            textureView = new TextureView(context);
            textureView.setOpaque(false);
            textureView.setSurfaceTextureListener(this);
            // TextureView must participate in layout before the first decoder buffer arrives.
            textureView.setAlpha(0f);
            LayoutParams texParams = new LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    Gravity.CENTER
            );
            addView(textureView, texParams);

            imageView = new ImageView(context);
            imageView.setScaleType(ImageView.ScaleType.FIT_CENTER);
            imageView.setBackgroundColor(0x00000000);
            imageView.setVisibility(View.GONE);
            addView(imageView, new LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
            ));
        }

        void setVideoVisible(boolean visible) {
            float next = visible ? 1f : 0f;
            if (textureView.getAlpha() != next) textureView.setAlpha(next);
        }

        void setImageVisible(boolean visible) {
            int next = visible ? View.VISIBLE : View.GONE;
            if (imageView.getVisibility() != next) imageView.setVisibility(next);
        }

        void showBitmap(Bitmap bitmap) {
            imageView.setImageBitmap(bitmap);
        }

        void clearBitmap() {
            imageView.setImageDrawable(null);
        }

        void updateAspect(int nextW, int nextH) {
            if (nextW <= 0 || nextH <= 0) return;
            if (videoWidth == nextW && videoHeight == nextH) return;
            videoWidth = nextW;
            videoHeight = nextH;
            applyAspectFit(getWidth(), getHeight());
        }

        private void applyAspectFit(int containerW, int containerH) {
            if (containerW <= 0 || containerH <= 0 || videoWidth <= 0 || videoHeight <= 0) return;
            double videoAspect = (double) videoWidth / (double) videoHeight;
            double viewAspect = (double) containerW / (double) containerH;
            int targetW;
            int targetH;
            if (videoAspect > viewAspect) {
                targetW = containerW;
                targetH = Math.max(1, (int) Math.round(containerW / videoAspect));
            } else {
                targetH = containerH;
                targetW = Math.max(1, (int) Math.round(containerH * videoAspect));
            }
            LayoutParams params = (LayoutParams) textureView.getLayoutParams();
            if (params.width != targetW || params.height != targetH || params.gravity != Gravity.CENTER) {
                params.width = targetW;
                params.height = targetH;
                params.gravity = Gravity.CENTER;
                textureView.setLayoutParams(params);
            }
        }

        @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) {
            super.onSizeChanged(w, h, oldw, oldh);
            applyAspectFit(w, h);
        }

        @Override protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            String currentOwner = owner;
            if (currentOwner != null && active && !destroyed) {
                RemoteDesktopBridge.registerSurface(currentOwner, RemoteDesktopSurface.this);
                requestKeyframeIfNeeded(true);
            }
        }

        @Override protected void onDetachedFromWindow() {
            synchronized (decoderLock) {
                releaseCodecLocked();
                waitingForKeyframe = true;
            }
            super.onDetachedFromWindow();
        }

        @Override public void onSurfaceTextureAvailable(SurfaceTexture surfaceTexture, int width, int height) {
            synchronized (decoderLock) {
                if (outputSurface != null) {
                    try { outputSurface.release(); } catch (RuntimeException ignored) { /* already released */ }
                }
                outputSurface = new Surface(surfaceTexture);
                waitingForKeyframe = true;
            }
            applyAspectFit(getWidth(), getHeight());
            requestKeyframeIfNeeded(true);
        }

        @Override public void onSurfaceTextureSizeChanged(SurfaceTexture surfaceTexture, int width, int height) {
            applyAspectFit(getWidth(), getHeight());
        }

        @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture surfaceTexture) {
            releaseDecoderAndSurface();
            return true;
        }

        @Override public void onSurfaceTextureUpdated(SurfaceTexture surfaceTexture) {
            // Frame rendered directly by MediaCodec into the SurfaceTexture.
        }
    }
}
