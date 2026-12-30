import { describe, expect, it } from 'vitest';
import { applySessionContent, messageFrom, messagesFrom, type Message } from './model';
import { nativeRowTurnPresentation, nativeSessionReplyStatus, nativeSessionRowGap, nativeTurnPresentation } from './transcript-tools-turn-model';
import { createNativePendingHeaders, hasNativeTurnErrorSource, isEmptyInitialAssistantRow, nativeTurnError, nativeTurnHeaderMessage, nativePendingHeader, nativeUserActionsVisible, nativeTurnModelName, nativeTurnInterruption } from './transcript-tools-turn-model';
import { nativeBodyRows, nativeMessageEntry } from './transcript-body-model';
import { createHost } from './tests/transcript-host.js';
const message = (raw: Record<string, unknown>) => messageFrom(raw)!;

describe('authoritative native turn identity and settle metadata', () => {
  it('shows historical metrics from the production transcript fixture wire records', () => {
    const response = createHost().call('runtime.request', { path: '/api/session/ses_1/message?', method: 'GET' });
    const rows = messagesFrom(response.body, false).messages;
    const presentation = nativeTurnPresentation(rows);
    expect(presentation.get(rows.at(-1)!.id)).toMatchObject({ footer: true, tps: '7.5 tok/s', duration: '4.3s' });
    expect([...presentation.values()].filter(row => row.header)).toHaveLength(1);
    expect([...presentation.values()].filter(row => row.footer)).toHaveLength(1);
    const assistant = nativeBodyRows(rows).find(row => row.head.role === 'assistant')!;
    expect(assistant.head.id).toBe('history-answer');
    expect(assistant.tail.id).toBe('history-final-answer');
    expect(assistant.turn).toMatchObject({ completionDisposition: 'normal', hasConfirmedFinalBody: true, durationMs: 4300 });
    expect(nativeRowTurnPresentation(assistant, true)).toMatchObject({ header: true, footer: true, tps: '7.5 tok/s', duration: '4.3s', startedAt: 1000 });
    expect(nativeTurnPresentation(rows.slice(0, -1)).get('history-answer')).toEqual({ header: true, footer: false, tps: '', duration: '' });
  });
  it('projects persisted model/variant/agent without reading current session selections', () => {
    expect(message({ id: 'a', type: 'assistant', model: { id: 'gpt-6.1-sol', providerID: 'aggregator', variant: 'high', name: 'GPT-6.1 Sol' }, agent: 'build', time: { created: 10, streamed: 20, completed: 30 }, tokens: { output: 2, reasoning: 3 } })).toMatchObject({ modelID: 'gpt-6.1-sol', providerID: 'aggregator', modelName: 'GPT-6.1 Sol', variant: 'high', agent: 'build', time: { created: 10, streamed: 20, completed: 30 }, tokens: { output: 2, reasoning: 3 } });
    const unknown = message({ id: 'unknown', type: 'assistant', metadata: { model: { id: 'not-assistant-authority' }, agent: 'not-assistant-authority' } });
    expect(unknown.modelID).toBeUndefined(); expect(unknown.agent).toBeUndefined();
    expect(message({ id: 'u', type: 'user', metadata: { model: { id: 'old', providerID: 'provider', variant: 'low' }, agent: 'plan' } })).toMatchObject({ modelID: 'old', variant: 'low', agent: 'plan' });
  });
  it('aggregates all assistant provider intervals and only emits settled footer at the last step', () => {
    const rows = [
      message({ id: 'z-user', type: 'user', time: { created: 1000 } }),
      message({ id: 'z-step', type: 'assistant', modelID: 'old', agent: 'build', time: { created: 1100, streamed: 2100, completed: 2200 }, tokens: { output: 10, reasoning: 5 } }),
      message({ id: 'a-step', type: 'assistant', modelID: 'old', agent: 'build', time: { created: 2300, streamed: 4300, completed: 5300 }, tokens: { output: 15 }, finish: 'stop' }),
    ];
    const result = nativeTurnPresentation(rows);
    expect(result.get('z-step')).toEqual({ header: true, footer: false, tps: '', duration: '' });
    expect(result.get('a-step')).toEqual({ header: false, footer: true, tps: '10.0 tok/s', duration: '4.3s', startedAt: 1000 });
  });
  it('does not invent missing throughput clocks, elapsed start, or active footer', () => {
    const row = message({ id: 'a', type: 'assistant', modelID: 'one', tokens: { output: 10 }, time: { created: 10 } });
    expect(nativeTurnPresentation([row]).get('a')).toEqual({ header: true, footer: false, tps: '', duration: '' });
    expect(nativeTurnPresentation([{ ...row, finish: 'stop' }]).get('a')).toEqual({ header: true, footer: false, tps: '', duration: '' });
    expect(nativeTurnPresentation([{ ...row, finish: 'tool-calls' }], true).get('a')?.footer).toBe(false);
  });
  it('keeps one turn header when actual historical model/agent/variant changes mid-turn', () => {
    const first = message({ id: 'one', type: 'assistant', model: { id: 'gpt', variant: 'high' }, agent: 'build' });
    const next: Message = { ...first, id: 'two', variant: 'low' };
    expect(nativeTurnPresentation([first, next]).get('two')?.header).toBe(false);
  });
  it('does not settle a completed tool step, including with a queued user', () => {
    const step = message({ id: 'step', type: 'assistant', time: { completed: 30 } });
    const queued = message({ id: 'queued', type: 'user', text: 'next' });
    expect(nativeTurnPresentation([step]).get('step')?.footer).toBe(false);
    expect(nativeTurnPresentation([step, queued]).get('step')?.footer).toBe(false);
    expect(nativeTurnPresentation([step, queued, message({ id: 'next', type: 'assistant', finish: 'stop' })]).get('step')?.footer).toBe(true);
  });
  it.each([false, true])('keeps stop plus completed ordinary tools unconfirmed even with idle/busy=%s', live => {
    const user = message({ id: 'user', type: 'user', time: { created: 1000 } });
    const step = message({ id: 'step', type: 'assistant', finish: 'stop', time: { created: 1100, streamed: 3100, completed: 5300 }, tokens: { output: 10, reasoning: 5 }, content: [
      { type: 'text', text: 'Intermediate text' },
      { type: 'tool', tool: 'bash', state: { status: 'completed', output: 'done' } },
    ] });
    expect(nativeTurnPresentation([user, step], live).get('step')).toEqual({ header: true, footer: false, tps: '', duration: '' });
    expect(nativeBodyRows([user, step]).at(-1)!.turn).toMatchObject({ completionDisposition: 'active', hasConfirmedFinalBody: false });
  });
  it('shows a confirmed final footer despite delayed busy status', () => {
    const final = message({ id: 'final', type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'Answer' }] });
    expect(nativeTurnPresentation([final], true).get('final')?.footer).toBe(true);
  });
  it('never adds a model header for user shell turns or checkpoint notices', () => {
    const shell = message({ id: 'shell', type: 'shell', command: 'pwd' });
    const assistant = message({ id: 'answer', type: 'assistant', finish: 'stop' });
    const checkpoint = message({ id: 'checkpoint', type: 'compaction', status: 'completed', reason: 'auto' });
    expect(nativeTurnPresentation([shell, assistant, checkpoint]).get('answer')?.header).toBe(false);
    expect(nativeTurnPresentation([shell, assistant, checkpoint]).get('checkpoint')?.header).not.toBe(true);
    for (const row of nativeBodyRows([shell, assistant, checkpoint])) expect(nativeRowTurnPresentation(row, row.isLastTurn).header).toBe(false);
  });
  it('shows compacting only while live and distinguishes automatic continuation from manual completion and failure', () => {
    const row = (status: string, reason: string) => nativeBodyRows([message({ id: 'c', type: 'compaction', status, reason })])[0];
    const live = { live: true, sending: false, sessionID: 'session', translate: (key: string) => key };
    expect(nativeSessionReplyStatus(row('running', 'manual'), live)).toMatchObject({ label: 'chat.activity.compacting' });
    expect(nativeSessionReplyStatus(row('running', 'auto'), { ...live, live: false })).toBeNull();
    expect(nativeSessionReplyStatus(row('completed', 'auto'), live)).toMatchObject({ generic: true });
    expect(nativeSessionReplyStatus(row('completed', 'manual'), live)).toBeNull();
    expect(nativeSessionReplyStatus(row('failed', 'auto'), live)).toBeNull();
  });
  it('projects the bottom label from live reasoning, tool and text events in the current turn', () => {
    const user = message({ id: 'user', type: 'user', time: { created: 1000 }, text: 'Question' });
    let assistant: Message | undefined;
    const status = () => nativeSessionReplyStatus(nativeBodyRows(assistant ? [user, assistant] : [user]).at(-1), {
      live: true, sending: false, sessionID: 'session', translate: key => key,
    });
    const receive = (type: string, data: Record<string, unknown> = {}) => {
      assistant = applySessionContent(assistant, { key: 'chat', directory: '', type, body: { assistantMessageID: 'answer', ...data } });
    };
    expect(status()).toMatchObject({ generic: true, turnStartedAt: 1000 });
    receive('session.reasoning.started');
    expect(status()).toMatchObject({ label: 'chat.assistantStatus.thinking', generic: false });
    receive('session.reasoning.ended', { text: 'Considered' });
    expect(status()).toMatchObject({ generic: true });
    receive('session.tool.called', { id: 'tool', name: 'mcp.read' });
    expect(status()).toMatchObject({ label: 'chat.assistantStatus.readingFile' });
    receive('session.tool.success', { id: 'tool' });
    expect(status()).toMatchObject({ generic: true });
    receive('session.text.delta', { delta: 'Answer' });
    expect(status()).toMatchObject({ label: 'chat.assistantStatus.composing' });
    receive('session.text.ended', { text: 'Answer' });
    expect(status()).toMatchObject({ generic: true });
    assistant = { ...assistant!, finish: 'stop' };
    // A completed tool on the same step remains a continuation cue.
    expect(status()).toMatchObject({ generic: true });
  });
  it('keeps retry and permission authoritative and dismisses a confirmed final body despite a lagging busy event', () => {
    const user = message({ id: 'user', type: 'user', time: { created: 1000 }, text: 'Question' });
    const row = (body: Record<string, unknown>) => nativeBodyRows([user, message({ id: 'answer', type: 'assistant', ...body })]).at(-1);
    const live = { live: true, sending: false, sessionID: 'session', translate: (key: string) => key };
    const failedStep = row({ error: { message: 'Temporary failure' } });
    const retry = { at: 5000, attempt: 1, error: { message: 'Temporary failure' } };
    expect(nativeSessionReplyStatus(failedStep, { ...live, retry })?.retry).toEqual({ next: 5000, attempt: 1 });
    const tool = row({ content: [{ type: 'tool', tool: 'edit', state: { status: 'running' } }] });
    expect(nativeSessionReplyStatus(tool, { ...live, retry, permission: true })).toMatchObject({ label: 'chat.assistantStatus.waitingForPermission', waiting: true });
    expect(nativeSessionReplyStatus(tool, { ...live, live: false })).toMatchObject({ label: '' });
    expect(nativeSessionReplyStatus(row({ finish: 'stop', content: [{ type: 'text', text: 'Answer' }] }), live)).toBeNull();
  });
  it('uses a complete assistant identity, then user identity, never a hybrid provider/model pair', () => {
    const user = message({ id: 'u', type: 'user', metadata: { model: { providerID: 'user-provider', modelID: 'user-model', variant: 'high' }, agent: 'plan' } });
    const assistant = message({ id: 'a', type: 'assistant', model: { id: 'partial-only' } });
    const rows = nativeBodyRows([user, assistant]);
    expect(nativeTurnHeaderMessage(rows[1]!)).toMatchObject({ providerID: 'user-provider', modelID: 'user-model', variant: 'high', agent: 'plan' });
    const complete = message({ id: 'a', type: 'assistant', mode: 'review', agent: 'build', model: { id: 'wire-model', providerID: 'wire-provider', variant: 'low' } });
    const row = nativeBodyRows([user, complete])[1]!;
    expect(nativeTurnHeaderMessage(row)).toMatchObject({ providerID: 'wire-provider', modelID: 'wire-model', agent: 'review', variant: 'low' });
  });
  it('restricts composer and agent fallback to an active header while allowing session selection for history', () => {
    const row = nativeBodyRows([message({ id: 'a', type: 'assistant', finish: 'stop' })])[0]!;
    const fallback = { composer: { providerId: 'composer', modelId: 'current' }, session: { providerId: 'saved', modelId: 'saved-model' }, agent: 'build' };
    expect(nativeTurnHeaderMessage(row, fallback)).toMatchObject({ providerID: 'saved', modelID: 'saved-model' });
    expect(nativeTurnHeaderMessage(row, fallback).agent).toBeUndefined();
    expect(nativeTurnHeaderMessage(row, { ...fallback, active: true })).toMatchObject({ providerID: 'composer', modelID: 'current', agent: 'build' });
    const metadataOnly = message({ id: 'm', type: 'assistant', metadata: { model: { providerID: 'wrong', id: 'wrong' }, agent: 'wrong' } });
    expect(nativeTurnHeaderMessage(nativeBodyRows([metadataOnly])[0]!).modelID).toBeUndefined();
  });
  it('shares pending-header gates, hides compact commands, and preserves native synthetic identity', () => {
    const user = message({ id: 'u', type: 'user', text: 'Question' });
    const row = nativeBodyRows([user])[0]!;
    expect(nativePendingHeader(row, true, false)).toBe(true);
    expect(nativePendingHeader(row, true, true)).toBe(false);
    expect(nativePendingHeader(row, false, false)).toBe(false);
    const compact = nativeBodyRows([message({ id: 'compact', type: 'user', text: '/compact' })])[0]!;
    expect(nativePendingHeader(compact, true, false)).toBe(false);
    expect(nativeUserActionsVisible(compact)).toBe(false);
    const notice = message({ id: 'n', type: 'synthetic', description: 'Continuing after restart' });
    expect(nativeMessageEntry(notice).info).toMatchObject({ nativeType: 'synthetic', role: 'user', description: 'Continuing after restart' });
  });
  it('labels array/dictionary catalogs with the shared formatter instead of trusting stale wire names', () => {
    const row = message({ id: 'a', type: 'assistant', model: { id: 'some-custom-model', providerID: 'p', name: 'Stale wire label' } });
    expect(nativeTurnModelName(row, [{ id: 'p', models: [{ id: 'some-custom-model', name: 'Array label' }] }])).toBe('Array label');
    expect(nativeTurnModelName(row, [{ id: 'p', models: { 'some-custom-model': { name: 'Dictionary label' } } }])).toBe('Dictionary label');
    expect(nativeTurnModelName(row, [])).toBe('Some Custom Model');
  });
  it('retains a shown pending header across busy/idle gaps but releases it when the assistant arrives or the turn leaves', () => {
    const project = createNativePendingHeaders();
    const user = message({ id: 'u', type: 'user', text: 'Question' });
    const rows = nativeBodyRows([user]);
    expect([...project(rows, false, false)]).toEqual([]);
    expect([...project(rows, true, false)]).toEqual(['u']);
    expect([...project(rows, false, true)]).toEqual(['u']);
    expect([...project(nativeBodyRows([user, message({ id: 'a', type: 'assistant' })]), true, false)]).toEqual([]);
    expect([...project(rows, false, false)]).toEqual([]);
    project(rows, true, false); project([], false, false);
    expect([...project(rows, false, false)]).toEqual([]);
  });
  it('failures own their feedback while stopped turns may keep completion chrome', () => {
    const fatal = message({ id: 'failed', type: 'assistant', error: { type: 'provider.auth', message: 'Authentication failed' }, time: { completed: 20 } });
    const stopped = message({ id: 'stopped', type: 'assistant', error: { type: 'aborted', message: 'Session interrupted by user' }, time: { completed: 20 } });
    expect(nativeTurnPresentation([fatal]).get('failed')?.footer).toBe(false);
    expect(nativeTurnPresentation([stopped]).get('stopped')?.footer).toBe(true);
  });
  it.each([
    [{ type: 'aborted', message: 'Step interrupted' }, { text: 'chat.response.interrupted', icon: 'pause-circle' }],
    [{ type: 'provider.auth', message: 'Provider diagnostic', status: 401 }, undefined],
  ])('applies the same interruption display to live and historical steps', (error, expected) => {
    const user = message({ id: 'u', type: 'user', text: 'Question' });
    const assistant = message({ id: 'a', type: 'assistant', parentID: 'u', content: [{ type: 'text', text: 'Partial reply' }] });
    const live = applySessionContent(assistant, { key: 'chat', type: 'session.step.failed', body: { sessionID: 's', assistantMessageID: 'a', error } })!;
    const history = message({ id: 'a', type: 'assistant', parentID: 'u', error });
    expect(live.text).toBe('Partial reply');
    const liveStatus = nativeTurnInterruption(nativeBodyRows([user, live]).at(-1)!, key => key);
    expect(liveStatus).toEqual(expected);
    expect(liveStatus).toEqual(nativeTurnInterruption(nativeBodyRows([user, history]).at(-1)!, key => key));
  });
  it('suppresses an earlier interruption after recovery even across a visible notice', () => {
    const stopped = message({ id: 'stopped', type: 'assistant', error: { type: 'aborted', message: 'Session interrupted by user' } });
    const notice = message({ id: 'notice', type: 'synthetic', description: 'Continuing after restart' });
    const final = message({ id: 'final', type: 'assistant', content: [{ type: 'text', text: 'Recovered' }], finish: 'stop' });
    const rows = nativeBodyRows([stopped, notice, final]);
    expect(nativeTurnInterruption(rows[0]!, key => key)).toBeUndefined();
    expect(nativeTurnInterruption(nativeBodyRows([stopped])[0]!, key => key)).toEqual({ text: 'chat.response.stopped', icon: 'stop-circle' });
  });
  it('stacks rows split inside the same turn with 0pt while preserving 28pt user and 32pt turn cadence', () => {
    const u1 = message({ id: 'u1', type: 'user', text: 'First question' });
    const a1 = message({ id: 'a1', type: 'assistant', parentID: 'u1', content: [{ type: 'text', text: 'Step 1' }] });
    const restart = message({ id: 'r1', type: 'synthetic', description: 'Continuing after restart' });
    const a2 = message({ id: 'a2', type: 'assistant', parentID: 'u1', content: [{ type: 'text', text: 'Step 2' }], finish: 'stop' });
    const u2 = message({ id: 'u2', type: 'user', text: 'Second question' });
    const resumedAfterRestart = nativeBodyRows([u1, a1, restart, a2, u2]);
    expect(resumedAfterRestart.map(row => row.head.id)).toEqual(['u1', 'a1', 'u2']);
    expect(resumedAfterRestart.map((_, index) => nativeSessionRowGap(resumedAfterRestart, index))).toEqual([28, 32, 28]);
    const restartAtTurnEnd = nativeBodyRows([u1, a1, restart, u2]);
    expect(restartAtTurnEnd.map((_, index) => nativeSessionRowGap(restartAtTurnEnd, index))).toEqual([28, 0, 32, 28]);
    const restartLiveTail = nativeBodyRows([u1, a1, restart]);
    expect(nativeSessionRowGap(restartLiveTail, 2, { suppressTailGap: true })).toBe(0);
    const compaction = message({ id: 'c1', role: 'compaction', content: [{ type: 'compaction', status: 'completed', reason: 'auto' }] });
    const splitByCompaction = nativeBodyRows([u1, a1, compaction, a2, u2]);
    expect(splitByCompaction.map((_, index) => nativeSessionRowGap(splitByCompaction, index))).toEqual([28, 0, 0, 32, 28]);
  });
  it('surfaces fatal assistant errors inline while keeping user interruptions muted', () => {
    const fatal = message({ id: 'a-err', type: 'assistant', error: { type: 'provider.auth', message: 'Invalid API key' }, time: { completed: 20 } });
    const quota = message({ id: 'a-quota', type: 'assistant', error: { type: 'provider.quota', status: 429, message: 'Quota exceeded' }, time: { completed: 20 } });
    const quotaNoMessage = message({ id: 'a-quota-structured', type: 'assistant', error: { type: 'provider.quota', status: 429 }, time: { completed: 20 } });
    const rateLimit = message({ id: 'a-rate', type: 'assistant', error: { type: 'provider.rate-limit', status: 429, message: 'Too many requests' }, time: { completed: 20 } });
    const infoUnavailable = message({ id: 'a-info', type: 'assistant', error: { type: 'compaction.unavailable', message: 'Nothing to compact yet' }, time: { completed: 20 } });
    const stopped = message({ id: 'a-stop', type: 'assistant', error: { type: 'aborted', message: 'Session interrupted by user' }, time: { completed: 20 } });
    const normal = message({ id: 'a-ok', type: 'assistant', content: [{ type: 'text', text: 'Done' }], finish: 'stop' });

    expect(nativeTurnError(nativeBodyRows([fatal])[0]!, key => key)).toMatchObject({
      text: 'chat.response.auth',
      rawMessage: 'Invalid API key',
      variant: 'error',
    });
    expect(nativeTurnError(nativeBodyRows([quota])[0]!, key => key)).toMatchObject({
      text: 'chat.response.quota',
      rawMessage: 'Quota exceeded',
      detail: 'provider.quota · 429',
      variant: 'error',
    });
    const structuredRow = nativeBodyRows([quotaNoMessage])[0]!;
    expect(hasNativeTurnErrorSource(structuredRow)).toBe(true);
    expect(isEmptyInitialAssistantRow(structuredRow)).toBe(false);
    expect(nativeSessionReplyStatus(structuredRow, { live: true, sending: false, sessionID: 'ses_1', translate: key => key })).toBeNull();
    expect(nativeTurnError(structuredRow, key => key)).toMatchObject({
      text: 'chat.response.quota',
      detail: 'provider.quota · 429',
      variant: 'error',
    });
    expect(nativeTurnError(nativeBodyRows([rateLimit])[0]!, key => key)).toMatchObject({
      text: 'chat.response.rateLimit',
      rawMessage: 'Too many requests',
      detail: 'provider.rate-limit · 429',
      variant: 'error',
    });
    expect(nativeTurnError(nativeBodyRows([infoUnavailable])[0]!, key => key)).toMatchObject({
      text: 'chat.response.compactionUnavailable',
      variant: 'info',
    });
    expect(nativeTurnError(nativeBodyRows([stopped])[0]!, key => key)).toBeUndefined();
    expect(hasNativeTurnErrorSource(nativeBodyRows([normal])[0]!)).toBe(false);
    expect(hasNativeTurnErrorSource(nativeBodyRows([normal])[0]!, 'Provider 429 quota exceeded')).toBe(true);
    expect(nativeTurnError(nativeBodyRows([normal])[0]!, key => key, 'Provider 429 quota exceeded')).toMatchObject({
      text: 'chat.response.failed',
      rawMessage: 'Provider 429 quota exceeded',
      variant: 'error',
    });
  });
  it('never collapses a normal user row 28pt gap when suppressTailGap is set', () => {
    const u1 = message({ id: 'u1', type: 'user', text: 'Hello' });
    const rows = nativeBodyRows([u1]);
    expect(nativeSessionRowGap(rows, 0, { suppressTailGap: true })).toBe(28);
  });
  it('does not attach sendingMessage onto a previously settled assistant row before optimistic preview arrives', () => {
    const u1 = message({ id: 'u1', type: 'user', time: { created: 1000 }, text: 'Old question' });
    const a1 = message({ id: 'a1', type: 'assistant', parentID: 'u1', finish: 'stop', content: [{ type: 'text', text: 'Done' }] });
    const settledRow = nativeBodyRows([u1, a1]).at(-1);
    expect(nativeSessionReplyStatus(settledRow, {
      sending: true, pendingID: undefined, live: false, sessionID: 'ses_1', translate: key => key,
    })).toBeNull();
    // Empty session or unsettled user row still reports sendingMessage when sending without a pendingID.
    expect(nativeSessionReplyStatus(undefined, {
      sending: true, pendingID: undefined, live: false, sessionID: 'ses_1', translate: key => key,
    })).toMatchObject({ label: 'chat.assistantStatus.sendingMessage' });
    expect(nativeSessionReplyStatus(nativeBodyRows([u1])[0], {
      sending: true, pendingID: undefined, live: false, sessionID: 'ses_1', translate: key => key,
    })).toMatchObject({ label: 'chat.assistantStatus.sendingMessage' });
  });
  it('detects empty initial assistant rows for zero-flash footer handoff', () => {
    const u1 = message({ id: 'u1', type: 'user', text: 'Hello' });
    const emptyA = message({ id: 'a-empty', type: 'assistant', parentID: 'u1', content: [] });
    const stepStartA = message({ id: 'a-step', type: 'assistant', parentID: 'u1', content: [{ type: 'step-start' }] });
    const textA = message({ id: 'a-text', type: 'assistant', parentID: 'u1', content: [{ type: 'text', text: 'Hi' }] });
    const toolA = message({ id: 'a-tool', type: 'assistant', parentID: 'u1', content: [{ type: 'tool', tool: 'read', state: { status: 'running' } }] });
    expect(isEmptyInitialAssistantRow(nativeBodyRows([u1])[0])).toBe(false);
    expect(isEmptyInitialAssistantRow(nativeBodyRows([u1, emptyA]).at(-1))).toBe(true);
    expect(isEmptyInitialAssistantRow(nativeBodyRows([u1, stepStartA]).at(-1))).toBe(true);
    expect(isEmptyInitialAssistantRow(nativeBodyRows([u1, textA]).at(-1))).toBe(false);
    expect(isEmptyInitialAssistantRow(nativeBodyRows([u1, toolA]).at(-1))).toBe(false);
  });
});
