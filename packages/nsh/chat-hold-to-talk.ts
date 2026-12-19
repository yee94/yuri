import { signal } from 'nsh';
import type { VoiceTestAsrSession } from './settings-voice-test-core';

type Intent = 'send' | 'cancel' | 'edit';
type Completion = Exclude<Intent, 'cancel'>;
type Point = { identifier: number; pageX: number; pageY: number };
type Targets = { middle: number; top: number; bottom: number };
/** `heard` is the furthest recognized text; on failure it is kept as an editable draft instead of being dropped. */
type Capture = { cleanup?: () => Promise<void>; session?: VoiceTestAsrSession; release?: Completion; heard: string };

/** Keeps the trailing portion of long speech visible, eliding earlier text with a leading ellipsis. */
export function tailHoldTranscript(text: string, maxUnits: number): string {
  if (!text || maxUnits <= 2) return text;
  const chars = Array.from(text);
  const unitOf = (ch: string) => ((ch.codePointAt(0) ?? 0) > 0x2e7f ? 1 : .56);
  let total = 0;
  for (let i = 0; i < chars.length; i++) total += unitOf(chars[i]);
  if (total <= maxUnits) return text;
  const budget = maxUnits - 1;
  let used = 0, cut = chars.length;
  for (let i = chars.length - 1; i >= 0; i--) {
    const w = unitOf(chars[i]);
    if (used + w > budget) break;
    used += w;
    cut = i;
  }
  while (cut < chars.length && /\s/.test(chars[cut])) cut++;
  return `…${chars.slice(cut).join('')}`;
}

export function createChatHoldToTalk(input: {
  canStart: (hold: boolean) => boolean;
  start: (request: { current: () => boolean; onCancel: (cleanup: () => Promise<void>) => void; partial: (text: string) => void; level: (value: number) => void; invalidated: () => void }) => Promise<VoiceTestAsrSession>;
  active: (active: boolean, held: boolean) => void; haptic: (style: 'light' | 'medium') => void; focus: () => void; complete: (intent: Completion, text: string) => void; failed: () => void;
  /** Live caption before release; retries after release re-recognize from the start and are not forwarded. */
  partial?: (text: string) => void;
}) {
  const phase = signal<'idle' | 'starting' | 'recording' | 'processing'>('idle'), held = signal(false), intent = signal<Intent>('send'), caption = signal(''), level = signal(0);
  let gesture: (Point & { lastX: number; lastY: number }) | undefined, timer: ReturnType<typeof setTimeout> | undefined, capture: Capture | undefined, targets: Targets | undefined, retiring: Promise<void> | undefined;

  const clearGesture = () => { clearTimeout(timer); timer = undefined; gesture = undefined; held.set(false); targets = undefined; };
  const reset = () => { clearGesture(); capture = undefined; caption.set(''); level.set(0); intent.set('send'); phase.set('idle'); input.active(false, false); };
  const retire = (fn: () => Promise<void>) => { const p = Promise.resolve().then(fn).catch(() => {}); retiring = p; void p.then(() => { if (retiring === p) retiring = undefined; }); return p; };
  const cancel = () => { const prev = capture; if (!prev) { clearGesture(); return; } reset(); if (prev.cleanup) void retire(prev.cleanup); };
  const fail = (v: Capture) => {
    if (capture !== v) return;
    const heard = v.heard.trim();
    cancel();
    if (heard) input.complete('edit', heard);
    input.failed();
  };

  async function finish(value: Capture) {
    const { session, release: selection } = value;
    if (!session || !selection || capture !== value) return;
    try {
      const result = await session.finish();
      if (capture !== value) return;
      if (value.cleanup) await retire(value.cleanup);
      if (capture !== value) return;
      reset();
      const text = result.text.trim(); if (text) input.complete(selection, text);
    } catch { fail(value); }
  }
  function begin(hold: boolean) {
    if (capture || retiring || !input.canStart(hold)) return false;
    const value: Capture = { heard: '' }; capture = value; held.set(hold); phase.set('starting'); input.active(true, hold);
    const current = () => capture === value;
    void input.start({
      current, onCancel: fn => { value.cleanup = fn; },
      partial: t => {
        if (!current()) return;
        // After release, partials come from automatic retries re-recognizing the same audio from the start.
        if (!value.release || t.length >= value.heard.length) value.heard = t;
        if (!value.release && caption() !== t) { caption.set(t); input.partial?.(t); }
      },
      level: n => { if (current() && !value.release && level() !== n) level.set(n); },
      invalidated: () => fail(value),
    }).then(session => { if (!current()) return; value.session = session; if (value.release) void finish(value); else phase.set('recording'); }, () => fail(value));
    return true;
  }
  const release = (selection: Completion | 'cancel') => {
    const value = capture; if (!value || value.release) return;
    if (selection === 'cancel') { cancel(); return; }
    value.release = selection; clearGesture(); level.set(0); phase.set('processing'); void finish(value);
  };
  return {
    phase, held, intent, caption, level, cancel, setTargets: (v: Targets) => { targets = v; },
    down(point: Point) {
      if (gesture || capture || retiring || !input.canStart(true)) return;
      gesture = { ...point, lastX: point.pageX, lastY: point.pageY };
      timer = setTimeout(() => { timer = undefined; if (gesture && !begin(true)) clearGesture(); }, 300);
    },
    move(point: Point) {
      if (!gesture || gesture.identifier !== point.identifier || (point.pageX === gesture.lastX && point.pageY === gesture.lastY)) return;
      gesture.lastX = point.pageX; gesture.lastY = point.pageY;
      const dx = point.pageX - gesture.pageX;
      if (!held()) { if (Math.hypot(dx, point.pageY - gesture.pageY) > 12) clearGesture(); return; }
      const next = targets && point.pageY >= targets.top && point.pageY <= targets.bottom ? (point.pageX < targets.middle ? 'cancel' : 'edit') : dx <= -64 ? 'cancel' : dx >= 64 ? 'edit' : 'send';
      if (intent() !== next) { intent.set(next); input.haptic(next === 'send' ? 'light' : 'medium'); }
    },
    up(point: Point) {
      if (!gesture || gesture.identifier !== point.identifier) return;
      if (held()) { release(intent()); return; }
      clearGesture(); if (input.canStart(true)) input.focus();
    },
    interrupt: (point: Point) => { if (gesture?.identifier === point.identifier) cancel(); },
    startInline() {
      if (gesture || !begin(false)) return false;
      input.haptic('light');
      return true;
    },
    finishInline(selection: Completion) {
      if (!held()) release(selection);
    },
  };
}
