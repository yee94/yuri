import { host } from 'nsh';
import { native } from './runtime';

export type SpeechResult = {
  text: string;
  isFinal?: boolean;
};

export type SpeechEnd = {
  error?: string;
};

export interface SpeechSession {
  on(event: 'result', listener: (result: SpeechResult) => void): () => void;
  on(event: 'end', listener: (result: SpeechEnd) => void): () => void;
  stop(): void;
  abort(): void;
}

let nextSessionID = 1;

export const Speech = {
  async available(): Promise<boolean> {
    if (!host.available()) return false;
    try {
      return (await native<boolean>('systemSpeech.available')) === true;
    } catch {
      return false;
    }
  },

  start(options: { interim?: boolean } = {}): SpeechSession {
    const sessionID = nextSessionID++;
    const resultListeners = new Set<(result: SpeechResult) => void>();
    const endListeners = new Set<(result: SpeechEnd) => void>();
    let ended = false;
    let lastEnd: SpeechEnd | undefined;

    const unsubscribe = host.on('systemSpeech.event', payload => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      const event = payload as Record<string, unknown>;
      if (event.sessionID !== sessionID) return;
      if (event.type === 'result' && typeof event.text === 'string') {
        const result: SpeechResult = { text: event.text, isFinal: event.isFinal === true };
        resultListeners.forEach(listener => listener(result));
      } else if (event.type === 'end') {
        if (ended) return;
        ended = true;
        unsubscribe();
        const end: SpeechEnd = typeof event.error === 'string' && event.error ? { error: event.error } : {};
        lastEnd = end;
        endListeners.forEach(listener => listener(end));
      }
    });

    void native('systemSpeech.start', { sessionID, interim: options.interim !== false }).catch(failure => {
      if (ended) return;
      ended = true;
      unsubscribe();
      const end: SpeechEnd = { error: failure instanceof Error ? failure.message : String(failure ?? 'speech_failed') };
      lastEnd = end;
      endListeners.forEach(listener => listener(end));
    });

    return {
      on(event: 'result' | 'end', listener: ((result: SpeechResult) => void) | ((result: SpeechEnd) => void)) {
        if (event === 'result') {
          const fn = listener as (result: SpeechResult) => void;
          resultListeners.add(fn);
          return () => resultListeners.delete(fn);
        }
        const fn = listener as (result: SpeechEnd) => void;
        if (ended && lastEnd) {
          queueMicrotask(() => fn(lastEnd!));
          return () => {};
        }
        endListeners.add(fn);
        return () => endListeners.delete(fn);
      },
      stop() {
        if (ended) return;
        void native('systemSpeech.stop', { sessionID }).catch(() => {});
      },
      abort() {
        if (ended) return;
        ended = true;
        unsubscribe();
        void native('systemSpeech.abort', { sessionID }).catch(() => {});
      },
    };
  },
};
