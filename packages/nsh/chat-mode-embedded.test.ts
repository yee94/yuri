import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ os: 'ios', safe: { top: 47, bottom: 20, left: 44, right: 12 } }));

vi.mock('nsh', () => ({
  platform: { get os() { return state.os; }, version: '18.0', desktop: false },
  safeArea: () => state.safe,
  windowSize: () => ({ width: 1000, height: 800 }),
  computed: (fn: () => unknown) => fn,
  signal: (v: unknown) => Object.assign(() => v, { set: () => {} }),
}));

import { chatHeaderLayout } from './chat-header-layout';
import { createChatModeAdapter } from './chat-mode';
import type { ChatTarget } from './model';

const session: ChatTarget = { kind: 'session', id: 'ses_1', title: 'Main', directory: '/repo' };
const assistant: ChatTarget = { kind: 'assistant', id: 'bot_1', title: 'Bot', directory: '/repo' };
const embedded = (paneWidth: number) => ({ embedded: { paneWidth: () => paneWidth } });

beforeEach(() => { state.os = 'ios'; state.safe = { top: 47, bottom: 20, left: 44, right: 12 }; });

describe('embedded chat mode (two-pane detail column)', () => {
  it('draws the iOS session header in the page and drops the UIKit navigation bar', () => {
    const mode = createChatModeAdapter(session, embedded(540));
    expect(mode.usesIosNativeHeader).toBe(false);
    expect(mode.usesIosBackButton).toBe(false);
    expect(mode.usesInPageHeader).toBe(true);
    expect(mode.usesAndroidSessionHeader).toBe(false);
    expect(mode.headerBottom()).toBeCloseTo(47 + chatHeaderLayout.top + chatHeaderLayout.contentHeight, 5);
  });

  it('keeps the Android in-page header untouched', () => {
    state.os = 'android';
    const mode = createChatModeAdapter(session, embedded(540));
    expect(mode.usesAndroidSessionHeader).toBe(true);
    expect(mode.usesInPageHeader).toBe(true);
  });

  it('phones keep the UIKit header and no in-page header on iOS', () => {
    const mode = createChatModeAdapter(session);
    expect(mode.usesIosNativeHeader).toBe(true);
    expect(mode.usesIosBackButton).toBe(true);
    expect(mode.usesInPageHeader).toBe(false);
  });

  it('phones on Android already use the in-page header', () => {
    state.os = 'android';
    expect(createChatModeAdapter(session).usesInPageHeader).toBe(true);
  });

  it('centers the transcript column when the pane is wider than the column cap', () => {
    const narrow = createChatModeAdapter(session, embedded(540)).transcriptContentStyle();
    const wide = createChatModeAdapter(session, embedded(986)).transcriptContentStyle();
    const phone = createChatModeAdapter(session).transcriptContentStyle();
    expect(narrow).toEqual(phone);
    expect(wide.paddingHorizontal).toBe((phone.paddingHorizontal ?? 0) + 93);
  });

  it('assistant transcripts skip the left safe area inside the pane and center the contact column', () => {
    const phone = createChatModeAdapter(assistant).transcriptContentStyle();
    const pane = createChatModeAdapter(assistant, embedded(540)).transcriptContentStyle();
    const base = phone.paddingLeft! - 44;
    expect(pane.paddingLeft).toBeCloseTo(base, 5);
    expect(pane.paddingRight).toBe(phone.paddingRight);
    const wide = createChatModeAdapter(assistant, embedded(986)).transcriptContentStyle();
    expect(wide.paddingLeft).toBeCloseTo(base + 129, 5);
    expect(wide.paddingRight).toBeCloseTo(phone.paddingRight! + 129, 5);
  });

  it('bounds embedded transcriptContentWidth to the centered column across sidebar collapse and expand', () => {
    const phone = createChatModeAdapter(session);
    expect(phone.transcriptContentWidth()).toBeUndefined();

    const phonePad = (phone.transcriptContentStyle().paddingHorizontal ?? 0) * 2;
    const sidebarOpen = createChatModeAdapter(session, embedded(884));
    const sidebarCollapsed = createChatModeAdapter(session, embedded(1180));
    expect(sidebarOpen.transcriptContentWidth()).toBe(800 - phonePad);
    expect(sidebarCollapsed.transcriptContentWidth()).toBe(800 - phonePad);

    const wideAssistant = createChatModeAdapter(assistant, embedded(1180));
    expect(wideAssistant.transcriptContentWidth()).toBeLessThan(728);
    expect(wideAssistant.transcriptContentWidth()).toBeGreaterThan(600);
  });
});
