import { lifecycle, platform } from 'nsh';
import { Haptics } from 'nsh/mobile';
import { shouldTriggerHaptic, shouldTriggerStreamingTextHaptic } from '../ui/src/sync/streaming-haptic-events';
import { text, type Message, type RuntimeEvent } from './model';

const ANDROID_STREAM_MIN_INTERVAL_MS = 60;
let lastPulse = -Infinity, lastTextPulse = -Infinity;

function pulse(now: number, feedback: 'light' | 'selection' = 'selection') {
  if ((platform.os !== 'ios' && platform.os !== 'android') || lifecycle() !== 'active') return false;
  if (feedback === 'light') Haptics.impact('light'); else Haptics.selection();
  lastPulse = now; return true;
}

/** Call only from the completed press handler of an enabled control. */
export const chatPressFeedback = () => { pulse(performance.now()); };

/** Receives only changed parts adopted from the foreground session's live stream. */
export function chatStreamFeedback(event: RuntimeEvent, previous: Message | undefined, showReasoning: () => boolean) {
  const now = performance.now(), ios = platform.os === 'ios', feedback = ios ? 'light' : 'selection';
  if (ios ? !shouldTriggerHaptic(lastPulse, now) : now - lastPulse < ANDROID_STREAM_MIN_INTERVAL_MS) return;
  if (event.type === 'session.reasoning.delta' || event.type === 'session.reasoning.ended') {
    if (!showReasoning() || !text(event.type.endsWith('.delta') ? event.body.delta : event.body.text).trim()) return;
    const ordinal = typeof event.body.ordinal === 'number' ? event.body.ordinal : 0;
    const prior = previous?.content?.find(p => p.type === 'reasoning' && p.ordinal === ordinal);
    if (text(prior?.text ?? (ordinal === 0 && !previous?.content ? previous?.reasoning : '')).trim()) return;
  } else if (event.type === 'session.tool.input.started' || event.type === 'session.tool.called') {
    if (previous?.tools.some(t => t.id === event.body.id)) return;
  } else if (event.type === 'session.text.delta') {
    if ((!ios && !shouldTriggerStreamingTextHaptic(lastTextPulse, now)) || !text(event.body.delta).trim()) return;
    if (pulse(now, feedback) && !ios) lastTextPulse = now;
    return;
  } else return;
  pulse(now, feedback);
}
