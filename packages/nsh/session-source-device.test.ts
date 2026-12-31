import { describe, expect, it } from 'vitest';
import {
  buildVerifiedDeviceNameMap,
  hasMultipleSourceDevices,
  isSourceDeviceAlreadyInLabel,
  normalizeSourceDeviceName,
  readSessionSourceDeviceFields,
  resolveSessionListSourceDeviceLabel,
  resolveVerifiedSourceDeviceName,
} from './session-source-device';

describe('session source device view-model', () => {
  it('normalizes device names, compacts SSH user@host, and redacts URL credentials', () => {
    expect(normalizeSourceDeviceName('  Mac Studio  ')).toBe('Mac Studio');
    expect(normalizeSourceDeviceName('Mac\n\tBook   Pro')).toBe('Mac Book Pro');
    expect(normalizeSourceDeviceName('   ')).toBeUndefined();
    expect(normalizeSourceDeviceName(null)).toBeUndefined();
    expect(normalizeSourceDeviceName('dev@build-box', { isSsh: true })).toBe('build-box');
    expect(normalizeSourceDeviceName('dev@build-box', { isSsh: false })).toBe('dev@build-box');
    expect(normalizeSourceDeviceName('https://alice:secret@host.example/app?token=abc&ok=1')).toBe(
      'https://host.example/app?token=%5BREDACTED%5D&ok=1',
    );
  });

  it('builds a verified device name lookup map from swarm status devices', () => {
    const map = buildVerifiedDeviceNameMap([
      { deviceId: 'dev-1', name: '  MacBook Pro  ', online: true },
      { deviceId: 'dev-2', name: 'Linux\tBox', online: false },
      { deviceId: '', name: 'Ignored' },
      { deviceId: 'dev-3', name: '   ' },
    ]);
    expect(map.size).toBe(2);
    expect(map.get('dev-1')).toBe('MacBook Pro');
    expect(map.get('dev-2')).toBe('Linux Box');
    expect(map.get('dev-3')).toBeUndefined();
  });

  it('reads only explicit top-level source device fields and ignores untrusted title/directory/metadata text', () => {
    expect(
      readSessionSourceDeviceFields({
        id: 's1',
        title: 'From @MacStudio fix login',
        directory: '/Users/dev/MacStudio/repo',
        metadata: { host: 'SpoofedHost', yuri: { deviceName: 'UntrustedMeta' } },
      }),
    ).toEqual({});

    expect(
      readSessionSourceDeviceFields({
        id: 's2',
        sourceDeviceName: '  Mac Studio  ',
        sourceDeviceId: 'dev-2',
      }),
    ).toEqual({
      sourceDeviceName: 'Mac Studio',
      sourceDeviceId: 'dev-2',
    });
  });

  it('resolves verified source names by priority and never falls back to raw unverified device IDs', () => {
    const verified = buildVerifiedDeviceNameMap([
      { deviceId: 'dev-2', name: 'Linux Dev' },
    ]);

    expect(
      resolveVerifiedSourceDeviceName({
        sourceDeviceName: 'Explicit Mac',
        sourceDeviceId: 'dev-2',
        remoteHostName: 'Fallback Host',
        verifiedDeviceNames: verified,
      }),
    ).toBe('Explicit Mac');

    expect(
      resolveVerifiedSourceDeviceName({
        sourceDeviceId: 'dev-2',
        remoteHostName: 'Fallback Host',
        verifiedDeviceNames: verified,
      }),
    ).toBe('Linux Dev');

    // Unverified deviceId without a verified catalog entry must not leak raw IDs.
    expect(
      resolveVerifiedSourceDeviceName({
        sourceDeviceId: 'dev-unknown',
        verifiedDeviceNames: verified,
      }),
    ).toBeUndefined();

    expect(
      resolveVerifiedSourceDeviceName({
        remoteHostName: 'ops@build-01',
        isSshHost: true,
      }),
    ).toBe('build-01');

    // Plain local session with no source stays undefined.
    expect(resolveVerifiedSourceDeviceName({})).toBeUndefined();
  });

  it('detects whether a session list spans multiple computers', () => {
    // Pure single-machine local list.
    expect(hasMultipleSourceDevices([{}, {}])).toBe(false);
    // Single-machine list where every row carries the same local device name.
    expect(
      hasMultipleSourceDevices(
        [{ sourceDeviceName: 'MacBook Pro' }, { sourceDeviceName: 'MacBook Pro' }],
        'MacBook Pro',
      ),
    ).toBe(false);
    // Single-machine local + remote session -> multi-device.
    expect(
      hasMultipleSourceDevices(
        [{}, { sourceDeviceName: 'Build Box', isRemote: true }],
        'MacBook Pro',
      ),
    ).toBe(true);
    // Two distinct computers in Swarm unified catalog -> multi-device.
    expect(
      hasMultipleSourceDevices([
        { sourceDeviceName: 'MacBook Pro' },
        { sourceDeviceName: 'Mac Studio' },
      ]),
    ).toBe(true);
    // Single row from another computer when local device name is known -> multi-device.
    expect(
      hasMultipleSourceDevices([{ sourceDeviceName: 'Mac Studio' }], 'MacBook Pro'),
    ).toBe(true);
  });

  it('suppresses single-machine and redundant-header noise while keeping cross-device labels', () => {
    // 1. Plain local single-machine row -> no badge.
    expect(resolveSessionListSourceDeviceLabel({})).toBeUndefined();

    // 2. Single-machine Swarm row matching local device -> suppressed (zero noise).
    expect(
      resolveSessionListSourceDeviceLabel({
        sourceDeviceName: 'MacBook Pro',
        context: { localDeviceName: 'MacBook Pro', hasMultipleDevices: false },
      }),
    ).toBeUndefined();

    // 3. Same local device row in a multi-machine interleaved list -> shown to distinguish computers.
    expect(
      resolveSessionListSourceDeviceLabel({
        sourceDeviceName: 'MacBook Pro',
        context: { localDeviceName: 'MacBook Pro', hasMultipleDevices: true },
      }),
    ).toBe('MacBook Pro');

    // 4. Cross-device row in a 1-row filtered list where localDeviceName differs -> kept!
    expect(
      resolveSessionListSourceDeviceLabel({
        sourceDeviceName: 'Mac Studio',
        context: { localDeviceName: 'MacBook Pro', hasMultipleDevices: false },
      }),
    ).toBe('Mac Studio');

    // 5. Explicit sourceDeviceName without single-machine suppression context -> shown.
    expect(
      resolveSessionListSourceDeviceLabel({
        sourceDeviceName: 'Mac Studio',
      }),
    ).toBe('Mac Studio');

    // 6. Remote row inside a project header that already shows the same host -> suppressed.
    expect(
      resolveSessionListSourceDeviceLabel({
        isRemote: true,
        remoteHostName: 'dev@build-box',
        isSshHost: true,
        context: { containerHostName: 'build-box' },
      }),
    ).toBeUndefined();

    // 7. Remote row inside a container whose header shows a different host -> shown.
    expect(
      resolveSessionListSourceDeviceLabel({
        isRemote: true,
        sourceDeviceName: 'GPU Box',
        remoteHostName: 'build-box',
        context: { containerHostName: 'build-box' },
      }),
    ).toBe('GPU Box');

    // 8. Local deviceId match suppressed on single machine.
    expect(
      resolveSessionListSourceDeviceLabel({
        sourceDeviceId: 'dev-self',
        verifiedDeviceNames: buildVerifiedDeviceNameMap([{ deviceId: 'dev-self', name: 'My Mac' }]),
        context: { localDeviceId: 'dev-self', hasMultipleDevices: false },
      }),
    ).toBeUndefined();
  });

  it('detects when a project label already ends with the same device name', () => {
    expect(isSourceDeviceAlreadyInLabel('Agent · Build Box', 'Build Box')).toBe(true);
    expect(isSourceDeviceAlreadyInLabel('Agent · build box', 'Build Box')).toBe(true);
    expect(isSourceDeviceAlreadyInLabel('Agent', 'Build Box')).toBe(false);
    expect(isSourceDeviceAlreadyInLabel('Build Box App', 'Build Box')).toBe(false);
  });
});
