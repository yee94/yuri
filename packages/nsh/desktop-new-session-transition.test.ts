import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  clearDesktopComposerGlideOrigin,
  consumeDesktopComposerGlideOrigin,
  DESKTOP_CHAT_COMPOSER_BOTTOM_INSET,
  DESKTOP_CHAT_FIRST_TURN_HEADER_GAP,
  DESKTOP_CHAT_SEND_FLIGHT_DURATION_MS,
  DESKTOP_CHAT_TRANSCRIPT_TOP_PADDING,
  DESKTOP_NEW_SESSION_CHAT_ENTRY_GLIDE_DURATION_MS,
  DESKTOP_NEW_SESSION_GLIDE_DURATION_MS,
  DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS,
  DESKTOP_NEW_SESSION_TRANSITION_EASING,
  measurementToTransitionRect,
  planChatComposerEntryGlide,
  planNewSessionComposerGlide,
  planShellPreviewGlide,
  stageDesktopComposerGlideOrigin,
} from './desktop-new-session-transition';
import { sendFlightDuration, sendFlightEase } from './send-flight-plan';

const nshDir = path.dirname(fileURLToPath(import.meta.url));

describe('desktop-new-session-transition geometry & handoff', () => {
  it('computes single-line composer glide from vertical center straight to DesktopChat bottom inset', () => {
    const root = { x: 260, y: 0, width: 1020, height: 800 };
    const composer = { x: 370, y: 340, width: 800, height: 106 };

    const plan = planNewSessionComposerGlide({ root, before: composer });
    expect(plan).toEqual({
      startY: 0,
      endY: 800 - DESKTOP_CHAT_COMPOSER_BOTTOM_INSET - (340 + 106),
    });
  });

  it('keeps the bottom toolbar edge anchored when multiline text or attachments collapse on send', () => {
    const root = { x: 260, y: 0, width: 1020, height: 800 };
    // Before clear: 3-line composer + attachments, taller by 44px; bottom = 490.
    const before = { x: 370, y: 340, width: 800, height: 150 };
    // After clear inside justifyContent:center: shifted down 22px, height 106 -> bottom = 468.
    const after = { x: 370, y: 362, width: 800, height: 106 };

    const plan = planNewSessionComposerGlide({ root, before, after });
    expect(plan).not.toBeNull();
    // Visual bottom at start: after.y + after.height + startY === before.y + before.height
    expect(after.y + after.height + plan!.startY).toBe(before.y + before.height);
    // Visual bottom at end: after.y + after.height + endY === root.y + root.height - 16
    expect(after.y + after.height + plan!.endY).toBe(root.y + root.height - DESKTOP_CHAT_COMPOSER_BOTTOM_INSET);
  });

  it('returns null when composer is already docked at the bottom or rects are invalid', () => {
    const root = { x: 0, y: 0, width: 1000, height: 300 };
    const alreadyDocked = { x: 100, y: 180, width: 800, height: 104 };
    expect(planNewSessionComposerGlide({ root, before: alreadyDocked })).toBeNull();
    expect(planNewSessionComposerGlide({ root, before: null })).toBeNull();
    expect(planNewSessionComposerGlide({ root: { x: 0, y: 0, width: 0, height: 800 }, before: alreadyDocked })).toBeNull();
    expect(planNewSessionComposerGlide({ root, before: { x: 0, y: Number.NaN, width: 800, height: 100 } })).toBeNull();
  });

  it('plans negative translateY entry glide when switching from New Session directly to an existing chat', () => {
    const origin = { x: 370, y: 340, width: 800, height: 106 };
    const target = { x: 370, y: 678, width: 800, height: 106 };
    const delta = planChatComposerEntryGlide({ origin, target, viewportHeight: 800 });
    expect(delta).toBe((340 + 106) - (678 + 106));
    expect(delta).toBeLessThan(0);

    // Clamps extreme deltas to -75% of viewport height
    expect(
      planChatComposerEntryGlide({
        origin: { x: 0, y: 10, width: 800, height: 80 },
        target: { x: 0, y: 900, width: 800, height: 80 },
        viewportHeight: 800,
      }),
    ).toBe(-600);

    // Returns 0 when already at or below target
    expect(planChatComposerEntryGlide({ origin: target, target, viewportHeight: 800 })).toBe(0);
  });

  it('plans upward shell preview glide and converts NSH measurements safely', () => {
    expect(
      planShellPreviewGlide({
        source: { x: 370, y: 360, width: 760, height: 44 },
        target: { x: 370, y: 72, width: 800, height: 52 },
      }),
    ).toBe(288);
    expect(
      planShellPreviewGlide({
        source: { x: 370, y: 60, width: 760, height: 44 },
        target: { x: 370, y: 72, width: 800, height: 52 },
      }),
    ).toBe(0);

    expect(
      measurementToTransitionRect({
        pagePosition: { x: 10, y: 20 },
        bounds: { size: { width: 300, height: 100 } },
      }),
    ).toEqual({ x: 10, y: 20, width: 300, height: 100 });
    expect(
      measurementToTransitionRect({
        pagePosition: { x: 10, y: 20 },
        bounds: { size: { width: 0, height: 100 } },
      }),
    ).toBeNull();
  });

  it('stages composer glide origin per window with single consumption, TTL, and viewport guard', () => {
    const rect = { x: 370, y: 340, width: 800, height: 106 };
    const viewport = { width: 1280, height: 800 };

    stageDesktopComposerGlideOrigin('win-a', { rect, viewport, at: 1000 });
    stageDesktopComposerGlideOrigin('win-b', { rect, viewport, at: 1000 });

    // Single consumption
    expect(consumeDesktopComposerGlideOrigin('win-a', viewport, 1100)).toEqual(rect);
    expect(consumeDesktopComposerGlideOrigin('win-a', viewport, 1110)).toBeNull();

    // Multi-window isolation & explicit clear
    clearDesktopComposerGlideOrigin('win-b');
    expect(consumeDesktopComposerGlideOrigin('win-b', viewport, 1110)).toBeNull();

    // TTL expiry
    stageDesktopComposerGlideOrigin('win-ttl', { rect, viewport, at: 1000 });
    expect(consumeDesktopComposerGlideOrigin('win-ttl', viewport, 1500)).toBeNull();

    // Viewport mismatch rejection
    stageDesktopComposerGlideOrigin('win-vp', { rect, viewport, at: 1000 });
    expect(consumeDesktopComposerGlideOrigin('win-vp', { width: 1024, height: 800 }, 1050)).toBeNull();
  });

  it('aligns DesktopNewSession preview padding and DesktopChat firstSend reveal with zero glass scaling', () => {
    const newSessionSrc = readFileSync(path.join(nshDir, 'desktop-new-session.tsx'), 'utf8');
    const chatSrc = readFileSync(path.join(nshDir, 'desktop-chat.tsx'), 'utf8');

    // Preview overlay matches DesktopChat's exact top padding (64), turn header gap (52 = 24 actions + 28 user gap), and uses NativeSendFlightRow + sendFlight.
    expect(DESKTOP_CHAT_TRANSCRIPT_TOP_PADDING).toBe(64);
    expect(DESKTOP_CHAT_FIRST_TURN_HEADER_GAP).toBe(52);
    expect(newSessionSrc).toContain('paddingTop: DESKTOP_CHAT_TRANSCRIPT_TOP_PADDING');
    expect(newSessionSrc).toContain('marginTop: DESKTOP_CHAT_FIRST_TURN_HEADER_GAP');
    expect(newSessionSrc).toContain('duration: DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS');
    expect(newSessionSrc).toContain('containerWidth={previewColumnWidth}');
    expect(newSessionSrc).toContain("overflow: 'hidden'");
    expect(sendFlightDuration).toBe(440);
    expect(DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS).toBe(sendFlightDuration);
    expect(DESKTOP_CHAT_SEND_FLIGHT_DURATION_MS).toBe(sendFlightDuration);
    expect(DESKTOP_NEW_SESSION_GLIDE_DURATION_MS).toBe(sendFlightDuration);
    expect(DESKTOP_NEW_SESSION_CHAT_ENTRY_GLIDE_DURATION_MS).toBe(sendFlightDuration);
    expect(DESKTOP_NEW_SESSION_TRANSITION_EASING).toEqual(sendFlightEase);
    expect(newSessionSrc).toContain('<NativeSendFlightRow');
    expect(newSessionSrc).toContain('sendFlight={previewFlight}');
    // Never leave transform attached on idle composer ancestors (prevents macOS `set_raised` NSTextView misalignment).
    expect(newSessionSrc).toContain('...(launchTransitionActive() ? composerGlideMotion.style : {})');
    expect(newSessionSrc).not.toContain('...composerGlideMotion.style');
    // Never scale the Liquid Glass composer card during glide.
    expect(newSessionSrc).not.toMatch(/composerGlideMotion[\s\S]{0,240}scale/);

    // DesktopChat reveals Frame 0 immediately for initialFirstSend to avoid a 1-frame opacity-0 blink,
    // keeps the pending footer gap (32) and top offset (0) identical to the incoming assistant row,
    // and attaches composerEntryMotion ONLY on the composer card wrapper while actively animating (never above DesktopTraySlide/Queue).
    expect(chatSrc).toContain('listRevealed: Boolean(initialFirstSend)');
    expect(chatSrc).toContain('duration: DESKTOP_CHAT_SEND_FLIGHT_DURATION_MS');
    expect(chatSrc).toContain('gap={pendingTailHeader() || (statusInListFooter() && statusBelowRows()) ? 32 : 0}');
    expect(chatSrc).toContain('const statusInListFooter = () => !latestIsReply() && statusBelowRows();');
    expect(chatSrc).toContain('const followedByStatus = () => latestIsReply() && latestRowKey() === row().key && statusBelowRows() && !hasReplyFooter();');
    // Desktop user actions reserve 4px above the 24px bar and trim row/header gap from 28 -> 24
    // so bubble-to-header cadence stays locked at DESKTOP_CHAT_FIRST_TURN_HEADER_GAP (52px) with zero hover or handoff jump.
    expect(4 + 24 + 24).toBe(DESKTOP_CHAT_FIRST_TURN_HEADER_GAP);
    expect(chatSrc).toContain('return session && nativeUserActionsVisible(currentRow) ? 24 : 28;');
    expect(chatSrc).toContain('marginTop: isUserRow() ? 24 : 28');
    expect(chatSrc).not.toContain('paddingTop: 24, opacity: sendFlight.pending()');
    expect(chatSrc).toContain('...(composerEntryAnimating() ? ensureComposerEntryMotion().style : {})');
    expect(chatSrc).not.toContain('...composerEntryMotion.style');
    const trayIdx = chatSrc.indexOf('<DesktopTraySlide open={composerTrayOpen}>');
    const entryStyleIdx = chatSrc.indexOf('...(composerEntryAnimating() ? ensureComposerEntryMotion().style : {})');
    expect(trayIdx).toBeGreaterThan(-1);
    expect(entryStyleIdx).toBeGreaterThan(trayIdx);
    expect(chatSrc).not.toMatch(/composerEntryMotion[\s\S]{0,240}scale/);
  });

  it('shares transition geometry with mobile wide-pane new session without importing desktop-* modules and removes DetailEmptyState', () => {
    const mobileNewSessionSrc = readFileSync(path.join(nshDir, 'new-session-page.tsx'), 'utf8');
    const appSrc = readFileSync(path.join(nshDir, 'application.tsx'), 'utf8');

    expect(mobileNewSessionSrc).toContain("from './new-session-transition'");
    expect(mobileNewSessionSrc).not.toContain('desktop-new-session-transition');
    expect(mobileNewSessionSrc).toContain('...(state.launchTransition() ? composerGlideMotion.style : {})');
    expect(mobileNewSessionSrc).not.toContain('...composerGlideMotion.style');
    expect(mobileNewSessionSrc).not.toMatch(/composerGlideMotion[\s\S]{0,240}scale/);
    expect(appSrc).not.toContain('DetailEmptyState');
    expect(appSrc).toContain('defaultDraft');
  });
});
