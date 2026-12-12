import type { I18nKey } from '../ui/src/lib/i18n/messages/en';

type FeedbackDetails = Readonly<{ title: string; description: string }>;
/** Presentation owns dismissal and retry admission; it never changes a failed domain's authority. */
export type ErrorFeedback = Readonly<{ id: number; message: string; details?: FeedbackDetails; visible: boolean; busy: boolean; current: () => boolean; retry?: () => Promise<unknown> }>;
export function feedbackErrorKey(error: unknown) {
  const f = error && typeof error === 'object' ? error as { code?: unknown; status?: unknown; message?: unknown } : {};
  if (f.code === 'ERR_ACCESS_DENIED' || (typeof f.message === 'string' && f.message.startsWith('nsh/host:') && f.message.includes('not granted'))) return 'native.feedback.permission';
  if (f.status === 401 || f.status === 403) return 'native.feedback.authorization';
  if (f.code === 'ETIMEDOUT' || f.code === 'ECONNREFUSED' || f.code === 'ERR_NETWORK' || (typeof f.status === 'number' && f.status >= 502 && f.status <= 504)) return 'native.feedback.connection';
  return 'native.feedback.operation';
}
// Only known diagnostics and numeric HTTP statuses may reach the notice.
export function feedbackDetails(error: unknown, t: (key: I18nKey) => string): FeedbackDetails {
  const failure = error && typeof error === 'object' ? error as { message?: unknown; status?: unknown } : {};
  const key = feedbackErrorKey(error);
  if (key === 'native.feedback.operation') {
    switch (failure.message) {
      case 'Invalid scheduled tasks snapshot':
        return { title: t('sessions.scheduledTasks.dialog.toast.loadFailed'), description: t('native.feedback.invalidList') };
      case '部分项目的定时任务未能加载':
        return { title: t('sessions.scheduledTasks.dialog.toast.loadFailed'), description: t('sessions.scheduledTasks.workspace.partialLoadWarning') };
      case 'Invalid projects catalog':
        return { title: t('native.feedback.projects'), description: t('native.feedback.invalidList') };
      case 'Invalid assistants snapshot':
        return { title: t('native.feedback.assistants'), description: t('native.feedback.invalidList') };
    }
  }
  const status = failure.status;
  const http = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
  const title = t('native.feedback.failed');
  return { title: http ? `${title} · HTTP ${status}` : title, description: t(key === 'native.feedback.operation' ? 'native.feedback.retry' : key) };
}

export function createErrorFeedback(input: { read: () => ErrorFeedback | null; write: (value: ErrorFeedback | null) => void }) {
  let serial = 0;
  return {
    publish(message: string, current: () => boolean, retry?: () => Promise<unknown>, details?: FeedbackDetails) { if (current()) input.write({ id: ++serial, message, details, visible: true, busy: false, current, ...(retry ? { retry } : {}) }); },
    resolve(id: number) { if (input.read()?.id === id) input.write(null); },
    dismiss(id: number) { const v = input.read(); if (v?.id === id) input.write({ ...v, visible: false }); },
    retire() { serial++; input.write(null); },
    async retry(id: number) {
      const v = input.read();
      if (!v || v.id !== id || v.busy || !v.retry || !v.current()) return;
      input.write({ ...v, busy: true });
      try { await v.retry(); if (input.read()?.id === id && v.current()) input.write(null); }
      catch {
        // The captured action may contain a write with an unknown outcome. Only
        // explicitly supplied owner recovery callbacks can reach this branch.
        const latest = input.read(); if (latest?.id === id && v.current()) input.write({ ...latest, busy: false });
      }
    },
  };
}
export function feedbackGeometry(size: { height: number; width: number }, insets: { top: number; bottom: number; left: number; right: number }) {
  const width = Math.min(560, Math.max(0, size.width - 2 * (Math.max(insets.left, insets.right) + 16))), inset = (size.width - width) / 2;
  return { top: insets.top + 16, left: inset, right: inset, maxHeight: Math.max(0, size.height - insets.top - insets.bottom - 32) * .6 };
}
