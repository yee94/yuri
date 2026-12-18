package com.longbridge.nsh;

/**
 * OriginOS native menu spring expansion from the trigger anchor directly on the popup's own
 * verified translucent glass View (409/411). Never mutates NSH's root Box child list.
 */
final class OriginMenuMorph {
    private static final long OPEN_MS = 250L;

    private OriginMenuMorph() {}

    static boolean supported() {
        return VivoMaterial.supported();
    }

    static void resetForTesting() {
        GlassMenuMorph.resetForTesting();
    }

    static GlassMenuMorph.Session open(Box popup, boolean dark, float targetRadius, Runnable onSettled) {
        if (!supported()) return null;
        return GlassMenuMorph.openInPlace(popup, OPEN_MS, 0.62f, 0.54f, 0.68f, false, null, onSettled);
    }
}
