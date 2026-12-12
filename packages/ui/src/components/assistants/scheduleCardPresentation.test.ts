import { describe, expect, it } from 'vitest';
import { parseAssistantContactCardAdmission, parseAssistantScheduledTasksPage } from '@/queries/assistantDTO';
import { getScheduleCardPresentation, isGlobalScheduleCard } from './scheduleCardPresentation';

describe('global schedule cards', () => {
  it('identifies a global task by an empty projectID only', () => {
    expect(isGlobalScheduleCard({ projectID: '' })).toBe(true);
    expect(isGlobalScheduleCard({ projectID: 'p1' })).toBe(false);
    expect(isGlobalScheduleCard({})).toBe(false);
  });

  it('parses a schedule card and a linked task entry with projectID ""', () => {
    const admission = parseAssistantContactCardAdmission({
      messageID: 'm1',
      admitted: true,
      card: { type: 'card', cardType: 'schedule', taskID: 'g1', projectID: '', name: 'Global', kind: 'daily', time: '08:00', timezone: 'UTC', prompt: 'return 1' },
    });
    expect(admission.card).toMatchObject({ cardType: 'schedule', projectID: '', taskID: 'g1' });
    const page = parseAssistantScheduledTasksPage({
      tasks: [{ assistantID: 'a', projectID: '', taskID: 'g1', createdAt: 1, task: null }],
    });
    expect(page.tasks[0]).toMatchObject({ projectID: '', taskID: 'g1' });
  });

  it('presents a global daily card with its translated scope and time', () => {
    const t = (key: string) => key === 'settings.common.scope.global' ? '全局' : key;
    const view = getScheduleCardPresentation({ projectID: '', kind: 'daily', time: '08:00', timezone: 'UTC', times: ['08:00'] }, t);
    expect(view).toMatchObject({ value: '08:00', scopeLabel: '全局' });
  });
});
