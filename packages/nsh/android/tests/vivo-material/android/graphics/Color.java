package android.graphics;

public class Color {
    public static final int WHITE = -1;
    public static int alpha(int color) { return color >>> 24; }
    public static float luminance(int color) { return (color & 255) / 255f; }
}
