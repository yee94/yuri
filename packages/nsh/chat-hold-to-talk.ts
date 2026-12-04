import { signal } from 'nsh';
import type { VoiceTestAsrSession } from './settings-voice-test-core';

type Intent = 'send' | 'cancel' | 'edit';
type Completion = Exclude<Intent, 'cancel'> | 'dictate';
type Point = { identifier: number; pageX: number; pageY: number };
type Targets = { middle: number; top: number; bottom: number };
type Capture = {
  cleanup?: () => Promise<void>;
  session?: VoiceTestAsrSession;
  release?: Completion;
};

export function createChatHoldToTalk(input: {
  canStart: (hold: boolean) => boolean;
  start: (request: { current: () => boolean; onCancel: (cleanup: () => Promise<void>) => void; partial: (text: string) => void; level: (value: number) => void; invalidated: () => void }) => Promise<VoiceTestAsrSession>;
  active: (active: boolean, held: boolean) => void;
  haptic: (style: 'light' | 'medium') => void;
  focus: () => void;
  complete: (intent: Completion, text: string) => void;
  failed: () => void;
}) {
  const phase = signal<'idle' | 'starting' | 'recording' | 'processing'>('idle');
  const held = signal(false), intent = signal<Intent>('send');
  const caption = signal(''), level = signal(0);
  let gesture: (Point & { lastX: number; lastY: number }) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let capture: Capture | undefined;
  let targets: Targets | undefined;
  let retiring: Promise<void> | undefined;

  function clearGesture() {
    clearTimeout(timer);
    timer = undefined;
    gesture = undefined;
    held.set(false);
    targets = undefined;
  }
  function reset() {
    clearGesture();
    capture = undefined;
    caption.set(''); level.set(0); intent.set('send');
    phase.set('idle');
    input.active(false, false);
  }
  function retire(cleanup: () => Promise<void>) {
    const pending = Promise.resolve().then(cleanup).catch(() => {});
    retiring = pending;
    void pending.then(() => { if (retiring === pending) retiring = undefined; });
    return pending;
  }
  function cancel() {
    const previous = capture;
    if (!previous) { clearGesture(); return; }
    reset();
    if (previous.cleanup) void retire(previous.cleanup);
  }
  function fail(value: Capture) {
    if (capture !== value) return;
    cancel();
    input.failed();
  }
  async function finish(value: Capture) {
    const session = value.session, selection = value.release;
    if (!session || !selection || capture !== value) return;
    try {
      const result = await session.finish();
      if (capture !== value) return;
      if (value.cleanup) await retire(value.cleanup);
      if (capture !== value) return;
      reset();
      const text = result.text.trim();
      if (text) input.complete(selection, text);
    } catch { fail(value); }
  }
  function begin(hold: boolean) {
    if (capture || retiring || !input.canStart(hold)) return false;
    const value: Capture = {};
    capture = value;
    held.set(hold);
    phase.set('starting');
    input.active(true, hold);
    const current = () => capture === value;
    void input.start({ current, onCancel: cleanup => { value.cleanup = cleanup; },
      partial: text => { if (current() && !value.release && caption() !== text) caption.set(text); },
      level: next => { if (hold && current() && !value.release && level() !== next) level.set(next); },
      invalidated: () => fail(value),
    }).then(session => {
      if (!current()) return;
      value.session = session;
      if (value.release) void finish(value);
      else phase.set('recording');
    }, () => fail(value));
    return true;
  }
  function release(selection: Completion | 'cancel') {
    const value = capture;
    if (!value || value.release) return;
    if (selection === 'cancel') { cancel(); return; }
    value.release = selection;
    clearGesture();
    level.set(0);
    phase.set('processing');
    void finish(value);
  }
  return {
    phase, held, intent, caption, level, cancel,
    setTargets: (value: Targets) => { targets = value; },
    down(point: Point) {
      if (gesture || capture || retiring || !input.canStart(true)) return;
      gesture = { identifier: point.identifier, pageX: point.pageX, pageY: point.pageY, lastX: point.pageX, lastY: point.pageY };
      timer = setTimeout(() => { timer = undefined; if (gesture && !begin(true)) clearGesture(); }, 300);
    },
    move(point: Point) {
      if (!gesture || gesture.identifier !== point.identifier) return;
      if (point.pageX === gesture.lastX && point.pageY === gesture.lastY) return;
      gesture.lastX = point.pageX;
      gesture.lastY = point.pageY;
      const dx = point.pageX - gesture.pageX;
      if (!held()) {
        if (Math.hypot(dx, point.pageY - gesture.pageY) > 12) clearGesture();
        return;
      }
      const next = targets && point.pageY >= targets.top && point.pageY <= targets.bottom
        ? point.pageX < targets.middle ? 'cancel' : 'edit'
        : dx <= -64 ? 'cancel' : dx >= 64 ? 'edit' : 'send';
      if (intent() === next) return;
      intent.set(next);
      input.haptic(next === 'send' ? 'light' : 'medium');
    },
    up(point: Point) {
      if (!gesture || gesture.identifier !== point.identifier) return;
      if (held()) { release(intent()); return; }
      clearGesture();
      if (input.canStart(true)) input.focus();
    },
    interrupt(point: Point) { if (gesture?.identifier === point.identifier) cancel(); },
    toggle() {
      if (gesture || phase() === 'processing') return;
      if (capture) release('dictate');
      else if (begin(false)) input.haptic('light');
    },
  };
}
