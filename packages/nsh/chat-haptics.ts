import { lifecycle, platform } from 'nsh';
import { Haptics } from 'nsh/mobile';
import { shouldTriggerHaptic, shouldTriggerStreamingTextHaptic } from '../ui/src/sync/streaming-haptic-events';
import { text, type Message, type RuntimeEvent } from './model';

const ANDROID_STREAM_MIN_INTERVAL_MS = 60;
let lastPulse = -Infinity;
let lastTextPulse = -Infinity;

function pulse(now: number, feedback: 'light' | 'selection' = 'selection') {
  if (platform.os !== 'ios' && platform.os !== 'android' || lifecycle() !== 'active') return false;
  if (feedback === 'light') Haptics.impact('light');
  else Haptics.selection();
  lastPulse = now;
  return true;
}

/** Call only from the completed press handler of an enabled control. */
export function chatPressFeedback() {
  pulse(performance.now());
}

/** Receives only changed parts adopted from the foreground session's live stream. */
export function chatStreamFeedback(event: RuntimeEvent, previous: Message | undefined, showReasoning: () => boolean) {
  const now = performance.now();
  const ios = platform.os === 'ios';
  if (ios ? !shouldTriggerHaptic(lastPulse, now) : now - lastPulse < ANDROID_STREAM_MIN_INTERVAL_MS) return;
  const feedback = ios ? 'light' : 'selection';

  switch (event.type) {
    case 'session.reasoning.delta':
    case 'session.reasoning.ended': {
      if (!showReasoning() || !text(event.type.endsWith('.delta') ? event.body.delta : event.body.text).trim()) return;
      const ordinal = typeof event.body.ordinal === 'number' ? event.body.ordinal : 0;
      const prior = previous?.content?.find(part => part.type === 'reasoning' && part.ordinal === ordinal);
      if (text(prior?.text ?? (ordinal === 0 && !previous?.content ? previous?.reasoning : '')).trim()) return;
      break;
    }
    case 'session.tool.input.started':
    case 'session.tool.called':
      if (previous?.tools.some(tool => tool.id === event.body.id)) return;
      break;
    case 'session.text.delta':
      if (!ios && !shouldTriggerStreamingTextHaptic(lastTextPulse, now)) return;
      if (!text(event.body.delta).trim()) return;
      if (pulse(now, feedback) && !ios) lastTextPulse = now;
      return;
    default:
      return;
  }
  pulse(now, feedback);
}
