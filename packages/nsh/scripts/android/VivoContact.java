package com.longbridge.nsh;

import android.view.View;
import java.lang.reflect.Method;

/** One contact per active glass plate. No overlay, bitmap, gesture ownership or JS move events. */
final class VivoContact {
    private static final Method timeline = VivoMaterial.optional("setGlassEffectTimelineEnable", boolean.class);
    private static final Method light = VivoMaterial.optional("setGlassEffectTimelineLight", int.class, float.class, float.class, float.class);
    private static final Method zoom = VivoMaterial.optional("setMaterialBackgroundScale", float.class);
    private static final Method fusion = VivoMaterial.optional("setLiquidFusionEnabled", int.class, boolean.class, boolean.class);
    private static final Method shapes = VivoMaterial.optional("setLiquidFusionParams", float.class, int.class, float[].class);
    private final View view;
    private boolean held, lit, scaled, dark, lightFailed, scaleFailed;
    private float x, y;
    private float[] outline;
    private boolean shaping, shapeFailed;

    VivoContact(View view) { this.view = view; }

    void down(float x, float y, boolean dark, boolean bar) {
        release();
        this.dark = dark;
        held = true;
        if (!scaleFailed && zoom != null) {
            scaled = call(zoom, 1.025f);
            scaleFailed = !scaled;
        }
        if (!lightFailed && timeline != null && light != null) {
            lit = call(timeline, true);
            lightFailed = !lit;
        }
        if (bar && !shapeFailed && fusion != null && shapes != null) {
            shaping = call(fusion, 1, true, true);
            shapeFailed = !shaping;
            if (shaping && outline == null) outline = new float[15];
        }
        update(x, y);
    }

    void move(float x, float y) {
        if (!held) return;
        if (x < 0 || y < 0 || x >= view.getWidth() || y >= view.getHeight()) { release(); return; }
        if ((lit || shaping) && (Math.abs(this.x - x) >= 4 || Math.abs(this.y - y) >= 4)) update(x, y);
    }

    private void update(float x, float y) {
        this.x = x;
        this.y = y;
        if (shaping) {
            // A shallow indentation on the far side lets the glass follow the contact.
            // Only the OEM mask moves. Item bounds and drag coordinates stay fixed.
            float w = view.getWidth(), h = view.getHeight();
            float at = Math.max(0, Math.min(1, x / w));
            outline[0] = h * .075f * at;
            outline[1] = h * .025f;
            outline[2] = w - h * .075f * (1 - at);
            outline[3] = h - outline[1];
            outline[4] = (outline[3] - outline[1]) * .5f;
            if (!call(shapes, 0f, 1, outline)) {
                shapeFailed = true;
                call(fusion, 1, true, false);
                shaping = false;
            }
        }
        if (!lit) return;
        float radius = Math.min(view.getWidth(), view.getHeight()) * .48f;
        // Offset the OEM glow from the surface center. Limit contrast on both themes.
        if (!call(light, dark ? 0x24ffffff : 0x16000000, x - view.getWidth() * .5f, y - view.getHeight() * .5f, radius)) {
            lightFailed = true;
            call(timeline, false);
            lit = false;
        }
    }

    void release() {
        if (!held) return;
        held = false;
        if (shaping) {
            outline[0] = outline[1] = 0;
            outline[2] = view.getWidth();
            outline[3] = view.getHeight();
            outline[4] = outline[3] * .5f;
            call(shapes, 0f, 1, outline);
            call(fusion, 1, true, false);
        }
        shaping = false;
        if (lit) call(timeline, false);
        if (scaled) call(zoom, 1f);
        lit = scaled = false;
    }

    private boolean call(Method method, Object... args) {
        try { return !Boolean.FALSE.equals(method.invoke(view, args)); }
        catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) { return false; }
    }
}
