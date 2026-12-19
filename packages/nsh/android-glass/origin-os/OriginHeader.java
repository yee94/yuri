package com.longbridge.nsh;

import android.graphics.RectF;
import android.os.Bundle;
import android.view.View;
import java.lang.reflect.Method;

/** OriginUI VToolbar's content-only gradient blur, without a solid mask or a glass rim. */
final class OriginHeader {
    private static final Method gradient = VivoMaterial.optional("setMaterialGradientAdd", Bundle.class);
    private static final Bundle stops = stops();

    private OriginHeader() {}

    private static Bundle stops() {
        Bundle values = new Bundle();
        // Two contiguous OEM segments aligned with OriginUI VTargetTopBarBase so content
        // behind the status bar and header actions blurs smoothly and fades to clear at the edge.
        float[] y = { .62f, .86f, .86f, 1f }, alpha = { 1f, .45f, .45f, 0f };
        for (int i = 0; i < 4; i++) {
            values.putFloat("gradientAddX" + i, 0f);
            values.putFloat("gradientAddAlphaX" + i, 0f);
            values.putFloat("gradientAddY" + i, y[i]);
            values.putFloat("gradientAddAlphaY" + i, alpha[i]);
        }
        return values;
    }

    static boolean supported() { return VivoMaterial.supported() && VivoMaterial.customize != null && gradient != null; }

    static boolean apply(View view, Method material, Method region) {
        if (VivoMaterial.customize == null || gradient == null) return false;
        try {
            if (Boolean.TRUE.equals(material.invoke(view, 0, 1)) && !Boolean.FALSE.equals(region.invoke(view,
                    new RectF(0, 0, view.getWidth(), view.getHeight()), 0f))) {
                VivoMaterial.customize.invoke(view, .05f, .4f, 0, 0f, 0, 0, 0f, 0, 0, 0f, 0, 1f, 0);
                gradient.invoke(view, stops);
                VivoMaterial.configureHeader(view, view.getAlpha());
                return true;
            }
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) {
            // The regular header fade stays visible if the ROM rejects any step.
        }
        VivoMaterial.clear(view);
        return false;
    }
}
