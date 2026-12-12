import { describe, expect, it } from 'vitest';
import { appearanceFromSettings } from './appearance-core';
import {
  DESKTOP_ASSISTANT_CHAT_MAX_WIDTH,
  DESKTOP_CHAT_COLUMN_MAX_WIDTH,
  DESKTOP_CHAT_COLUMN_MAX_WIDTH_LARGE,
  DESKTOP_CHAT_COLUMN_WIDE_MAX_WIDTH,
  DESKTOP_CHAT_COLUMN_WIDE_MAX_WIDTH_LARGE,
  DESKTOP_WORK_STATUS_RESERVE,
  quantizeDesktopChatContentWidth,
  resolveDesktopChatColumnLayout,
  resolveDesktopChatColumnLeft,
  resolveDesktopChatContentWidth,
  resolveDesktopChatMaxWidth,
  resolveDesktopChatPaddingInline,
} from './desktop-chat-layout';

describe('desktop-chat-layout responsive parity with Electron', () => {
  it('matches typography.css column max widths across normal, wide, and >=1600px viewports', () => {
    expect(resolveDesktopChatMaxWidth({ windowWidth: 1280 })).toBe(DESKTOP_CHAT_COLUMN_MAX_WIDTH); // 800
    expect(resolveDesktopChatMaxWidth({ windowWidth: 1599 })).toBe(800);
    expect(resolveDesktopChatMaxWidth({ windowWidth: 1600 })).toBe(DESKTOP_CHAT_COLUMN_MAX_WIDTH_LARGE); // 960
    expect(resolveDesktopChatMaxWidth({ windowWidth: 2560 })).toBe(960);

    expect(resolveDesktopChatMaxWidth({ windowWidth: 1280, wideChatLayout: true })).toBe(DESKTOP_CHAT_COLUMN_WIDE_MAX_WIDTH); // 1024
    expect(resolveDesktopChatMaxWidth({ windowWidth: 1599, wideChatLayout: true })).toBe(1024);
    expect(resolveDesktopChatMaxWidth({ windowWidth: 1600, wideChatLayout: true })).toBe(DESKTOP_CHAT_COLUMN_WIDE_MAX_WIDTH_LARGE); // 1152

    // Assistant contact surface stays at 45.5rem (728px) regardless of viewport or wideChatLayout.
    expect(resolveDesktopChatMaxWidth({ windowWidth: 1920, wideChatLayout: true, assistantSurface: true })).toBe(DESKTOP_ASSISTANT_CHAT_MAX_WIDTH);
  });

  it('matches typography.css responsive padding-inline and Host padding density scaling', () => {
    // < 1024px: clamp(12px, 2.5vw, 16px)
    expect(resolveDesktopChatPaddingInline({ windowWidth: 400 })).toBe(12);
    expect(resolveDesktopChatPaddingInline({ windowWidth: 560 })).toBe(14);
    expect(resolveDesktopChatPaddingInline({ windowWidth: 800 })).toBe(16);
    expect(resolveDesktopChatPaddingInline({ windowWidth: 1023 })).toBe(16);

    // >= 1024px: clamp(16px, 2.5vw, 24px)
    expect(resolveDesktopChatPaddingInline({ windowWidth: 1024 })).toBe(24);
    expect(resolveDesktopChatPaddingInline({ windowWidth: 1280 })).toBe(24);
    expect(resolveDesktopChatPaddingInline({ windowWidth: 1920 })).toBe(24);

    // Host padding scale uses sqrt(padding / 100)
    expect(resolveDesktopChatPaddingInline({ windowWidth: 1280, paddingPercent: 50 })).toBe(Math.round(24 * Math.sqrt(0.5)));
    expect(resolveDesktopChatPaddingInline({ windowWidth: 1280, paddingPercent: 200 })).toBe(Math.round(24 * Math.sqrt(2)));

    // Context panel and assistant surfaces stay compact
    expect(resolveDesktopChatPaddingInline({ windowWidth: 1600, contextPanel: true })).toBe(16);
    expect(resolveDesktopChatPaddingInline({ windowWidth: 1600, assistantSurface: true, paddingPercent: 200 })).toBe(16);
    // Unmeasured windowWidth falls back cleanly
    expect(resolveDesktopChatPaddingInline({ windowWidth: 0, miniChat: true })).toBe(12);
    expect(resolveDesktopChatPaddingInline({ windowWidth: 0 })).toBe(24);
  });

  it('applies 210px WorkStatus inline reserve only on primary desktop session surface', () => {
    const inline = resolveDesktopChatColumnLayout({ windowWidth: 1600, workStatusInline: true });
    expect(inline).toEqual({ maxWidth: 960, paddingInline: 24, rightReserve: DESKTOP_WORK_STATUS_RESERVE });

    expect(resolveDesktopChatColumnLayout({ windowWidth: 1600, workStatusInline: false }).rightReserve).toBe(0);
    expect(resolveDesktopChatColumnLayout({ windowWidth: 1600, workStatusInline: true, miniChat: true }).rightReserve).toBe(0);
    expect(resolveDesktopChatColumnLayout({ windowWidth: 1600, workStatusInline: true, contextPanel: true }).rightReserve).toBe(0);
    expect(resolveDesktopChatColumnLayout({ windowWidth: 1600, workStatusInline: true, assistantSurface: true }).rightReserve).toBe(0);
  });

  it('computes border-box content width, bucketed quantization, and column left offset consistently with Electron', () => {
    // 1280 window with 260 sidebar => paneWidth 1020, no reserve => box 800, inner 752
    const normal = resolveDesktopChatColumnLayout({ windowWidth: 1280, workStatusInline: false });
    expect(resolveDesktopChatContentWidth(1020, normal)).toBe(752);
    expect(quantizeDesktopChatContentWidth(1020, normal)).toBe(752);
    expect(resolveDesktopChatColumnLeft(1020, normal)).toBe(110);

    // 1600 window with 260 sidebar => paneWidth 1340, inline WorkStatus reserve 210 => available 1130, box 960, inner 912
    const largeInline = resolveDesktopChatColumnLayout({ windowWidth: 1600, workStatusInline: true });
    expect(resolveDesktopChatContentWidth(1340, largeInline)).toBe(912);
    expect(quantizeDesktopChatContentWidth(1340, largeInline)).toBe(912);
    expect(resolveDesktopChatColumnLeft(1340, largeInline)).toBe(85);

    // Tight pane with WorkStatus inline (pane 1000 - 210 = 790 < 960) => box shrinks to 790, inner 742, left 0 (zero overlap!)
    expect(resolveDesktopChatContentWidth(1000, largeInline)).toBe(742);
    expect(quantizeDesktopChatContentWidth(1000, largeInline)).toBe(Math.round(742 / 24) * 24);
    expect(resolveDesktopChatColumnLeft(1000, largeInline)).toBe(0);
  });

  it('parses optional wideChatLayoutEnabled from Host appearance settings without adding extra keys when absent', async () => {
    const custom = async () => ({ themes: [] });
    const absent = await appearanceFromSettings({}, custom);
    expect('wideChatLayoutEnabled' in absent).toBe(false);

    const enabled = await appearanceFromSettings({ wideChatLayoutEnabled: true }, custom);
    expect(enabled.wideChatLayoutEnabled).toBe(true);

    const disabled = await appearanceFromSettings({ wideChatLayoutEnabled: false }, custom);
    expect(disabled.wideChatLayoutEnabled).toBe(false);
  });
});
