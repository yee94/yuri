package com.longbridge.nsh;

import android.app.Activity;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.*;

/** No permissions or app data. The moving lines are the sampling target, not a glass shader. */
public final class MiProbe extends Activity {
    private boolean dark = true, paused, resumed;
    private int phase;
    private LinearLayout root;
    private View grid;
    private final View[] plates = new View[2];
    private final TextView[] results = new TextView[2];
    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    private TextView label(String text, int size) {
        TextView label = new TextView(this);
        label.setText(text);
        label.setTextSize(size);
        label.setPadding(0, dp(6), 0, dp(6));
        root.addView(label);
        return label;
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(18), dp(48), dp(18), dp(48));
        scroll.addView(root);
        setContentView(scroll);
        label("小米柔光玻璃  ·  1.0", 22);
        label(Build.BRAND + "  " + Build.MODEL + "   Android " + Build.VERSION.RELEASE, 14);
        label("接口  模糊=" + XiaomiMaterial.hasBlurApi() + "  柔光玻璃=" + XiaomiMaterial.hasGlassApi()
                + "  渐变模糊顶栏=" + HyperHeader.supported(), 13);
        label("观察线条经过胶囊边缘时是否弯曲、消失，是否透出桌面壁纸。调用完成只代表系统没有报错。", 15);
        LinearLayout buttons = new LinearLayout(this);
        root.addView(buttons);
        Button theme = new Button(this), motion = new Button(this);
        buttons.addView(theme); buttons.addView(motion);
        theme.setText("切换亮暗"); motion.setText("暂停移动");
        theme.setOnClickListener(v -> { dark = !dark; refresh(); });
        motion.setOnClickListener(v -> { paused = !paused; motion.setText(paused ? "继续移动" : "暂停移动"); grid.invalidate(); });
        FrameLayout stage = new FrameLayout(this);
        root.addView(stage, -1, dp(300));
        grid = new View(this) {
            final Paint paint = new Paint();
            @Override protected void onDraw(Canvas canvas) {
                canvas.drawColor(dark ? 0xff142137 : 0xffe3eef9);
                int step = dp(24);
                for (int x = phase - step; x < getWidth(); x += step) {
                    paint.setColor(dark ? 0xfff3f7fd : 0xff182337);
                    canvas.drawRect(x, 0, x + dp(2), getHeight(), paint);
                    paint.setColor(0xff279d95);
                    canvas.drawRect(x + dp(9), 0, x + dp(16), getHeight(), paint);
                }
                if (resumed && !paused) { phase = (phase + 1) % step; postInvalidateOnAnimation(); }
            }
        };
        stage.addView(grid);
        for (int i = 0; i < 2; i++) {
            View plate = plates[i] = new View(this);
            plate.setClipToOutline(true);
            FrameLayout.LayoutParams frame = new FrameLayout.LayoutParams(-1, dp(68));
            frame.setMargins(dp(28), dp(88 + 110*i), dp(28), 0);
            stage.addView(plate, frame);
            TextView title = new TextView(this);
            title.setText(i == 0 ? "B   客户端配置" : "C   窗口传递对照");
            title.setGravity(Gravity.CENTER);
            title.setTextSize(16);
            stage.addView(title, new FrameLayout.LayoutParams(frame));
            results[i] = label("", 14);
            plate.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob) -> { if (r-l != or-ol || b-t != ob-ot) refresh(); });
        }
        label("顶部条纹为 A 原图。请分别在亮色、深色以及切回前台后对照 B 和 C。", 14);
    }

    private void refresh() {
        if (!resumed) return;
        int ink = dark ? 0xffeeeeee : 0xff202124;
        root.setBackgroundColor(dark ? 0xff141414 : 0xfffafafa);
        for (int i = 0; i < root.getChildCount(); i++) if (root.getChildAt(i) instanceof TextView t) t.setTextColor(ink);
        grid.invalidate();
        for (int i = 0; i < 2; i++) {
            View plate = plates[i];
            ((TextView)((FrameLayout)grid.getParent()).getChildAt(2+i*2)).setTextColor(ink);
            if (plate.getWidth() == 0) continue;
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(dark ? 0x80141414 : 0x80fafafa);
            bg.setCornerRadius(plate.getHeight()/2f);
            plate.setBackground(bg);
            String error = XiaomiMaterial.configure(plate, dark, plate.getHeight()/2f, i == 1);
            String mode = XiaomiMaterial.isBionicsActive(plate) ? "柔光玻璃" : "经典模糊";
            results[i].setText((i == 0 ? "B   " : "C   ") + (error == null ? mode + " · 调用完成，请观察条纹" : "无法启用 · " + error));
            if (error != null) bg.setColor(dark ? 0xff242424 : 0xffeeeeee);
        }
    }
    @Override protected void onResume() { super.onResume(); resumed = true; refresh(); }
    @Override protected void onPause() {
        resumed = false;
        for (View plate : plates) XiaomiMaterial.clear(plate);
        super.onPause();
    }
}
