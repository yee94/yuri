import { beforeEach, expect, test, vi } from 'vitest';
import { instanceScopedStorageKey } from '@/lib/instanceScopedStorage';
import { useSetupTourStore, type SetupTourStep } from './useSetupTourStore';

const runtime = vi.hoisted(() => ({ key: 'tour-host-a', listener: (() => {}) as (detail: unknown) => void }));
vi.mock('@/lib/runtime-switch', () => ({
  getRuntimeKey: () => runtime.key,
  getRuntimeApiBaseUrl: () => '',
  isRuntimeInstanceChange: () => true,
  subscribeRuntimeEndpointChanged: (listener: (detail: unknown) => void) => { runtime.listener = listener; return () => {}; },
}));
vi.mock('@/lib/desktop', () => ({ isDesktopShell: () => false, isDesktopLocalOriginActive: () => false }));

beforeEach(() => {
  localStorage.clear();
  runtime.key = 'tour-host-a';
  useSetupTourStore.setState({ progress: {}, openedRuntime: null });
});

test('closing preserves progress, does not reopen automatically after hydration, and can be resumed explicitly', async () => {
  const store = useSetupTourStore.getState();
  store.open(runtime.key);
  expect(useSetupTourStore.getState().progress[runtime.key]).toEqual({ step: 0, dismissed: false });
  store.move(runtime.key, 1);
  store.dismiss(runtime.key);
  await useSetupTourStore.persist.rehydrate();
  expect(useSetupTourStore.getState().openedRuntime).toBeNull();
  expect(useSetupTourStore.getState().progress[runtime.key]).toEqual({ step: 1, dismissed: true });
  store.open(runtime.key);
  expect(useSetupTourStore.getState().openedRuntime).toBe(runtime.key);
  expect(useSetupTourStore.getState().progress[runtime.key].step).toBe(1);
});

test('supports all five tour steps 0..4 across persistence and rehydration', async () => {
  const steps: SetupTourStep[] = [0, 1, 2, 3, 4];
  useSetupTourStore.getState().open(runtime.key);
  for (const step of steps) {
    useSetupTourStore.getState().move(runtime.key, step);
    await useSetupTourStore.persist.rehydrate();
    expect(useSetupTourStore.getState().progress[runtime.key]).toEqual({ step, dismissed: false });
    expect(useSetupTourStore.getState().openedRuntime).toBeNull();
  }
});

test('paired hosts have independent storage and transient open state', async () => {
  useSetupTourStore.getState().open(runtime.key);
  useSetupTourStore.getState().move(runtime.key, 3);
  useSetupTourStore.getState().dismiss(runtime.key);
  runtime.key = 'tour-host-b'; runtime.listener({});
  expect(useSetupTourStore.getState().progress).toEqual({});
  expect(useSetupTourStore.getState().openedRuntime).toBeNull();
  useSetupTourStore.getState().open(runtime.key);
  useSetupTourStore.getState().move(runtime.key, 4);
  runtime.key = 'tour-host-a'; runtime.listener({});
  expect(useSetupTourStore.getState().progress[runtime.key]).toEqual({ step: 3, dismissed: true });
});

test('malformed saved records cannot suppress or misposition the tour', async () => {
  localStorage.setItem(instanceScopedStorageKey('yuri-setup-tour', runtime.key), JSON.stringify({ state: { progress: {
    [runtime.key]: { step: 99, dismissed: true },
    other: { step: 1, dismissed: 'yes' },
    invalidV0: { step: 3, dismissed: false },
    badNull: null,
  } }, version: 0 }));
  await useSetupTourStore.persist.rehydrate();
  expect(useSetupTourStore.getState().progress).toEqual({});

  localStorage.setItem(instanceScopedStorageKey('yuri-setup-tour', runtime.key), JSON.stringify({ state: { progress: {
    outOfRange: { step: 5, dismissed: false },
    negative: { step: -1, dismissed: false },
    nonBool: { step: 4, dismissed: 1 },
  } }, version: 2 }));
  await useSetupTourStore.persist.rehydrate();
  expect(useSetupTourStore.getState().progress).toEqual({});
});

test('v0 persisted progress migrates cleanly to v2 steps without clearing dismissal', async () => {
  localStorage.setItem(instanceScopedStorageKey('yuri-setup-tour', runtime.key), JSON.stringify({ state: { progress: {
    'host-models': { step: 0, dismissed: false },
    'host-plugins': { step: 1, dismissed: true },
    'host-voice': { step: 2, dismissed: true },
  } }, version: 0 }));
  await useSetupTourStore.persist.rehydrate();
  expect(useSetupTourStore.getState().progress).toEqual({
    'host-models': { step: 1, dismissed: false },
    'host-plugins': { step: 2, dismissed: true },
    'host-voice': { step: 2, dismissed: true },
  });
});

test('v1 persisted progress migrates cleanly to v2 steps without clearing dismissal', async () => {
  localStorage.setItem(instanceScopedStorageKey('yuri-setup-tour', runtime.key), JSON.stringify({ state: { progress: {
    'host-models': { step: 0, dismissed: false },
    'host-plugins': { step: 1, dismissed: false },
    'host-import': { step: 2, dismissed: true },
    'host-voice': { step: 3, dismissed: true },
    'host-invalid': { step: 4, dismissed: false },
  } }, version: 1 }));
  await useSetupTourStore.persist.rehydrate();
  expect(useSetupTourStore.getState().progress).toEqual({
    'host-models': { step: 1, dismissed: false },
    'host-plugins': { step: 2, dismissed: false },
    'host-import': { step: 4, dismissed: true },
    'host-voice': { step: 2, dismissed: true },
  });
});

test('v2 persisted progress keeps steps 0..4 unchanged on rehydration', async () => {
  localStorage.setItem(instanceScopedStorageKey('yuri-setup-tour', runtime.key), JSON.stringify({ state: { progress: {
    'host-0': { step: 0, dismissed: false },
    'host-1': { step: 1, dismissed: false },
    'host-2': { step: 2, dismissed: true },
    'host-3': { step: 3, dismissed: false },
    'host-4': { step: 4, dismissed: true },
  } }, version: 2 }));
  await useSetupTourStore.persist.rehydrate();
  expect(useSetupTourStore.getState().progress).toEqual({
    'host-0': { step: 0, dismissed: false },
    'host-1': { step: 1, dismissed: false },
    'host-2': { step: 2, dismissed: true },
    'host-3': { step: 3, dismissed: false },
    'host-4': { step: 4, dismissed: true },
  });
});
