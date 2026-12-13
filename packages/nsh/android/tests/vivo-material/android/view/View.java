package android.view;

import android.content.res.Resources;
import android.graphics.RectF;

import java.util.ArrayList;
import java.util.List;

/** Test double for the vivo-patched android.view.View material surface. */
public class View {
    public interface OnLayoutChangeListener {
        void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob);
    }
    public interface OnAttachStateChangeListener {
        void onViewAttachedToWindow(View v);
        void onViewDetachedFromWindow(View v);
    }
    public boolean attached, clipToOutline;
    public boolean getClipToOutline() { return clipToOutline; }
    public void setClipToOutline(boolean clip) { clipToOutline = clip; }
    public View parent;
    public float tx, sx = 1, sy = 1;
    public float opacity = 1, lens, dispersion;
    public boolean rejectLens;
    public void setAlpha(float value) { opacity = value; }
    public void setGlassEffectLensRefraction(float value) {
        if (rejectLens) throw new UnsupportedOperationException();
        lens = value;
    }
    public void setGlassEffectDispersion(float value) { dispersion = value; }
    public View getParent() { return parent; }
    public boolean isShown() { return attached; }
    public void setTranslationX(float x) { tx = x; }
    public void setScaleX(float x) { sx = x; }
    public void setScaleY(float y) { sy = y; }
    public OnLayoutChangeListener layout;
    public OnAttachStateChangeListener attach;
    public void addOnLayoutChangeListener(OnLayoutChangeListener l) { layout = l; }
    public void removeOnLayoutChangeListener(OnLayoutChangeListener l) { if (layout == l) layout = null; }
    public void addOnAttachStateChangeListener(OnAttachStateChangeListener l) { attach = l; }
    public void removeOnAttachStateChangeListener(OnAttachStateChangeListener l) { if (attach == l) attach = null; }
    public boolean isAttachedToWindow() { return attached; }
    public boolean isHardwareAccelerated() { return true; }
    public void invalidate() {}
    public int left;
    public int getLeft() { return left; }
    public int width;
    public int height;
    public Resources resources = new Resources();
    public boolean materialResult = true;
    public boolean regionThrows;
    public boolean iterationThrows;
    public boolean alphaThrows;
    public boolean rejectGradient;
    public void setMaterialCustomized(float radius, float saturation, int c1, float a1, int f1, int c2, float a2, int f2,
            int c3, float a3, int f3, float opacity, int blend) {
        if (a1 != 0 || a2 != 0 || a3 != 0) throw new AssertionError("opaque toolbar mask");
        calls.add("toolbar:" + radius + "," + saturation);
    }
    public void setMaterialGradientAdd(android.os.Bundle gradient) {
        if (rejectGradient) throw new UnsupportedOperationException();
        if (gradient.getFloat("gradientAddY0") > .5f || gradient.getFloat("gradientAddY1") != gradient.getFloat("gradientAddY2")
                || gradient.getFloat("gradientAddAlphaY1") != gradient.getFloat("gradientAddAlphaY2")
                || gradient.getFloat("gradientAddAlphaY2") > .3f) throw new AssertionError("abrupt toolbar fade");
        calls.add("gradient:" + gradient.getFloat("gradientAddAlphaY0") + "," + gradient.getFloat("gradientAddAlphaY3"));
    }
    public float alpha = 1, edge = 1, highlight = 1;
    public int rimWrites, rimWidth, highlightWidth;
    public boolean rejectRim;
    public void setMaterialAlpha(float value) {
        if (alphaThrows) throw new IllegalStateException("alpha");
        alpha = value;
    }
    public void setGlassEffectInnerStrokeLight(int color, float strength, float rotation, float left, float right, int width, float saturation) {
        if (rejectRim) throw new UnsupportedOperationException();
        edge = strength; rimWidth = width; rimWrites++;
    }
    public void setGlassEffectHighInnerStrokeLight(float strength, float rotation, float length, int width) { highlight = strength; highlightWidth = width; }
    public final List<String> calls = new ArrayList<>();

    public int getWidth() { return width; }
    public int getHeight() { return height; }
    public Resources getResources() { return resources; }

    public boolean setMaterial(int style, int contentType) {
        calls.add("material:" + style + "," + contentType);
        return style == 0 || materialResult;
    }

    public void setMaterialRegion(RectF rect, float radius) {
        calls.add("region:" + rect.right + "x" + rect.bottom + ",r=" + radius);
        if (regionThrows) throw new IllegalStateException("region");
    }
    public void setMaterialBlurRadius(float radius) { calls.add("blur:" + radius); }
    public void setGlassEffectCustomized(float intensity, float range) {
        // Exercise ROMs where setting a new lens profile replaces its previous lighting.
        if (parent != null) { edge = highlight = 0; rimWidth = highlightWidth = 0; }
        calls.add("glass:" + intensity + "," + range);
    }
    public void chooseMaterialBlurIteration(int level) {
        calls.add("iteration:" + level);
        if (iterationThrows) throw new IllegalStateException("iteration");
    }
    public void clearMaterial() { calls.add("clear"); }
    public boolean rejectGlass;
    public float[] optics;
    public void setPassWindowBlurEnabled(boolean pass) { calls.add("window:" + pass); }
    public void setMiViewBlurMode(int mode) { calls.add("view:" + mode); }
    public void setMiBackgroundBlurMode(int mode) { calls.add("background:" + mode); }
    public void setMiBackgroundBlurRadius(int r) { calls.add("radius:" + r); }
    public void setMiViewMaterialType(int type) { calls.add("type:" + type); }
    public void setMiGlassSdfMaxSize(float w, float h) { calls.add("size:" + w + "," + h); }
    public void setMiGlassBlurRadius(int small, int big) { calls.add("blur:" + small + "," + big); }
    public int glassWrites;
    public boolean setMiGlass(float[] params) {
        if (params == null || params.length != 42) throw new AssertionError("setMiGlass needs 42 slots");
        optics = params; glassWrites++; calls.add("glass42");
        return !rejectGlass;
    }
    public float[] gradientBlur;
    public boolean rejectBlurType, rejectGradientBlur, rejectEnhance;
    public void setMiBackgroundBlurEnhanceFlag(int flag, int mask) {
        if (rejectEnhance) throw new UnsupportedOperationException();
        calls.add("enhance:" + flag + "," + mask);
    }
    public void clearMiBackgroundBlendColor() { calls.add("blend:clear"); }
    public void setMiBackgroundBlurType(int type) {
        calls.add("btype:" + type);
        if (rejectBlurType && type != 0) throw new UnsupportedOperationException();
    }
    public void setBackgroundGradientBlurParams(float[] params, int mode) {
        if (rejectGradientBlur) throw new UnsupportedOperationException();
        gradientBlur = params;
        calls.add("gradblur:" + mode);
    }
}
