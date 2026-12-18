package com.longbridge.nsh;

/**
 * OriginOS native menu spring expansion from the trigger anchor directly on the popup's own
 * verified translucent glass View (409/411). Never mutates NSH's root Box child list.
 */
final class OriginMenuMorph {
    private static final long OPEN_MS = 280L;

    private OriginMenuMorph() {}

    static boolean supported() {
        return VivoMaterial.supported();
    }

    static void resetForTesting() {
        GlassMenuMorph.resetForTesting();
    }

    static GlassMenuMorph.Session open(Box popup, boolean dark, float targetRadius, Runnable onSettled) {
        if (!supported()) return null;
        return GlassMenuMorph.openInPlace(popup, OPEN_MS, 0.36f, 0.26f, 0.82f, onSettled);
    }
}
