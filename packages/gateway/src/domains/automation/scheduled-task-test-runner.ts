import { randomUUID } from 'node:crypto';
import type { ScriptRunner, ScriptRunStore } from '../scripts/contract.ts';

/** Runs a controlled result through the same store used by the production runner. */
export function makeScheduledTaskTestRunner(
  store: ScriptRunStore,
  admit: () => Promise<string> = async () => 'ses_test',
  settle: () => Promise<void> = async () => {},
  clock = Date.now,
): ScriptRunner {
  return {
    async start(request) {
      const runId = `run_${randomUUID()}`;
      const startedAt = clock();
      await store.begin({ ...request, runId, name: request.name ?? 'Test', startedAt });
      await store.linkSession?.(runId, await admit(), '/work/p1');
      const done = (async () => {
        await settle();
        const outcome = { runId, status: 'success' as const, trace: [], logs: '', startedAt, finishedAt: clock() };
        await store.finish({ outcome });
        return outcome;
      })();
      return { runId, done };
    },
    cancel: () => false,
    isTaskRunning: () => false,
  };
}
