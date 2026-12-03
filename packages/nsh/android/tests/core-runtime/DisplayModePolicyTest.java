package com.yee94.yuri.nsh;

public final class DisplayModePolicyTest {
    public static void main(String[] args) {
        DisplayModePolicy.Mode hz60 = new DisplayModePolicy.Mode(1, 1080, 2400, 60f);
        DisplayModePolicy.Mode hz90 = new DisplayModePolicy.Mode(2, 1080, 2400, 90f);
        DisplayModePolicy.Mode hz120 = new DisplayModePolicy.Mode(3, 1080, 2400, 120f);
        DisplayModePolicy.Mode otherWidth = new DisplayModePolicy.Mode(4, 1440, 2400, 144f);
        DisplayModePolicy.Mode otherHeight = new DisplayModePolicy.Mode(5, 1080, 3200, 165f);
        DisplayModePolicy.Mode[] modes = {hz90, otherWidth, hz120, otherHeight, hz60};
        check(1, new DisplayModePolicy.Mode[] {hz60}, false, false);
        check(2, new DisplayModePolicy.Mode[] {hz90, hz60}, false, false);
        check(3, modes, false, false);
        check(0, modes, true, false);
        check(0, modes, false, true);
        check(0, new DisplayModePolicy.Mode[] {}, false, false);
        check(0, new DisplayModePolicy.Mode[] {otherWidth, otherHeight}, false, false);
        System.out.println("DisplayModePolicyTest: 7 passed");
    }

    private static void check(int expected, DisplayModePolicy.Mode[] modes, boolean multiWindow, boolean pip) {
        int selected = DisplayModePolicy.selectPreferredModeId(1080, 2400, modes, multiWindow, pip);
        if (selected != expected) throw new AssertionError("Expected mode " + expected + " but got " + selected);
    }
}
