import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createInstanceScopedJSONStorage } from '@/lib/instanceScopedStorage';
import { isRuntimeInstanceChange, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';

export type SetupTourStep = 0 | 1 | 2 | 3 | 4;
type SetupTourProgress = { step: SetupTourStep; dismissed: boolean };
type SetupTourStore = {
  progress: Record<string, SetupTourProgress>;
  openedRuntime: string | null;
  open: (runtime: string) => void;
  move: (runtime: string, step: SetupTourStep) => void;
  dismiss: (runtime: string) => void;
};

const VALID_STEPS: readonly SetupTourStep[] = [0, 1, 2, 3, 4];

const isSetupTourStep = (step: unknown): step is SetupTourStep =>
  typeof step === 'number' && VALID_STEPS.includes(step as SetupTourStep);

const migrateStep = (step: unknown, version: number): unknown => {
  if (version === 0) {
    if (step === 0) return 1;
    if (step === 1 || step === 2) return 2;
    return -1;
  }
  if (version === 1) {
    if (step === 0) return 1;
    if (step === 1 || step === 3) return 2;
    if (step === 2) return 4;
    return -1;
  }
  return step;
};

export const useSetupTourStore = create<SetupTourStore>()(persist((set) => ({
  progress: {},
  openedRuntime: null,
  open: (runtime) => set((state) => ({
    openedRuntime: runtime,
    progress: { ...state.progress, [runtime]: state.progress[runtime] ?? { step: 0, dismissed: false } },
  })),
  move: (runtime, step) => set((state) => ({
    progress: { ...state.progress, [runtime]: { step, dismissed: state.progress[runtime]?.dismissed ?? false } },
  })),
  dismiss: (runtime) => set((state) => ({
    openedRuntime: state.openedRuntime === runtime ? null : state.openedRuntime,
    progress: { ...state.progress, [runtime]: { step: state.progress[runtime]?.step ?? 0, dismissed: true } },
  })),
}), {
  name: 'yuri-setup-tour',
  version: 2,
  migrate: (persisted, version) => {
    const value = persisted as { progress?: unknown } | undefined;
    if (!value?.progress || typeof value.progress !== 'object' || Array.isArray(value.progress)) {
      return { progress: {} };
    }
    return {
      progress: Object.fromEntries(
        Object.entries(value.progress).map(([runtime, entry]) => [
          runtime,
          entry && typeof entry === 'object' && !Array.isArray(entry)
            ? { ...entry, step: migrateStep((entry as { step?: unknown }).step, version) }
            : entry,
        ]),
      ),
    };
  },
  storage: createInstanceScopedJSONStorage(),
  partialize: (state) => ({ progress: state.progress }),
  merge: (persisted, current) => {
    const value = persisted as { progress?: unknown } | undefined;
    const progress: Record<string, SetupTourProgress> = {};
    if (value?.progress && typeof value.progress === 'object' && !Array.isArray(value.progress)) {
      for (const [runtime, rawEntry] of Object.entries(value.progress)) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
        const entry = rawEntry as { step?: unknown; dismissed?: unknown };
        if (isSetupTourStep(entry.step) && typeof entry.dismissed === 'boolean') {
          progress[runtime] = { step: entry.step, dismissed: entry.dismissed };
        }
      }
    }
    return { ...current, progress, openedRuntime: null };
  },
}));

subscribeRuntimeEndpointChanged((detail) => {
  if (isRuntimeInstanceChange(detail)) void useSetupTourStore.persist.rehydrate();
});
