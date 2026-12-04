package com.yee94.yuri.nsh;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.RenderNode;
import android.os.Bundle;
import android.view.View;
import android.widget.ImageView;

import com.longbridge.nsh.NshComponent;
import com.longbridge.nsh.NshComponentContext;

import java.io.File;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.concurrent.atomic.AtomicReference;

/** Runs the production view lifecycle with Android bitmaps and a hardware display list. */
public final class BitmapOwnershipInstrumentation extends Instrumentation {
    private int passed;

    @Override public void onCreate(Bundle args) { start(); }

    @Override public void onStart() {
        AtomicReference<Throwable> failure = new AtomicReference<>();
        runOnMainSync(() -> {
            try {
                rasterRejectsUnpublishedPixels();
                rasterClearsPublishedDrawable();
                snapshotRecyclesIfNeverDrawn();
                snapshotPreservesRecordedPixels();
            } catch (Throwable error) {
                failure.set(error);
            }
        });
        Bundle result = new Bundle();
        if (failure.get() == null) {
            result.putString("stream", "\nBitmapOwnershipInstrumentation: " + passed + " passed\n");
            finish(Activity.RESULT_OK, result);
        } else {
            result.putString("stream", "\n" + android.util.Log.getStackTraceString(failure.get()));
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    private ResourceRasterImageComponent.View raster() {
        return new ResourceRasterImageComponent.View(getTargetContext(), (lease, scope) -> null, (name, event) -> {});
    }

    private void rasterRejectsUnpublishedPixels() throws Exception {
        var view = raster();
        Class<?> type = Class.forName(ResourceRasterImageComponent.View.class.getName() + "$DecodeTask");
        var constructor = type.getDeclaredConstructor(ResourceRasterImageComponent.View.class, File.class, int.class);
        constructor.setAccessible(true);
        for (String rejection : new String[] {"applyResult", "cancel"}) {
            Object task = constructor.newInstance(view, new File("unused"), 0);
            Bitmap pixels = pixels();
            field(type, "result").set(task, decoded(pixels));
            method(type, rejection).invoke(task);
            check(pixels.isRecycled() && field(type, "result").get(task) == null,
                "Raster " + rejection + " must recycle unsubmitted pixels and clear the result");
        }
        passed++;
    }

    private void rasterClearsPublishedDrawable() throws Exception {
        var view = raster();
        ImageView image = (ImageView) field(view.getClass(), "image").get(view);
        Method show = method(view.getClass(), "show", ResourceRasterImageComponent.Decoded.class);
        Bitmap first = pixels();
        Bitmap second = pixels();
        show.invoke(view, decoded(first));
        check(image.getDrawable() != null, "Raster did not publish a drawable");
        show.invoke(view, decoded(second));
        check(!first.isRecycled(), "Replacing an ImageView drawable recycled published pixels");
        view.onDetachedFromWindow();
        check(image.getDrawable() == null && !second.isRecycled(), "Raster detach recycled published pixels or kept the drawable");
        passed++;
    }

    private View snapshot() throws Exception {
        Class<?> type = Class.forName(SendRowSnapshotBridge.class.getName() + "$Snapshot");
        var constructor = type.getDeclaredConstructor(Context.class, NshComponentContext.class);
        constructor.setAccessible(true);
        return (View) constructor.newInstance(getTargetContext(), null);
    }

    private void snapshotRecyclesIfNeverDrawn() throws Exception {
        View snapshot = snapshot();
        Bitmap pixels = pixels();
        Field bitmap = field(snapshot.getClass(), "bitmap");
        bitmap.set(snapshot, pixels);
        ((NshComponent) snapshot).destroy();
        check(bitmap.get(snapshot) == null && pixels.isRecycled(), "Undrawn snapshot must recycle pixels and clear its reference");
        passed++;
    }

    private void snapshotPreservesRecordedPixels() throws Exception {
        for (String retirement : new String[] {"onDetachedFromWindow", "destroy"}) {
            View snapshot = snapshot();
            Bitmap pixels = pixels();
            Field bitmap = field(snapshot.getClass(), "bitmap");
            bitmap.set(snapshot, pixels);
            ((android.graphics.Rect) field(snapshot.getClass(), "frame").get(snapshot)).set(0, 0, 2, 2);
            RenderNode node = new RenderNode("snapshot-ownership");
            node.setPosition(0, 0, 2, 2);
            var canvas = node.beginRecording();
            try {
                check(canvas.isHardwareAccelerated(), "Expected a hardware recording canvas");
                method(snapshot.getClass(), "onDraw", android.graphics.Canvas.class).invoke(snapshot, canvas);
            } finally {
                node.endRecording();
            }
            try {
                check(node.hasDisplayList(), "Snapshot draw did not record a display list");
                method(snapshot.getClass(), retirement).invoke(snapshot);
                check(bitmap.get(snapshot) == null && !pixels.isRecycled(), "Snapshot " + retirement + " recycled recorded pixels or kept its reference");
            } finally {
                node.discardDisplayList();
            }
        }
        passed++;
    }

    private static Bitmap pixels() { return Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888); }

    private static ResourceRasterImageComponent.Decoded decoded(Bitmap bitmap) {
        return new ResourceRasterImageComponent.Decoded(bitmap, bitmap.getWidth(), bitmap.getHeight());
    }

    private static Method method(Class<?> type, String name, Class<?>... arguments) throws Exception {
        Method method = type.getDeclaredMethod(name, arguments);
        method.setAccessible(true);
        return method;
    }

    private static Field field(Class<?> type, String name) throws Exception {
        Field field = type.getDeclaredField(name);
        field.setAccessible(true);
        return field;
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
