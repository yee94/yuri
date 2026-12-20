package com.longbridge.nsh;

import android.graphics.Color;
import android.view.View;

/** Bound only to opted-in decorations. Never sample content or call the OEM API during draw. */
public final class AndroidGlass implements View.OnLayoutChangeListener, View.OnAttachStateChangeListener {
    public enum Provider {
        ORIGIN_OS(2, false) {
            boolean apply(View v, boolean dark, float r, boolean header, boolean menu) {
                return header ? VivoMaterial.applyHeader(v) : menu ? VivoMaterial.applyMenu(v, dark, r) : VivoMaterial.apply(v, dark, r);
            }
            void clear(View v) { VivoMaterial.clear(v); }
            boolean suppressesMenuFill(boolean menu, boolean dark) { return menu && dark; }
            boolean suppressesMenuBorder(boolean menu) { return menu; }
            @Override void setSuppressed(View v, boolean suppressed) { VivoMaterial.setSuppressed(v, suppressed); }
            @Override void setHeaderAlpha(View v, float alpha) { VivoMaterial.setHeaderAlpha(v, alpha); }
        },
        HYPER_OS(4, true) {
            boolean apply(View v, boolean dark, float r, boolean header, boolean menu) {
                return header ? XiaomiMaterial.applyHeader(v) : menu ? XiaomiMaterial.applyMenu(v, dark, r) : XiaomiMaterial.apply(v, dark, r);
            }
            void clear(View v) { XiaomiMaterial.clear(v); }
            boolean suppressesMenuFill(boolean menu, boolean dark) { return false; }
            boolean suppressesMenuBorder(boolean menu) { return false; }
        };

        final int fillDivisor;
        final boolean clipOutline;
        Provider(int fillDivisor, boolean clipOutline) {
            this.fillDivisor = fillDivisor;
            this.clipOutline = clipOutline;
        }
        abstract boolean apply(View view, boolean dark, float radius, boolean header, boolean menu);
        abstract void clear(View view);
        abstract boolean suppressesMenuFill(boolean menu, boolean dark);
        abstract boolean suppressesMenuBorder(boolean menu);
        void setSuppressed(View view, boolean suppressed) {}
        void setHeaderAlpha(View view, float alpha) {}
    }

    public static Provider provider(View view) {
        int width = view.getResources().getConfiguration().smallestScreenWidthDp;
        if (width <= 0 || width >= 600) return null;
        if (VivoMaterial.supported()) return Provider.ORIGIN_OS;
        if (XiaomiMaterial.supported(view)) return Provider.HYPER_OS;
        return null;
    }

    public static boolean supportsHeaderBlur(Provider provider) {
        if (provider == Provider.ORIGIN_OS) return OriginHeader.supported();
        if (provider == Provider.HYPER_OS) return HyperHeader.supported();
        return false;
    }

    public static boolean supportsSlider(Provider provider) {
        return supportsSlider(provider, null);
    }

    public static boolean supportsSlider(Provider provider, View view) {
        if (provider == Provider.ORIGIN_OS) return OriginSlider.supported();
        if (provider == Provider.HYPER_OS) return HyperSlider.supported(view);
        return false;
    }

    public static boolean supportsMenuMorph(Provider provider) {
        return supportsMenuMorph(provider, null);
    }

    public static boolean supportsMenuMorph(Provider provider, View view) {
        return GlassMenuMorph.supported(provider, view);
    }

    static GlassSlider createSlider(Provider provider, View view, boolean dark) {
        if (provider == Provider.ORIGIN_OS && OriginSlider.supported()) return new OriginSlider(dark);
        if (provider == Provider.HYPER_OS && HyperSlider.supported(view)) return new HyperSlider(dark);
        return null;
    }

    final Provider provider;
    private final Decor decor;
    private boolean dark;
    private int background;
    private int motionFlags;
    private boolean menu;
    private GlassMotion motion;
    private GlassMenuMorph.Session morph;
    private boolean morphAttempted;
    private int width, height;
    private float radius;
    private boolean visible = true;
    private boolean suppressed;
    private float viewAlpha = 1f;
    private float headerAlpha = -1f;
    boolean active;

    boolean hasHeaderBlur() { return active && motionFlags == 8; }
    boolean suppressesFill() { return active && provider.suppressesMenuFill(menu, dark); }
    boolean suppressesBorder() { return active && provider.suppressesMenuBorder(menu); }

    private AndroidGlass(Decor decor, Provider provider) { this.decor = decor; this.provider = provider; }

