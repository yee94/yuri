type Frame = { type: number; payload: Uint8Array; wireBytes: number };

export function createServicePipe() {
  const chunks: Frame[] = [];
  let ended = false;
  let failure: Error | null = null;
  let waiter: { resolve: (val: Frame | null) => void; reject: (err: Error) => void } | null = null;

  return {
    async write(type: number, payload: Uint8Array) {
      if (ended || failure) throw failure ?? new Error('closed');
      const copy = { type, payload: payload.slice(), wireBytes: 9 + payload.length };
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve(copy);
      } else {
        chunks.push(copy);
      }
      return copy.wireBytes;
    },
    end() {
      if (ended) return;
      ended = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve(null);
      }
    },
    fail(err: Error) {
      if (failure) return;
      failure = err;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.reject(err);
      }
    },
    read(): Promise<Frame | null> {
      if (chunks.length > 0) return Promise.resolve(chunks.shift()!);
      if (failure) return Promise.reject(failure);
      if (ended) return Promise.resolve(null);
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject };
      });
    },
  };
}
