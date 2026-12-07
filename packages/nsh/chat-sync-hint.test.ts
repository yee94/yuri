import { describe, expect, it, vi } from 'vitest';
import {
  CHAT_SYNC_HINT_HIDE_GRACE_MS,
  CHAT_SYNC_HINT_SHOW_DELAY_MS,
  createChatSyncHintSmoother,
  shouldShowChatSyncHint,
  type ChatSyncHintInput,
} from './chat-sync-hint';

const healthy: ChatSyncHintInput = {
  session: true,
  remote: false,
  active: true,
  operationReady: true,
  online: true,
  streamState: 'live',
  loading: false,
  hasTranscript: true,
  messageReadError: '',
  activityFailed: false,
  authExpired: false,
  relayAuthFailed: false,
};

describe('chat header syncing hint', () => {
  it('stays hidden for a healthy connected session and for non-session or auth-expired views', () => {
    expect(shouldShowChatSyncHint(healthy)).toBe(false);
    expect(shouldShowChatSyncHint({ ...healthy, session: false, streamState: 'disconnected' })).toBe(false);
    expect(shouldShowChatSyncHint({ ...healthy, active: false, streamState: 'disconnected' })).toBe(false);
    expect(shouldShowChatSyncHint({ ...healthy, authExpired: true, streamState: 'disconnected' })).toBe(false);
    expect(shouldShowChatSyncHint({ ...healthy, relayAuthFailed: true, streamState: 'disconnected' })).toBe(false);
  });

  it('shows while reconnecting, offline, operation unready, or recovering failed output', () => {
    expect(shouldShowChatSyncHint({ ...healthy, operationReady: false })).toBe(true);
    expect(shouldShowChatSyncHint({ ...healthy, streamState: 'connecting' })).toBe(true);
    expect(shouldShowChatSyncHint({ ...healthy, streamState: 'disconnected' })).toBe(true);
    expect(shouldShowChatSyncHint({ ...healthy, online: false })).toBe(true);
    expect(shouldShowChatSyncHint({ ...healthy, activityFailed: true })).toBe(true);
    expect(shouldShowChatSyncHint({ ...healthy, messageReadError: 'timeout' })).toBe(true);
    expect(shouldShowChatSyncHint({ ...healthy, loading: true, hasTranscript: false })).toBe(true);
    expect(shouldShowChatSyncHint({ ...healthy, loading: true, hasTranscript: true })).toBe(false);
  });

  it('smooths transient blips and coalesces consecutive reconnect flights', () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const smoother = createChatSyncHintSmoother(visible => changes.push(visible));

    // Sub-delay blip never shows.
    smoother.setRaw(true);
    vi.advanceTimersByTime(CHAT_SYNC_HINT_SHOW_DELAY_MS - 50);
    smoother.setRaw(false);
    vi.advanceTimersByTime(CHAT_SYNC_HINT_HIDE_GRACE_MS + 100);
    expect(changes).toEqual([]);

    // Sustained reconnect shows after delay and stays visible across brief drop/resume.
    smoother.setRaw(true);
    vi.advanceTimersByTime(CHAT_SYNC_HINT_SHOW_DELAY_MS);
    expect(changes).toEqual([true]);

    smoother.setRaw(false);
    vi.advanceTimersByTime(CHAT_SYNC_HINT_HIDE_GRACE_MS - 100);
    smoother.setRaw(true);
    vi.advanceTimersByTime(CHAT_SYNC_HINT_SHOW_DELAY_MS);
    expect(changes).toEqual([true]);

    smoother.setRaw(false);
    vi.advanceTimersByTime(CHAT_SYNC_HINT_HIDE_GRACE_MS);
    expect(changes).toEqual([true, false]);

    smoother.cancel();
    vi.useRealTimers();
  });
});
