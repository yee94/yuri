package android.view;

import android.content.Context;
import android.content.res.Resources;
import android.graphics.RectF;

import java.util.ArrayList;
import java.util.List;

/** Test double for the vivo-patched android.view.View material surface. */
public class View {
    public static final int IMPORTANT_FOR_ACCESSIBILITY_NO = 2;
    public View() {}
    public View(Context context) {}
    public Context getContext() { return new Context(); }
    public int backgroundColor;
    public void setBackgroundColor(int color) { backgroundColor = color; }
    public ViewOutlineProvider outlineProvider;
    public final android.graphics.Outline lastOutline = new android.graphics.Outline();
    public int outlineInvalidations;
    public void setOutlineProvider(ViewOutlineProvider provider) { outlineProvider = provider; }
    public void invalidateOutline() {
        outlineInvalidations++;
        if (outlineProvider != null) outlineProvider.getOutline(this, lastOutline);
    }
    public void setImportantForAccessibility(int mode) {}
    public void setWillNotDraw(boolean willNotDraw) {}
    protected void onDetachedFromWindow() {}
    public float pivotX, pivotY;
    public void setPivotX(float x) { pivotX = x; }
    public void setPivotY(float y) { pivotY = y; }
    public float getScaleX() { return sx; }
    public float getScaleY() { return sy; }
    public int top;
    public int getTop() { return top; }
    public int windowX, windowY;
    public void getLocationInWindow(int[] out) { out[0] = windowX; out[1] = windowY; }
    public void layout(int l, int t, int r, int b) { left = l; top = t; width = r - l; height = b - t; }
    public final List<Runnable> posted = new ArrayList<>();
    public void postOnAnimation(Runnable action) { posted.add(action); }
    public void flushPosted() {
        List<Runnable> copy = new ArrayList<>(posted);
        posted.clear();
        for (Runnable r : copy) r.run();
    }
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
    public float getAlpha() { return opacity; }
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
        float y0 = gradient.getFloat("gradientAddY0"), y1 = gradient.getFloat("gradientAddY1"),
                y2 = gradient.getFloat("gradientAddY2"), y3 = gradient.getFloat("gradientAddY3");
        float a0 = gradient.getFloat("gradientAddAlphaY0"), a1 = gradient.getFloat("gradientAddAlphaY1"),
                a2 = gradient.getFloat("gradientAddAlphaY2"), a3 = gradient.getFloat("gradientAddAlphaY3");
        if (y0 <= 0f || y1 < y0 || y1 != y2 || y3 != 1f || a1 != a2 || a0 < a1 || a2 < a3 || a3 != 0f)
            throw new AssertionError("invalid toolbar gradient stops");
        calls.add("gradient:" + a0 + "," + a3);
    }
    public float alpha = 1, edge = 1, highlight = 1;
    public int rimWrites, rimWidth, highlightWidth;
    public boolean rejectRim;
    public int materialFps;
    public boolean materialFpsForced, forceUpdateBg = true, materialSuppressed;
    public void setMaterialFPS(int fps, boolean force) {
        materialFps = fps;
        materialFpsForced = force;
        calls.add("fps:" + fps + "," + force);
    }
    public void setMaterialForceUpdateBg(boolean force) {
        forceUpdateBg = force;
        calls.add("forceBg:" + force);
    }
    public void setMaterialUpdateSuppressed(boolean suppressed) {
        materialSuppressed = suppressed;
        calls.add("suppressed:" + suppressed);
    }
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
    public boolean g2Style, g2Algorithm;
    public void enableMaterialG2Style(boolean enabled) { g2Style = enabled; calls.add("g2:" + enabled); }
    public void setG2AlgorithmEnabled(boolean enabled) { g2Algorithm = enabled; calls.add("g2alg:" + enabled); }
    public boolean fusionEnabled, rejectFusion;
    public float fusionK, fusionSmooth;
    public int fusionCount, fusionUpdates;
    public float[] fusionShapes;
    public boolean setLiquidFusionEnabled(int contentType, boolean isMaterial, boolean enabled) {
        if (rejectFusion) return false;
        fusionEnabled = enabled;
        calls.add("fusion:" + contentType + "," + isMaterial + "," + enabled);
        return true;
    }
    public boolean setLiquidFusionParams(float k, int count, float[] shapes) {
        if (rejectFusion) return false;
        fusionK = k;
        fusionCount = count;
        fusionShapes = shapes == null ? null : shapes.clone();
        fusionUpdates++;
        return true;
    }
    public boolean setLiquidFusionSmoothRatio(float ratio) {
        fusionSmooth = ratio;
        return true;
    }
}
