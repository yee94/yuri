package com.longbridge.nsh;

import android.graphics.RectF;
import android.os.Bundle;
import android.view.View;
import java.lang.reflect.Method;

/** OriginUI VToolbar's content-only gradient blur, without a solid mask or a glass rim. */
final class OriginHeader {
    private static final Method customize = VivoMaterial.optional("setMaterialCustomized",
            float.class, float.class, int.class, float.class, int.class, int.class, float.class, int.class,
            int.class, float.class, int.class, float.class, int.class);
    private static final Method gradient = VivoMaterial.optional("setMaterialGradientAdd", Bundle.class);
    private static final Bundle stops = stops();

    private OriginHeader() {}

    private static Bundle stops() {
        Bundle values = new Bundle();
        // VBlurParams.createDefaultMaterialGradientParam: fade the blur at the bottom edge.
        float[] y = { .74f, .9f, .9f, 1f }, alpha = { 1f, .6f, .6f, .02f };
        for (int i = 0; i < 4; i++) {
            values.putFloat("gradientAddX" + i, 0f);
            values.putFloat("gradientAddAlphaX" + i, 0f);
            values.putFloat("gradientAddY" + i, y[i]);
            values.putFloat("gradientAddAlphaY" + i, alpha[i]);
        }
        return values;
    }

    static boolean apply(View view, Method material, Method region) {
        if (customize == null || gradient == null) return false;
        try {
            if (Boolean.TRUE.equals(material.invoke(view, 0, 1)) && !Boolean.FALSE.equals(region.invoke(view,
                    new RectF(0, 0, view.getWidth(), view.getHeight()), 0f))) {
                customize.invoke(view, .05f, .4f, 0, 0f, 0, 0, 0f, 0, 0, 0f, 0, 1f, 0);
                gradient.invoke(view, stops);
                return true;
            }
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) {
            // The regular header fade stays visible if the ROM rejects any step.
        }
        VivoMaterial.clear(view);
        return false;
    }
}
