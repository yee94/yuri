package com.longbridge.nsh;

import android.view.View;

/**
 * HyperOS native menu spring expansion from the trigger anchor directly on the popup's own
 * Bionics / Classic glass View. On HyperOS 4 Bionics, modulates one reused 42-slot optics array
 * during expansion for live optical shimmer without mutating NSH's root Box child list.
 */
final class HyperMenuMorph {
    private static final long OPEN_MS = 280L;

    private HyperMenuMorph() {}

    static boolean supported(View view) {
        return view == null ? XiaomiMaterial.hasBlurApi() : XiaomiMaterial.supported(view);
    }

    static GlassMenuMorph.Session open(Box popup, boolean dark, float targetRadius, int background, Runnable onSettled) {
        if (!supported(popup)) return null;
        GlassMenuMorph.OpticalPulse pulse = null;
        if (XiaomiMaterial.isBionicsActive(popup)) {
            final float[] params = new float[42];
            final float w = popup.getWidth(), h = popup.getHeight();
            pulse = energy -> {
                if (popup.isAttachedToWindow()) {
                    XiaomiMaterial.updateMenuMorph(popup, true, dark, w, h, targetRadius, params, energy);
                }
            };
        }
        return GlassMenuMorph.openInPlace(popup, OPEN_MS, 0.42f, 0.32f, 0.86f, pulse, onSettled);
    }
}
