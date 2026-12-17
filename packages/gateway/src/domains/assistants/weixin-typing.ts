import { setTimeout as delay } from 'node:timers/promises';
import type { WeixinApi, WeixinBinding } from './weixin-api.ts';

const DEFAULT_REFRESH_MS = 8_000;
const TICKET_TTL_MS = 24 * 60 * 60 * 1000;

export interface WeixinTypingBinding extends WeixinBinding {
  readonly assistant_id: string;
  readonly epoch: string;
  readonly status: string;
}

interface TypingEntry<T extends WeixinTypingBinding> {
  binding: T;
  turns: Set<string>;
  ticket: string;
  ticketExpiresAt: number;
  running: Promise<void> | null;
  controller?: AbortController;
  disposed: boolean;
}

/** Optional, live-only presence. Never gate contact admission or message delivery. */
export function createWeixinTyping<T extends WeixinTypingBinding = WeixinTypingBinding>(options: {
  api: WeixinApi;
  getBinding: (assistantID: string) => T | undefined;
  isCurrent: (binding: T) => boolean;
  canCancel: (binding: T) => boolean;
  clock?: () => number;
  refreshMs?: number;
}) {
  const { api, getBinding, isCurrent, canCancel, clock = Date.now, refreshMs = DEFAULT_REFRESH_MS } = options;
  const entries = new Map<string, TypingEntry<T>>();
  let closed = false;
  const pause = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }).catch(() => {});

  const launch = (entry: TypingEntry<T>) => {
    if (entry.running || entry.disposed || closed || !api.getConfig || !api.sendTyping) return;
    const controller = new AbortController();
    entry.controller = controller;
    entry.running = (async () => {
      let lastTicket = '';
      let retryMs = 2_000;
      try {
        while (!controller.signal.aborted && entry.turns.size > 0 && isCurrent(entry.binding)) {
          const binding = getBinding(entry.binding.assistant_id);
          if (!binding || binding.epoch !== entry.binding.epoch) break;
          entry.binding = binding;
          try {
            if (!entry.ticket || clock() >= entry.ticketExpiresAt) {
              const config = await api.getConfig!(binding, controller.signal);
              if (
                (config.ret !== undefined && config.ret !== 0) ||
                typeof config.typing_ticket !== 'string' ||
                !config.typing_ticket ||
                config.typing_ticket.length > 65_536
              ) {
                throw new Error('typing_unavailable');
              }
              entry.ticket = config.typing_ticket;
              entry.ticketExpiresAt = clock() + TICKET_TTL_MS;
            }
            if (controller.signal.aborted || !entry.turns.size || !isCurrent(entry.binding)) break;
            // Record attempts too: a failed HTTP response may still have set presence.
            lastTicket = entry.ticket;
            await api.sendTyping!(binding, entry.ticket, 1, controller.signal);
            retryMs = 2_000;
            await pause(refreshMs, controller.signal);
          } catch {
            if (controller.signal.aborted) break;
            entry.ticket = '';
            await pause(retryMs, controller.signal);
            retryMs = Math.min(60_000, retryMs * 2);
          }
        }
      } finally {
        if (lastTicket && canCancel(entry.binding)) {
          // Do not reuse the aborted start signal. Serialize cancellation before a
          // newer turn can publish typing, including during disconnect/shutdown.
          try {
            await api.sendTyping!(entry.binding, lastTicket, 2);
          } catch {
            // Presence is best-effort.
          }
        }
      }
    })().finally(() => {
      entry.running = null;
      if (!entry.disposed && !closed && entry.turns.size > 0 && isCurrent(entry.binding)) launch(entry);
    });
  };

  const forget = async (assistantID: string) => {
    const entry = entries.get(assistantID);
    if (!entry) return;
    entry.disposed = true;
    entry.turns.clear();
    entry.controller?.abort();
    await entry.running;
    if (entries.get(assistantID) === entry) entries.delete(assistantID);
  };

  const clear = async () => {
    await Promise.allSettled([...entries.keys()].map(forget));
  };

  return {
    onTurn: ({ assistantID, turnID, phase }: { assistantID: string; turnID: string; phase: 'start' | 'end' }) => {
      if (closed || !assistantID || !turnID || !api.getConfig || !api.sendTyping) return;
      const binding = getBinding(assistantID);
      if (!binding || binding.status === 'expired' || !isCurrent(binding)) return;
      let entry = entries.get(assistantID);
      if (phase === 'start') {
        if (!entry) {
          entry = { binding, turns: new Set(), ticket: '', ticketExpiresAt: 0, running: null, disposed: false };
          entries.set(assistantID, entry);
        }
        if (entry.disposed || entry.binding.epoch !== binding.epoch) return;
        entry.binding = binding;
        entry.turns.add(turnID);
        launch(entry);
      } else if (entry?.binding.epoch === binding.epoch) {
        entry.turns.delete(turnID);
        if (!entry.turns.size) entry.controller?.abort();
      }
    },
    forget,
    clear,
    close: () => {
      closed = true;
      return clear();
    },
  };
}
