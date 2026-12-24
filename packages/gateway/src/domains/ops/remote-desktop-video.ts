// Only discard whole access units. A fragment already in flight must finish before
// the next message, and dependent frames cannot resume until a fresh keyframe.
const MAX_BACKLOG_BYTES = 256 * 1024;

export function isDependentVideoStream(bytes: Uint8Array): boolean {
  return bytes.length > 16 && bytes[0] === 0x59 && bytes[1] === 0x52 && bytes[2] === 1 && (bytes[3] === 1 || bytes[3] === 2);
}

export function createVideoFlow(buffered: () => number, requestKeyframe: () => void) {
  let waiting = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let epoch = 0;
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const congested = () => buffered() > MAX_BACKLOG_BYTES;
  const recover = () => {
    if (timer) return;
    waiting = true;
    epoch++;
    timer = setTimeout(() => {
      timer = undefined;
      if (congested()) recover();
      else requestKeyframe();
    }, 50);
    timer.unref?.();
  };
  return {
    admit(bytes: Uint8Array): number | undefined {
      if (waiting && !(bytes[4] & 1)) return;
      if (congested()) {
        recover();
        return;
      }
      waiting = false;
      cancel();
      return epoch;
    },
    current: (ticket: number) => ticket === epoch,
    recover,
    cancel,
  };
}
