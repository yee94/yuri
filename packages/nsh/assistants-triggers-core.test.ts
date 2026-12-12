import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); };
  return { signal };
});
vi.mock('nsh', () => ({
  signal: h.signal,
  cleanup: () => {},
  batch: <T>(work: () => T) => work(),
  untracked: <T>(work: () => T) => work(),
  lifecycle: () => 'active',
  effect: () => {},
  Storage: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
  host: { available: () => false, on: () => () => {}, call: async () => ({}) },
}));
vi.mock('./i18n', () => ({ t: (key: string) => key }));
vi.mock('./confirm-dialog', () => ({ showNativeConfirm: vi.fn() }));

import {
  readAssistantTriggers,
  readTriggerRuns,
  triggerDisplayName,
  triggerSummary,
} from './assistants-triggers-core';

describe('assistants-triggers-core', () => {
  it('parses and sorts code triggers and projected session/project watches', () => {
    const items = readAssistantTriggers({
      triggers: [
        {
          id: 'trig_paused',
          assistantId: 'asst_1',
          name: 'Paused rule',
          enabled: false,
          kind: 'session.settled',
          origin: 'trigger',
          config: { status: 'error' },
          source: 'return 1;',
          once: false,
          overlap: 'skip',
          state: { lastRunAt: null, lastStatus: null, lastError: null, lastRunId: null },
          createdAt: 200,
          updatedAt: 200,
        },
        {
          id: 'watch:session:ses_9',
          assistantId: 'asst_1',
          name: 'ses_9',
          enabled: true,
          kind: 'session.settled',
          origin: 'session_watch',
          readonly: true,
          config: { sessionId: 'ses_9', status: 'any' },
          source: 'return 1;',
          once: true,
          overlap: 'skip',
          state: { lastRunAt: null, lastStatus: 'running', lastError: null, lastRunId: null },
          createdAt: 300,
          updatedAt: 300,
        },
        {
          id: 'trig_active',
          assistantId: 'asst_1',
          name: 'Active rule',
          enabled: true,
          kind: 'session.settled',
          origin: 'trigger',
          config: { projectId: 'prj_1', status: 'complete' },
          source: 'return 2;',
          once: true,
          overlap: 'queue',
          state: { lastRunAt: 100, lastStatus: 'success', lastError: null, lastRunId: 'run_1' },
          createdAt: 100,
          updatedAt: 150,
        },
      ],
    });
    expect(items.map(i => i.id)).toEqual(['watch:session:ses_9', 'trig_active', 'trig_paused']);
    expect(items[0]?.origin).toBe('session_watch');
    expect(items[0]?.readonly).toBe(true);
    expect(triggerDisplayName(items[0]!)).toContain('ses_9');
  });

  it('rejects malformed trigger responses', () => {
    expect(() => readAssistantTriggers({})).toThrow('invalid_response');
  });

  it('builds a readable summary and parses event-triggered run DTOs', () => {
    const [trigger] = readAssistantTriggers({
      triggers: [{
        id: 't1',
        assistantId: 'a1',
        name: 'Check PR',
        enabled: true,
        kind: 'session.settled',
        origin: 'trigger',
        config: { projectId: 'prj_1', status: 'complete' },
        source: 'return 1;',
        once: true,
        overlap: 'queue',
        state: { lastRunAt: 10, lastStatus: 'success', lastError: null, lastRunId: 'r1' },
        createdAt: 10,
        updatedAt: 10,
      }],
    });
    const summary = triggerSummary(trigger!, [{ id: 'prj_1', label: 'Yuri' }]);
    expect(summary).toContain('Yuri');

    const runs = readTriggerRuns({
      runs: [{
        id: 'run_evt_1',
        projectId: '',
        taskId: '',
        taskName: 'Check PR',
        trigger: 'event',
        status: 'success',
        sessionId: null,
        directory: null,
        error: null,
        startedAt: 1000,
        finishedAt: 1200,
        durationMs: 200,
        triggerId: 't1',
        assistantId: 'a1',
        event: { source: 'session', name: 'session.settled', id: 'e1', at: 1000, data: { sessionID: 's1' } },
      }],
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.trigger).toBe('event');
  });
});
