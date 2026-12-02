package com.yee94.yuri.nsh;

import android.content.Context;
import android.content.res.ColorStateList;
import android.view.View;
import android.widget.Switch;

import com.longbridge.nsh.NshComponent;
import com.longbridge.nsh.NshComponentContext;
import com.longbridge.nsh.NshView;

import java.util.Map;

final class NativeSwitch implements NshComponent {
    private final Switch control;
    private final ColorStateList defaultTrack;
    private boolean checked;
    private boolean applying;

    static void install(NshView surface) {
        surface.registerComponent("yuri.switch", context -> new NativeSwitch(surface.getContext(), context));
    }

    private NativeSwitch(Context context, NshComponentContext events) {
        control = new Switch(context);
        control.setShowText(false);
        defaultTrack = control.getTrackTintList();
        control.setOnCheckedChangeListener((view, value) -> {
            if (!applying) events.emit("change", Map.of("checked", value));
        });
        control.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED);
        float density = context.getResources().getDisplayMetrics().density;
        events.setSize(control.getMeasuredWidth() / density, control.getMeasuredHeight() / density);
    }

    @Override public View view() { return control; }

    @Override public void setProp(String name, Object value) {
        switch (name) {
            case "checked" -> {
                checked = Boolean.TRUE.equals(value);
                showChecked();
            }
            case "revision" -> showChecked();
            case "disabled" -> control.setEnabled(!Boolean.TRUE.equals(value));
            case "accessibilityLabel" -> control.setContentDescription(value instanceof String label ? label : null);
            case "tint" -> applyTint(value);
        }
    }

    private void showChecked() {
        if (control.isChecked() == checked) return;
        applying = true;
        try { control.setChecked(checked); }
        finally { applying = false; }
    }

    private void applyTint(Object value) {
        if (!(value instanceof String text) || !text.matches("#[0-9a-fA-F]{8}") || defaultTrack == null) {
            control.setTrackTintList(defaultTrack);
            return;
        }
        long rgba = Long.parseLong(text.substring(1), 16);
        int argb = (int) ((rgba >>> 8) | ((rgba & 255) << 24));
        var states = new int[][] { {-android.R.attr.state_enabled}, {android.R.attr.state_checked}, {} };
        var colors = new int[] { defaultTrack.getColorForState(states[0], defaultTrack.getDefaultColor()), argb, defaultTrack.getDefaultColor() };
        control.setTrackTintList(new ColorStateList(states, colors));
    }
}