    static void update(View view, Decor decor, boolean requested, int background, int flags) {
        AndroidGlass glass = decor.androidGlass;
        if (!requested) {
            if (glass != null) {
                view.removeOnLayoutChangeListener(glass);
                view.removeOnAttachStateChangeListener(glass);
                glass.reset(view, false);
                decor.androidGlass = null;
            }
            return;
        }
        if (glass == null) {
            Provider selected = provider(view);
            if (selected == null) return;
            decor.androidGlass = glass = new AndroidGlass(decor, selected);
            view.addOnLayoutChangeListener(glass);
            view.addOnAttachStateChangeListener(glass);
        }
        // Match the actual surface, including app theme overrides and dark media controls.
        boolean dark = Color.alpha(background) == 0
                ? (view.getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                    == android.content.res.Configuration.UI_MODE_NIGHT_YES
                : Color.luminance(background) < 0.18f;
        boolean nextMenu = (flags & 16) != 0 && (flags & 12) == 0;
        if (glass.motionFlags != (flags & 12) || glass.menu != nextMenu) glass.reset(view, false);
        if (glass.dark != dark) glass.width = 0;
        glass.motionFlags = flags & 12;
        glass.menu = nextMenu;
        glass.dark = dark;
        glass.background = background;
        if (view.isAttachedToWindow()) glass.sync(view);
    }

    void onAnchorReady(View view) {
        if (menu && !morphAttempted && view.isAttachedToWindow()) sync(view);
    }

    void onVisibility(View view, boolean isVisible) {
        visible = isVisible;
        if (!isVisible && motion != null) motion.reset();
        if (active) syncSuppression(view);
    }

    void onAlpha(View view, float alpha) {
        float next = clamp01(alpha);
        if (Math.abs(next - viewAlpha) < 0.002f && (next > 0.01f) == (viewAlpha > 0.01f)) return;
        viewAlpha = next;
        if (active) syncSuppression(view);
    }

    private static float clamp01(float alpha) {
        return Float.isNaN(alpha) ? 1f : Math.max(0f, Math.min(1f, alpha));
    }

    private void syncSuppression(View view) {
        if (hasHeaderBlur()) {
            if (!visible) {
                if (!suppressed) {
                    suppressed = true;
                    provider.setSuppressed(view, true);
                }
            } else {
                boolean nextSuppressed = viewAlpha <= 0.01f;
                if (headerAlpha != viewAlpha || suppressed != nextSuppressed) {
                    headerAlpha = viewAlpha;
                    suppressed = nextSuppressed;
                    provider.setHeaderAlpha(view, viewAlpha);
                }
            }
            return;
        }
        boolean next = !visible || (viewAlpha <= 0.001f && morph == null);
        if (next != suppressed) {
            suppressed = next;
            provider.setSuppressed(view, next);
        }
    }

    private void reset(View view, boolean closing) {
        if (motion != null) { motion.detach(); motion = null; }
        GlassMenuMorph.Session session = morph;
        morph = null;
        morphAttempted = false;
        width = height = 0;
        suppressed = false;
        headerAlpha = -1f;
        if (active) {
            active = false;
            provider.clear(view);
            view.invalidate();
        }
        if (session != null) {
            if (closing) session.close();
            else session.abort();
        }
    }

    private void sync(View view) {
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0 || !view.isHardwareAccelerated()) {
            reset(view, false);
            return;
        }
        float r = Math.min(decor.radii[0], Math.min(w, h) / 2f);
        boolean header = motionFlags == 8;
        if (provider(view) != provider || (!header && provider.clipOutline && !(r > 0))) { reset(view, false); return; }
        visible = view.isShown();
        viewAlpha = clamp01(view.getAlpha());
        boolean needMaterial = width != w || height != h || radius != r;
        if (needMaterial) {
            if (motion != null) { motion.detach(); motion = null; }
            boolean applied = provider.apply(view, dark, r, header, menu);
            if (applied && (motionFlags & 4) != 0) motion = GlassMotion.attach(view, (motionFlags & 8) != 0, provider, dark);
            width = applied ? w : 0;
            height = applied ? h : 0;
            radius = r;
            headerAlpha = applied && header ? viewAlpha : -1f;
            suppressed = applied && header && viewAlpha <= 0.01f;
            if (active != applied) {
                active = applied;
                view.invalidate();
            }
        }
        if (active && menu && !morphAttempted && GlassMenuMorph.enabled() && view instanceof Box box && box.hasAnchor) {
            morphAttempted = true;
            morph = GlassMenuMorph.open(provider, box, dark, r, background, null);
        }
        if (active) syncSuppression(view);
    }

    @Override public void onViewAttachedToWindow(View v) { sync(v); }
    @Override public void onViewDetachedFromWindow(View v) { reset(v, true); }
    @Override public void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob) {
        if (v.isAttachedToWindow()) sync(v);
    }
}
