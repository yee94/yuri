import { describe, expect, it, vi } from 'vitest';
import { createErrorFeedback, createExecutionErrorNoticeTracker, feedbackDetails, feedbackDiagnosticCode, feedbackErrorKey, feedbackGeometry, resolveNativeChatErrorNotice, type ErrorFeedback } from './error-feedback';

const deferred = () => { let resolve!: () => void, reject!: (error: unknown) => void; const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function fixture() {
  let value: ErrorFeedback | null = null;
  const actions = createErrorFeedback({ read: () => value, write: next => { value = next; } });
  return { actions, read: () => value };
}
describe('error feedback recovery contract', () => {
  it('dismisses only the captured notice, keeping its failed state and explicit recovery', async () => {
    const f = fixture(), retry = vi.fn(async () => {});
    f.actions.publish('Safe summary', () => true, retry);
    const first = f.read()!;
    f.actions.dismiss(first.id);
    expect(f.read()).toMatchObject({ visible: false, retry });
    expect(retry).not.toHaveBeenCalled();
    f.actions.publish('Second failure', () => true, retry);
    f.actions.dismiss(first.id);
    expect(f.read()?.visible).toBe(true);
    await f.actions.retry(f.read()!.id);
    expect(retry).toHaveBeenCalledTimes(1); expect(f.read()).toBeNull();
  });
  it('serializes repeated presses and retains a continuing failure for another explicit retry', async () => {
    const f = fixture(), wait = deferred(), retry = vi.fn(() => wait.promise);
    f.actions.publish('Safe summary', () => true, retry); const id = f.read()!.id;
    const pending = f.actions.retry(id); await f.actions.retry(id);
    expect(retry).toHaveBeenCalledTimes(1); expect(f.read()?.busy).toBe(true);
    wait.reject(new Error('private stack/token/path')); await pending;
    expect(f.read()).toMatchObject({ message: 'Safe summary', busy: false, visible: true });
    expect(retry).toHaveBeenCalledTimes(1);
  });
  it('late failed retry cannot overwrite a newer error and late successful retry cannot clear it', async () => {
    for (const fail of [false, true]) {
      const f = fixture(), wait = deferred();
      f.actions.publish('First', () => true, () => wait.promise);
      const pending = f.actions.retry(f.read()!.id);
      f.actions.publish('New failure', () => true);
      if (fail) wait.reject(new Error('old')); else wait.resolve();
      await pending; expect(f.read()?.message).toBe('New failure');
    }
  });
  it('closing during a pending retry stays closed after its failure without clearing the failure', async () => {
    const f = fixture(), wait = deferred();
    f.actions.publish('Safe failure', () => true, () => wait.promise);
    const id = f.read()!.id, pending = f.actions.retry(id);
    f.actions.dismiss(id); wait.reject(new Error('late private failure')); await pending;
    expect(f.read()).toMatchObject({ id, visible: false, busy: false, message: 'Safe failure' });
  });
  it('retired owner cannot retry, publish or adopt a delayed retry completion', async () => {
    const f = fixture(), retry = vi.fn(async () => {}); let lease = 1;
    f.actions.publish('A lease 1', () => lease === 1, retry);
    const old = f.read()!.id; lease = 2;
    await f.actions.retry(old); expect(retry).not.toHaveBeenCalled();
    f.actions.publish('late old failure', () => lease === 1); expect(f.read()?.message).toBe('A lease 1');
    f.actions.retire(); lease = 3;
    f.actions.publish('A lease 3', () => lease === 3, retry);
    await f.actions.retry(old); expect(f.read()?.message).toBe('A lease 3');
  });
  it('provides no replay action for operations without an owner recovery callback', async () => {
    const f = fixture(); f.actions.publish('Unknown write outcome', () => true);
    const entry = f.read()!; await f.actions.retry(entry.id);
    expect(f.read()).toBe(entry); expect(entry.retry).toBeUndefined();
  });
  it('uses actual portrait, landscape and changing safe insets with bounded scroll space', () => {
    const portrait = feedbackGeometry({ height: 852, width: 393 }, { top: 59, bottom: 34, left: 0, right: 0 });
    expect(portrait).toMatchObject({ top: 75, left: 16, right: 16 }); expect(portrait.maxHeight).toBeCloseTo(436.2);
    const landscape = feedbackGeometry({ height: 393, width: 852 }, { top: 0, bottom: 21, left: 59, right: 59 });
    expect(landscape).toEqual({ top: 16, left: 146, right: 146, maxHeight: 204 });
    expect(feedbackGeometry({ height: 100, width: 393 }, { top: 90, bottom: 20, left: 0, right: 0 }).maxHeight).toBe(0);
  });
  it('shows only known explanations and valid HTTP statuses, never arbitrary error content', () => {
    const t = (key: string) => key;
    expect(feedbackDetails({ status: 403, message: 'private' }, t)).toEqual({
      title: 'native.feedback.failed · HTTP 403', description: 'native.feedback.authorization',
    });
    expect(feedbackDetails({ status: '500 private', message: 'Invalid projects catalog /private' }, t)).toEqual({
      title: 'native.feedback.failed', description: 'native.feedback.retry',
    });
    expect(feedbackDetails(new Error('Invalid assistants snapshot'), t)).toEqual({
      title: 'native.feedback.assistants', description: 'native.feedback.invalidList',
    });
  });

  it('classifies native denial, authorization and connection without exposing any raw text', () => {
    expect(feedbackErrorKey(Object.assign(new Error("nsh/host: 'connection.list' not granted: add it to capabilities.host /host/private bearer=secret"), { code: 'ERR_ACCESS_DENIED' }))).toBe('native.feedback.permission');
    expect(feedbackErrorKey({ status: 403, message: 'private' })).toBe('native.feedback.authorization');
    expect(feedbackErrorKey({ status: 503, message: 'private' })).toBe('native.feedback.connection');
    expect(feedbackErrorKey(new Error('private stack'))).toBe('native.feedback.operation');
  });

  it('classifies attachment and remote scope failures with safe allowlisted diagnostic codes only', () => {
    expect(feedbackErrorKey({ message: 'attachment_too_large' })).toBe('chat.chatInput.toast.attachmentsTooLarge');
    expect(feedbackErrorKey({ message: 'attachment_file_limit' })).toBe('chat.chatInput.toast.attachmentLimitReached');
    expect(feedbackErrorKey({ message: 'attachment_photo_limit' })).toBe('chat.chatInput.toast.attachmentLimitReached');
    expect(feedbackErrorKey({ message: 'attachment_read_failed' })).toBe('chat.chatInput.toast.attachFileFailed');
    expect(feedbackErrorKey({ message: 'attachment_empty' })).toBe('chat.chatInput.toast.attachFileFailed');
    expect(feedbackErrorKey({ message: 'attachment_upload_failed:HTTP 400' })).toBe('chat.chatInput.toast.attachFileFailed');
    expect(feedbackErrorKey({ message: 'attachment_upload_failed:verify' })).toBe('chat.chatInput.toast.attachFileFailed');
    expect(feedbackErrorKey({ message: 'invalid_remote_target' })).toBe('native.feedback.connection');
    expect(feedbackErrorKey({ message: 'host_scope_stale' })).toBe('native.feedback.connection');

    expect(feedbackDiagnosticCode('attachment_upload_failed:HTTP 400')).toBe('attachment_upload_failed · HTTP 400');
    expect(feedbackDiagnosticCode('attachment_read_failed')).toBe('attachment_read_failed');
    expect(feedbackDiagnosticCode('attachment_upload_failed:verify')).toBe('attachment_upload_failed:verify');
    expect(feedbackDiagnosticCode('HTTP 502: upstream timeout')).toBe('HTTP 502');
    expect(feedbackDiagnosticCode('private /Users/alice/secret.md token=abc')).toBeUndefined();
    expect(feedbackDiagnosticCode('attachment_upload_failed:HTTP 200')).toBeUndefined();
  });

  it('resolves chat error notices consistently for provider execution errors and technical diagnostics', () => {
    const t = (key: string) => key;
    expect(resolveNativeChatErrorNotice('   ', t, true)).toBe('');
    expect(resolveNativeChatErrorNotice('HTTP 401 Unauthorized', t, true)).toBe('native.feedback.authorization');
    expect(resolveNativeChatErrorNotice('HTTP 503 Service Unavailable', t, true)).toBe('native.feedback.connection');
    expect(resolveNativeChatErrorNotice('HTTP 500 Internal Server Error', t, false)).toBe('native.feedback.operation');
    expect(resolveNativeChatErrorNotice('host_scope_stale', t, true)).toBe('native.feedback.connection');
    expect(resolveNativeChatErrorNotice('You exceeded your current quota (429)\nstack trace', t, true)).toBe('You exceeded your current quota (429)');
    expect(resolveNativeChatErrorNotice('You exceeded your current quota (429)', t, false)).toBe('native.feedback.operation');
    expect(resolveNativeChatErrorNotice('提供商配额已用尽', t, false)).toBe('提供商配额已用尽');
    expect(resolveNativeChatErrorNotice('x'.repeat(161), t, true)).toBe('native.feedback.operation');
  });

  it('deduplicates execution error toasts, suppresses inactive/cold states, and skips canNotify when empty', () => {
    const t = (key: string) => key;
    const tracker = createExecutionErrorNoticeTracker(t);
    const canNotify = vi.fn(() => true);

    expect(tracker.consume('', canNotify)).toBeNull();
    expect(canNotify).not.toHaveBeenCalled();

    let active = false;
    let coldHistoryError = false;
    const gate = () => !coldHistoryError && active;

    // Inactive page suppresses without consuming the error.
    expect(tracker.consume('Quota exceeded for model', gate)).toBeNull();
    // Becoming active delivers once, then deduplicates.
    active = true;
    expect(tracker.consume('Quota exceeded for model', gate)).toBe('Quota exceeded for model');
    expect(tracker.consume('Quota exceeded for model', gate)).toBeNull();

    // Cold history failure suppresses until cleared.
    coldHistoryError = true;
    expect(tracker.consume('Rate limit reached', gate)).toBeNull();
    coldHistoryError = false;
    expect(tracker.consume('Rate limit reached', gate)).toBe('Rate limit reached');

    // Clearing executionError allows the same message to notify again on a future turn.
    expect(tracker.consume('', gate)).toBeNull();
    expect(tracker.consume('Rate limit reached', gate)).toBe('Rate limit reached');
  });
});
