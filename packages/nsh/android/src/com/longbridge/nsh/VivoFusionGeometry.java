package com.longbridge.nsh;

final class VivoFusionGeometry {
    private VivoFusionGeometry() {}

    // OriginOS reads all three slots even for a two-shape search bar. Bounds are local pixels.
    static float layout(float[] out, float width, float height, float titleWidth, float searchGap, float progress) {
        boolean header = titleWidth > 0;
        float gap = header ? (width - titleWidth) / 2 - height : searchGap;
        if (height <= 0 || gap < 0 || width <= height * 2 + gap) return -1;
        float reach = Math.min(gap, height * .45f) * progress;
        rect(out, 0, 0, height + reach / 2, height);
        float edge = height + gap - reach / 2;
        rect(out, 5, edge, header ? width - edge : width, height);
        if (header) rect(out, 10, width - height - reach / 2, width, height);
        else java.util.Arrays.fill(out, 10, 15, 0f);
        return reach;
    }

    private static void rect(float[] out, int i, float left, float right, float height) {
        out[i] = left;
        out[i+1] = 0;
        out[i+2] = right;
        out[i+3] = height;
        out[i+4] = Math.min(right-left, height) / 2;
    }
}
