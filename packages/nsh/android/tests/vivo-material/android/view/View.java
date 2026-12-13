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
    public boolean attached;
    public OnLayoutChangeListener layout;
    public OnAttachStateChangeListener attach;
    public void addOnLayoutChangeListener(OnLayoutChangeListener l) { layout = l; }
    public void removeOnLayoutChangeListener(OnLayoutChangeListener l) { if (layout == l) layout = null; }
    public void addOnAttachStateChangeListener(OnAttachStateChangeListener l) { attach = l; }
    public void removeOnAttachStateChangeListener(OnAttachStateChangeListener l) { if (attach == l) attach = null; }
    public boolean isAttachedToWindow() { return attached; }
    public boolean isHardwareAccelerated() { return true; }
    public void invalidate() {}
    public int width;
    public int height;
    public View parent;
    public View getParent() { return parent; }
    public boolean lit, shaping, refuseShape, rejectLight;
    public int updates;
    public float scale = 1f, glowX, shapeLeft;
    public void setMaterialBackgroundScale(float value) { scale = value; }
    public void setGlassEffectTimelineEnable(boolean enable) { lit = enable; }
    public void setGlassEffectTimelineLight(int color, float x, float y, float radius) {
        if (rejectLight) throw new UnsupportedOperationException();
        if (!lit) throw new AssertionError("light before activation");
        glowX = x;
        updates++;
    }
    public boolean setLiquidFusionEnabled(int type, boolean material, boolean enabled) {
        if (type != 1 || !material) throw new AssertionError("unexpected fusion mode");
        shaping = enabled;
        return true;
    }
    public boolean setLiquidFusionParams(float k, int count, float[] shapes) {
        if (shapes.length != 15 || !shaping || count != 1) throw new AssertionError("invalid outline");
        shapeLeft = shapes[0];
        return !refuseShape;
    }
    public Resources resources = new Resources();
    public boolean materialResult = true;
    public boolean regionThrows;
    public boolean iterationThrows;
    public boolean alphaThrows;
    public float alpha = 1, edge = 1, highlight = 1;
    public void setMaterialAlpha(float value) {
        if (alphaThrows) throw new IllegalStateException("alpha");
        alpha = value;
    }
    public void setGlassEffectInnerStrokeLight(int color, float strength, float rotation, float left, float right, int width, float saturation) { edge = strength; }
    public void setGlassEffectHighInnerStrokeLight(float strength, float rotation, float length, int width) { highlight = strength; }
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
    public void setGlassEffectCustomized(float intensity, float range) { calls.add("glass:" + intensity + "," + range); }
    public void chooseMaterialBlurIteration(int level) {
        calls.add("iteration:" + level);
        if (iterationThrows) throw new IllegalStateException("iteration");
    }
    public void clearMaterial() { calls.add("clear"); }
}
