/** Presentation owns dismissal and retry admission; it never changes a failed domain's authority. */
export type ErrorFeedback = Readonly<{ id: number; message: string; visible: boolean; busy: boolean; current: () => boolean; retry?: () => Promise<unknown> }>;
export function feedbackErrorKey(error: unknown) {
  const f = error && typeof error === 'object' ? error as { code?: unknown; status?: unknown; message?: unknown } : {};
  if (f.code === 'ERR_ACCESS_DENIED' || (typeof f.message === 'string' && f.message.startsWith('nsh/host:') && f.message.includes('not granted'))) return 'native.feedback.permission';
  if (f.status === 401 || f.status === 403) return 'native.feedback.authorization';
  if (f.code === 'ETIMEDOUT' || f.code === 'ECONNREFUSED' || f.code === 'ERR_NETWORK' || (typeof f.status === 'number' && f.status >= 502 && f.status <= 504)) return 'native.feedback.connection';
  return 'native.feedback.operation';
}
export function createErrorFeedback(input: { read: () => ErrorFeedback | null; write: (value: ErrorFeedback | null) => void }) {
  let serial = 0;
  return {
    publish(message: string, current: () => boolean, retry?: () => Promise<unknown>) { if (current()) input.write({ id: ++serial, message, visible: true, busy: false, current, ...(retry ? { retry } : {}) }); },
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
