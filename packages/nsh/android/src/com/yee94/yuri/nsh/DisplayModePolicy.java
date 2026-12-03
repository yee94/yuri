package com.yee94.yuri.nsh;

final class DisplayModePolicy {
    record Mode(int id, int width, int height, float refreshRate) {}

    private DisplayModePolicy() {}

    static int selectPreferredModeId(int width, int height, Mode[] modes, boolean multiWindow, boolean pictureInPicture) {
        if (multiWindow || pictureInPicture) return 0;
        int selected = 0;
        float highest = 0;
        for (Mode mode : modes) {
            if (mode.width() == width && mode.height() == height && mode.refreshRate() > highest) {
                selected = mode.id();
                highest = mode.refreshRate();
            }
        }
        return selected;
    }
}
