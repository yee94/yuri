import { describe, expect, it } from 'vitest';
import { featureFixture, item, settle } from './tests/features-fixture';
import { record } from './model';

describe('TaskEditor uncertain receipt recovery', () => {
  it('creates a global script through the global task collection without fetching models', async () => {
    const f = featureFixture({ request: async call => call.method === 'POST' ? { task: record(call.body).task } : {} });
    const page = f.element('task'); await settle();
    (f.find(page, node => node.props.testID === 'features-task-name').props.onChange as (v: string) => void)('Global workflow');
    (f.find(page, node => node.type === 'ScheduleCode').props.onChange as (v: string) => void)('return 42;');
    (f.header(page, 'features-task-save').props.onPress as () => void)(); await settle();
    expect(f.calls.find(call => call.method === 'POST')).toMatchObject({ path: '/api/yuri/scheduled-tasks', body: { projectId: '', task: { name: 'Global workflow', execution: { kind: 'script', source: 'return 42;' } } } });
    expect(f.calls.some(call => call.path.includes('/catalog/providers'))).toBe(false);
    expect(f.done()).toBe(1);
  });

  it('allows explicit confirmed discard of a stuck uncertain receipt and suppresses duplicate uncertain toast description', async () => {
    const receipts = new Map<string, string>();
    let rejectNext = true;
    const f = featureFixture({
      item,
      receipts,
      request: async call => {
        if (call.method === 'PATCH') {
          if (rejectNext) throw new Error('Host returned non-JSON fallback');
          return { task: record(call.body).task, tasks: [record(call.body).task], schedulerSynced: true };
        }
        if (call.path.endsWith('/scheduled-tasks') && call.method === 'GET') return { tasks: [item.task] };
        return call.path.startsWith('/api/agent') ? [] : { schemaVersion: 1, providers: [] };
      },
    });
    const root = f.element('task');
    await settle();

    // Mutate name and fail without 4xx status -> enters uncertain state
    (f.find(root, node => node.props.testID === 'features-task-name').props.onChange as (v: string) => void)('Updated task');
    const save = () => (f.header(root, 'features-task-save').props.onPress as () => void)();
    save();
    await settle();
    expect(f.state(root).uncertain()).toBe(true);
    expect(receipts.size).toBe(1);

    // Refresh status sees unchanged server task -> throws chat.questionDelegate.uncertain
    save();
    await settle();
    expect(f.state(root).uncertain()).toBe(true);
    expect(f.state(root).error()).toBe('chat.questionDelegate.uncertain');

    // Feedback toast must not repeat identical uncertain text in description
    const feedback = f.find(root, node => typeof node.type === 'function' && node.type.name === 'Feedback');
    const renderedFeedback = (feedback.type as (props: Record<string, unknown>) => typeof root)(feedback.props);
    const toast = f.find(renderedFeedback, node => node.props.testID === 'features-write-uncertain');
    expect(toast.props.title).toBe('chat.questionDelegate.uncertain');
    expect(toast.props.description).toBe('');

    // Cancelling explicit discard keeps uncertain state and journal intact
    const discardRow = f.find(root, node => node.props.testID === 'features-uncertain-discard');
    f.setAnswer('cancel');
    (discardRow.props.onPress as () => void)();
    await settle();
    expect(f.state(root).uncertain()).toBe(true);
    expect(receipts.size).toBe(1);

    // Confirming explicit discard clears receipt and unlocks saving again
    f.setAnswer('discard');
    (discardRow.props.onPress as () => void)();
    await settle();
    expect(f.state(root).uncertain()).toBe(false);
    expect(f.state(root).error()).toBe('');
    expect(receipts.get('features-fixture:task:project:task') || '').toBe('');

    // Subsequent save succeeds normally
    rejectNext = false;
    save();
    await settle();
    expect(f.done()).toBe(1);
    expect(f.calls.filter(call => call.method === 'PATCH')).toHaveLength(2);
  });
});
