import { describe, expect, it, vi } from 'vitest';
import {
  createDesktopNotificationController,
  desktopNotificationIdentity,
  desktopTestNotificationCopy,
  mapDesktopPermissionStatus,
  normalizeDesktopNotificationPayload,
  type DesktopNotificationRoute,
  type DesktopNotificationShowOptions,
} from './desktop-notifications-core';

describe('desktop-notifications-core', () => {
  it('maps NSH notification permissions to NotificationStatus shapes', () => {
    expect(mapDesktopPermissionStatus('granted')).toEqual({
      authorization: 'authorized',
      alert: 'enabled',
      sound: 'enabled',
      badge: 'enabled',
      backgroundPush: false,
    });
    expect(mapDesktopPermissionStatus('default')).toEqual({
      authorization: 'notDetermined',
      alert: 'disabled',
      sound: 'disabled',
      badge: 'disabled',
      backgroundPush: false,
    });
    expect(mapDesktopPermissionStatus('denied')).toEqual({
      authorization: 'denied',
      alert: 'disabled',
      sound: 'disabled',
      badge: 'disabled',
      backgroundPush: false,
    });
    expect(mapDesktopPermissionStatus('unavailable')).toEqual({
      authorization: 'unknown',
      alert: 'unsupported',
      sound: 'unsupported',
      badge: 'unsupported',
      backgroundPush: false,
    });
  });

  it('normalizes flat and nested payloads and computes Electron-aligned dedupe identities', () => {
    const flat = normalizeDesktopNotificationPayload({
      title: 'Task completed',
      body: 'Build finished',
      kind: 'ready',
      sessionId: 'ses_1',
      directory: '/repo',
      requireHidden: true,
    });
    const nested = normalizeDesktopNotificationPayload({
      payload: {
        title: 'Task completed',
        body: 'Build finished',
        kind: 'ready',
        sessionID: 'ses_1',
        directory: '/repo',
        require_hidden: true,
      },
    });
    expect(flat).toEqual(nested);
    expect(desktopNotificationIdentity(flat!, 'local:main')).toBe('local:main:ses_1:ready');

    const assistant = normalizeDesktopNotificationPayload({
      title: 'Assistant replied',
      assistantID: 'bot_1',
      kind: 'assistant',
    });
    expect(desktopNotificationIdentity(assistant!, 'ssh:dev')).toBe('ssh:dev:assistant:bot_1:assistant');
  });

  it('deduplicates local-server callback and SSE yuri:notification within the 5s claim window', async () => {
    let clock = 10_000;
    const shown: DesktopNotificationShowOptions[] = [];
    const opened: DesktopNotificationRoute[] = [];
    const controller = createDesktopNotificationController({
      now: () => clock,
      isAnyWindowFocused: () => false,
      findOwnerWindow: (connId, opts) => (opts.localOnly && connId !== 'local' ? null : 'main'),
      show: async options => {
        shown.push(options);
        return true;
      },
      openTarget: route => opened.push(route),
    });

    const payload = {
      title: 'Task completed',
      body: 'Refactor done',
      kind: 'ready',
      tag: 'ready-ses_42',
      sessionId: 'ses_42',
      directory: '/workspace',
      requireHidden: true,
    };

    expect(await controller.handleLocalServerNotification(payload)).toBe(true);
    expect(
      await controller.handleHostNotification('local', { ...payload, desktopNotificationDelivered: true }),
    ).toBe(false);
    expect(shown).toHaveLength(1);

    // After 5 seconds the same event identity may fire again.
    clock += 5_001;
    expect(await controller.handleLocalServerNotification(payload)).toBe(true);
    expect(shown).toHaveLength(2);

    // Pressing the first notification routes to the originating window and consumes the route.
    expect(controller.handlePress(shown[0]!.id)).toBe(true);
    expect(controller.handlePress(shown[0]!.id)).toBe(false);
    expect(opened).toEqual([
      { connectionId: 'local', windowId: 'main', sessionId: 'ses_42', directory: '/workspace' },
    ]);
  });

  it('enforces requireHidden when focused and gates remote host notifications on confirmed settings', async () => {
    let focused = true;
    const shown: DesktopNotificationShowOptions[] = [];
    const controller = createDesktopNotificationController({
      isAnyWindowFocused: () => focused,
      findOwnerWindow: connId => (connId === 'ssh:box' ? 'main-2' : 'main'),
      show: async options => {
        shown.push(options);
        return true;
      },
      openTarget: () => {},
    });

    // Unconfirmed remote host settings -> suppressed.
    expect(
      await controller.handleHostNotification('ssh:box', {
        title: 'Needs permission',
        sessionId: 'ses_remote',
        requireHidden: false,
      }),
    ).toBe(false);

    // Confirmed disabled -> suppressed.
    controller.setHostSettings('ssh:box', { enabled: false, mode: 'always' });
    expect(
      await controller.handleHostNotification('ssh:box', {
        title: 'Needs permission',
        sessionId: 'ses_remote',
        requireHidden: false,
      }),
    ).toBe(false);

    // Confirmed enabled + requireHidden=true while focused -> suppressed.
    controller.setHostSettings('ssh:box', { enabled: true, mode: 'hidden-only' });
    expect(
      await controller.handleHostNotification('ssh:box', {
        title: 'Needs permission',
        sessionId: 'ses_remote',
        requireHidden: true,
      }),
    ).toBe(false);

    // Unfocused -> shown.
    focused = false;
    expect(
      await controller.handleHostNotification('ssh:box', {
        title: 'Needs permission',
        sessionId: 'ses_remote',
        requireHidden: true,
      }),
    ).toBe(true);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.id).toContain('ssh:box');
  });

  it('drops stored click routes when OS show() rejects or returns false and deduplicates badge updates', async () => {
    const badges: number[] = [];
    const openTarget = vi.fn();
    const controller = createDesktopNotificationController({
      isAnyWindowFocused: () => false,
      findOwnerWindow: () => 'main',
      show: async () => false,
      openTarget,
      setBadge: count => {
        badges.push(count);
      },
    });

    expect(
      await controller.handleLocalServerNotification({
        title: 'Error',
        sessionId: 'ses_err',
        requireHidden: false,
      }),
    ).toBe(false);
    expect(controller.handlePress('yuri-desktop:local:1')).toBe(false);
    expect(openTarget).not.toHaveBeenCalled();

    controller.syncBadge(3);
    controller.syncBadge(3);
    controller.syncBadge(-2);
    controller.syncBadge(Number.NaN);
    expect(badges).toEqual([3, 0]);

    expect(desktopTestNotificationCopy('zh-CN')[0]).toBe('测试通知');
    expect(desktopTestNotificationCopy('en')[0]).toBe('Test Notification');
  });
});
