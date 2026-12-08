import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Effect, Fiber, Scope, Semaphore, Stream } from 'effect';
import type { GatewayConfigData } from '../../core/config.ts';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import type { SqliteDb } from '../../core/sqlite.ts';
import {
  ASSIGN_CODES,
  AssignError,
  assignSession,
  attachmentScopeKey,
  executionSessionKey,
  executionTargetKey,
  extractAssignSessionModel,
  hasAssignImageParts,
  isManagedAssistantWorkspace,
  mapSessionToWatchStatus,
  parseExecutionTarget,
  resolveAssignWorkerModel,
  sanitizeAssignFileParts,
} from './assign.ts';
import {
  contactCardIdentity,
  createAssistantCardPart,
  createScheduleCardPart,
  createSessionCardPart,
  parseContactCard,
} from './cards.ts';
import { resolveAssistantCwd } from './coding-tools.ts';
import { materializeContactHistory, materializeContactParts } from './contact-attachments.ts';
import {
  CONTACT_SUMMARY_PREFIX,
  contactLlmWindow,
  deleteContactTurnAssistantOutputs,
  getContactMessage,
  insertContactMessage,
  listWatchesBySession,
  nextContactOrdinal,
  updateSessionCardStatus,
  upsertContactWatch,
  type ContactDb,
} from './contact-store.ts';
import { createContactTools, filterRegisteredProjects, summarizeScheduledTask } from './contact-tools.ts';
import { runContactTurn } from './harness.ts';
import type {
  ContactAssistantSnapshot,
  ContactToolDefinition,
  CreateChatCompletionFn,
} from './harness-types.ts';
import { createContactMemoryReader } from './memory.ts';
import { createOpenCodeContactToolGroups, createOpenCodeContactTools } from './opencode-tools.ts';
import type { AssistantsPortsData } from './ports.ts';
import type { createProjectSessionWatchStore } from './project-session-watch.ts';
import { ensureContactSummary } from './summary.ts';
import { createYuriContactToolGroups, createYuriContactTools } from './yuri-tools.ts';

/** Dynamic payloads (OpenCode SDK rows, tool params, remote leases) are validated at runtime. */
type Loose = any;

export const CONTACT_SUMMARY_DEBOUNCE_MS = 3_000;

export const contactBubbleMessageID = (userMessageID: string, bubbleIndex: number) =>
  `${userMessageID}:bubble:${bubbleIndex + 1}`;
export const contactCardMessageID = (userMessageID: string, index: number) =>
  `${userMessageID}:card:${index + 1}`;
export const contactErrorMessageID = (userMessageID: string) => `${userMessageID}:error`;

export interface ContactRunnerDeps {
  readonly config: GatewayConfigData;
  readonly db: SqliteDb;
  readonly bus: CanonicalEventBusService;
  readonly ports: AssistantsPortsData;
  readonly scope: Scope.Scope;
  readonly clock: () => number;
  readonly bump: () => number;
  readonly publishChanged: (rev: number) => void;
  readonly getAssistantSnapshot: (assistantID: string) => ContactAssistantSnapshot | null;
  readonly listAssistants: () => Array<Record<string, unknown>>;
  readonly createAssistant: (input: Record<string, unknown>) => Record<string, unknown>;
  readonly updateAssistant: (assistantID: string, input: Record<string, unknown>) => Record<string, unknown>;
  readonly removeAssistant: (assistantID: string, expectedRevision?: number) => Record<string, unknown>;
  readonly clearContactMemory: (assistantID: string, options?: { upToOrdinal?: number | null }) => Record<string, unknown>;
  readonly resetContact: (assistantID: string, options?: { upToOrdinal?: number | null }) => Record<string, unknown>;
  readonly deliverPeerMessage: (fromAssistantID: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly linkScheduledTask: (assistantID: string, projectID: string, taskID: string) => void;
  readonly listScheduledTaskLinks: (assistantID: string) => Array<Record<string, unknown>>;
  readonly projectWatches: ReturnType<typeof createProjectSessionWatchStore>;
  readonly isClosed: () => boolean;
}

export interface ContactTurnExecutionRequest {
  readonly assistantID: string;
  readonly turnID: string;
  readonly messageID: string;
  readonly userText: string;
  readonly userParts: ReadonlyArray<Record<string, unknown>>;
  readonly language?: string;
  readonly signal: AbortSignal;
  readonly readOnly?: boolean;
  readonly allowSilent?: boolean;
  readonly allowWatchSession?: boolean;
  readonly peer?: boolean;
  readonly excludeMessageIDs?: ReadonlyArray<string>;
  readonly beforeOrdinal?: number | null;
  readonly watchSessionID?: string;
  readonly watchTarget?: unknown;
  readonly watchStatus?: string;
  readonly onSettledActivity?: (bumpRevision: boolean) => void;
}

export interface ContactTurnExecutionOutcome {
  readonly status: 'complete' | 'error' | 'cancelled';
  readonly bubbles: ReadonlyArray<string>;
  readonly cards: ReadonlyArray<Record<string, unknown>>;
  readonly silent?: boolean;
  readonly error?: string;
  readonly errorCode?: string;
}

const textFromParts = (parts: ReadonlyArray<Record<string, unknown>>): string =>
  parts
    .map((p) => (p.type === 'text' && typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();

const extractWorkerLastText = (messages: unknown): string => {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const entry = list[i] as Record<string, unknown> | null | undefined;
    const info = (entry?.info as Record<string, unknown> | undefined) ?? entry;
    if (info?.role !== 'assistant') continue;
    const parts = Array.isArray(entry?.parts) ? (entry.parts as Array<Record<string, unknown>>) : [];
    const text = parts
      .filter((p) => p?.type === 'text' && typeof p.text === 'string' && !p.synthetic)
      .map((p) => String(p.text).trim())
      .filter(Boolean)
      .join('\n\n')
      .trim();
    if (text) return text.slice(0, 6_000);
  }
  return '';
};

const toV2PromptInput = (
  sessionID: string,
  parts: ReadonlyArray<Record<string, unknown>>,
  messageID?: string,
  extra?: { delivery?: 'steer' },
) => {
  const text = parts
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => String(p.text))
    .join('\n');
  const files = parts
    .filter((p) => p?.type === 'file' && typeof p.url === 'string' && p.url)
    .map((p) => ({
      uri: String(p.url),
      ...(typeof p.filename === 'string' && p.filename ? { name: p.filename } : {}),
    }));
  return {
    sessionID,
    ...(messageID ? { id: messageID } : {}),
    text: text || ' ',
    ...(files.length > 0 ? { files } : {}),
    ...(extra?.delivery ? { delivery: extra.delivery } : {}),
  };
};

const isMissingResult = (res: Loose): boolean => {
  const status = res?.response?.status ?? res?.status ?? res?.error?.status;
  return status === 404 || res?.error?.name === 'NotFoundError';
};

const isAbortedError = (error: Loose): boolean => {
  if (typeof error === 'object' && error !== null) {
    const name = typeof error.name === 'string' ? error.name : '';
    const code = typeof error.code === 'string' ? error.code : '';
    return name === 'MessageAbortedError' || name === 'AbortError' || code === 'ABORT_ERR';
  }
  return false;
};

const forkInScope = <A, E>(scope: Scope.Scope, effect: Effect.Effect<A, E>): Fiber.Fiber<A, E> =>
  Effect.runSync(Effect.forkIn(effect, scope));

/**
 * Scope-managed per-assistant serial execution lane using Effect v4 `Semaphore(1)`.
 * Guarantees strictly ordered turns per assistant while allowing different assistants to run concurrently.
 */
export function createAssistantLaneRegistry(scope: Scope.Scope) {
  const semaphores = new Map<string, Semaphore.Semaphore>();
  const activeFibers = new Map<string, Set<Fiber.Fiber<unknown, unknown>>>();

  const laneFor = (assistantID: string): Semaphore.Semaphore => {
    let sem = semaphores.get(assistantID);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      semaphores.set(assistantID, sem);
    }
    return sem;
  };

  const trackFiber = (assistantID: string, fiber: Fiber.Fiber<unknown, unknown>) => {
    let set = activeFibers.get(assistantID);
    if (!set) {
      set = new Set();
      activeFibers.set(assistantID, set);
    }
    set.add(fiber);
  };

  const untrackFiber = (assistantID: string, fiber: Fiber.Fiber<unknown, unknown>) => {
    const set = activeFibers.get(assistantID);
    if (!set) return;
    set.delete(fiber);
    if (set.size === 0) activeFibers.delete(assistantID);
  };

  const enqueue = <A, E>(assistantID: string, effect: Effect.Effect<A, E>): Fiber.Fiber<A, E> => {
    const sem = laneFor(assistantID);
    let handle!: Fiber.Fiber<A, E>;
    const guarded = sem.withPermits(1)(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (handle) untrackFiber(assistantID, handle as Fiber.Fiber<unknown, unknown>);
        }),
      ),
    );
    handle = forkInScope(scope, guarded);
    trackFiber(assistantID, handle as Fiber.Fiber<unknown, unknown>);
    return handle;
  };

  const awaitAssistant = (assistantID?: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fibers = assistantID
        ? [...(activeFibers.get(assistantID) ?? [])]
        : [...activeFibers.values()].flatMap((set) => [...set]);
      if (fibers.length === 0) return;
      yield* Effect.forEach(fibers, (fiber) => Fiber.await(fiber).pipe(Effect.asVoid), { concurrency: 'unbounded' });
    });

  const interruptAll = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fibers = [...activeFibers.values()].flatMap((set) => [...set]);
      if (fibers.length === 0) return;
      yield* Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.asVoid), { concurrency: 'unbounded' });
      activeFibers.clear();
    });

  return { enqueue, awaitAssistant, interruptAll };
}

/**
 * Effect v4 debounced rolling summary scheduler (3s debounce, at most one active job per assistant).
 * Scope-owned and cancelled cleanly via `Fiber.interrupt` on reschedule or gateway shutdown.
 */
export function createEffectSummaryScheduler(deps: {
  readonly db: SqliteDb;
  readonly scope: Scope.Scope;
  readonly getAssistantSnapshot: (assistantID: string) => ContactAssistantSnapshot | null;
  readonly getCreateChatCompletion: () => CreateChatCompletionFn | undefined;
  readonly clock: () => number;
  readonly isClosed: () => boolean;
  readonly debounceMs?: number;
}) {
  const debounceMs = deps.debounceMs ?? CONTACT_SUMMARY_DEBOUNCE_MS;
  const scheduled = new Map<string, Fiber.Fiber<void, never>>();

  const schedule = (assistantID: string) => {
    const createChatCompletion = deps.getCreateChatCompletion();
    if (deps.isClosed() || !createChatCompletion) return;

    const prior = scheduled.get(assistantID);
    if (prior) {
      forkInScope(deps.scope, Fiber.interrupt(prior).pipe(Effect.asVoid));
      scheduled.delete(assistantID);
    }

    let fiber!: Fiber.Fiber<void, never>;
    const jobEffect = Effect.gen(function* () {
      yield* Effect.sleep(`${debounceMs} millis`);
      if (deps.isClosed()) return;
      const snapshot = deps.getAssistantSnapshot(assistantID);
      if (!snapshot || !snapshot.providerID || !snapshot.modelID) return;

      yield* Effect.tryPromise((signal) =>
        ensureContactSummary(deps.db as unknown as ContactDb, assistantID, {
          signal,
          now: deps.clock,
          complete: async ({
            system,
            user,
            signal: callSignal,
          }: {
            system: string;
            user: string;
            signal?: AbortSignal;
          }) => {
            const completion = await createChatCompletion({
              providerID: snapshot.providerID,
              modelID: snapshot.modelID,
              variant: snapshot.variant ?? undefined,
              cacheKey: `yuri-contact-summary-${assistantID}`,
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
              ],
              signal: callSignal,
            });
            return String(completion.choices?.[0]?.message?.content ?? '').trim();
          },
        }),
      ).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            const msg = error instanceof Error ? error.message : String(error);
            if (!msg.toLowerCase().includes('abort')) {
              console.warn('[assistants] memory summary skipped:', msg);
            }
          }),
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (scheduled.get(assistantID) === fiber) {
            scheduled.delete(assistantID);
          }
        }),
      ),
    );

    fiber = forkInScope(deps.scope, jobEffect);
    scheduled.set(assistantID, fiber);
  };

  const cancel = (assistantID?: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (assistantID) {
        const fiber = scheduled.get(assistantID);
        scheduled.delete(assistantID);
        if (fiber) yield* Fiber.interrupt(fiber).pipe(Effect.asVoid);
        return;
      }
      const fibers = [...scheduled.values()];
      scheduled.clear();
      if (fibers.length > 0) {
        yield* Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.asVoid), {
          concurrency: 'unbounded',
        });
      }
    });

  return { schedule, cancel };
}

export function buildAssignedSessionResumeUserText(input: {
  readonly sessionID: string;
  readonly status: string;
  readonly title?: string;
  readonly workerText?: string;
  readonly target?: unknown;
}): string {
  const lines = [
    '[Internal assigned-session result notification — not a user message.]',
    `sessionID: ${input.sessionID}`,
    ...(input.target ? [`target: ${JSON.stringify(input.target)}`] : []),
    `status: ${input.status}`,
    'watchState: released',
    'watchMode: one_shot',
    `rewatchAllowed: ${input.status !== 'cancelled'}`,
  ];
  if (input.status === 'cancelled') {
    lines.push(
      'reason: user_interrupted',
      'The user manually interrupted this assigned worker session (OpenCode session.abort / MessageAbortedError). This is not a model failure and not an assistant-initiated stop_session.',
    );
  }
  if (input.title) lines.push(`cardTitle: ${input.title}`);
  if (input.workerText) {
    lines.push('lastWorkerAssistantText (bounded):', input.workerText);
  } else {
    lines.push('lastWorkerAssistantText: (unavailable)');
  }
  lines.push(
    'Instructions:',
    '- Never tell the user canned phrases like "会话已完成" / "Session finished" / "会话失败" / "Session failed" / "会话已取消" / "Session cancelled".',
    '- This is a read-only result notification, never authorization to create, restart, continue, steer, or otherwise mutate any session or file.',
    '- The server already released this one-shot watch before invoking you. No unwatch/cleanup call is needed. Later messages or execution rounds in this session will NOT automatically notify you.',
    '- Do not claim you are still watching or will automatically report future changes. Only a successful new watch_session call rearms monitoring; a spoken promise does not.',
    '- Respect the latest user instructions in history, including stop/cancel. If work remains, report it and wait for an explicit user request.',
  );
  if (input.status === 'cancelled') {
    lines.push(
      "- The user interrupted this worker themselves. In the user's language, acknowledge that interruption and decide the next spoken step (usually stop here and wait). Do not restart the worker unless history already asked you to.",
    );
  } else {
    lines.push(
      "- If no further work is needed, reply once in one or two short sentences in the user's language summarizing the result or failure reason. Use the worker output as the result; when it is unavailable, use read_session before replying.",
      '- The user is waiting for this assigned result: report it unless history already reports this same result, in which case stay silent instead of repeating it.',
    );
  }
  return lines.join('\n');
}

export function buildScheduledTaskReviewUserText(run: {
  readonly id: string;
  readonly taskName: string;
  readonly status: string;
  readonly sessionID?: string | null;
  readonly prompt?: string | null;
  readonly error?: string | null;
  readonly workerText?: string;
}): string {
  return [
    '[Internal scheduled-task result review — not a user message.]',
    `runID: ${run.id}`,
    `taskName: ${run.taskName}`,
    `status: ${run.status}`,
    ...(run.sessionID ? [`sessionID: ${run.sessionID}`] : []),
    ...(run.prompt ? [`scheduledPrompt: ${run.prompt.slice(0, 1_500)}`] : []),
    ...(run.error ? [`error: ${run.error}`] : []),
    ...(run.workerText ? ['lastWorkerAssistantText (bounded):', run.workerText] : []),
    'Instructions:',
    '- Decide whether this scheduled run needs to be reported to the user in their language.',
    '- If the scheduled task was quiet background work with nothing to report, stay silent.',
    '- This is a read-only review; do not mutate sessions or files.',
  ].join('\n');
}

/**
 * Executes one full Contact Harness turn as an Effect v4 program.
 * Handles attachment materialization, three-tier memory, progressive tools, remote target leases,
 * ordered SSE streaming, durable bubble/card persistence, and desktop notification fanout.
 */
export function executeHarnessContactTurn(
  deps: ContactRunnerDeps,
  req: ContactTurnExecutionRequest,
): Effect.Effect<ContactTurnExecutionOutcome, never> {
  return Effect.gen(function* () {
    const db = deps.db as unknown as ContactDb;
    const peerMissing = () => Boolean(req.peer && !getContactMessage(db, req.messageID));

    const publishBus = (type: string, properties: Record<string, unknown>) =>
      deps.bus
        .publish({
          type,
          properties: { ...properties, occurredAt: deps.clock() },
          persist: false,
        })
        .pipe(Effect.asVoid, Effect.catch(() => Effect.void));

    // Strictly ordered SSE delta emission chain — awaited before yuri:contact-turn-end.
    let bubbleEmitChain: Promise<void> = Promise.resolve();

    const emitBubbleDelta = (
      bubbleIndex: number,
      delta: string,
      done: boolean,
      spokenByIndex: Map<number, string>,
    ) => {
      if (req.signal.aborted || deps.isClosed() || peerMissing()) return;
      const chunk = typeof delta === 'string' ? delta : '';
      if (chunk) spokenByIndex.set(bubbleIndex, `${spokenByIndex.get(bubbleIndex) ?? ''}${chunk}`);
      bubbleEmitChain = bubbleEmitChain
        .then(() =>
          Effect.runPromise(
            publishBus('yuri:contact-bubble-delta', {
              assistantID: req.assistantID,
              turnID: req.turnID,
              bubbleIndex,
              delta: chunk,
              done: Boolean(done),
            }),
          ),
        )
        .catch(() => {});
      if (!done) return;
      const trimmed = (spokenByIndex.get(bubbleIndex) ?? '').trim();
      if (!trimmed || trimmed.startsWith('oc.settle.')) return;
      const bubbleID = contactBubbleMessageID(req.messageID, bubbleIndex);
      if (getContactMessage(db, bubbleID)) return;
      try {
        let rev: number | null = null;
        deps.db.transaction(() => {
          if (getContactMessage(db, bubbleID) || peerMissing()) return;
          insertContactMessage(db, {
            messageID: bubbleID,
            assistantID: req.assistantID,
            role: 'assistant',
            turnID: req.turnID,
            bubbleIndex,
            createdAt: deps.clock(),
            ordinal: nextContactOrdinal(db, req.assistantID),
            status: 'complete',
            parts: [{ type: 'text', text: trimmed }],
          });
          rev = deps.bump();
        });
        if (rev !== null) deps.publishChanged(rev);
      } catch {
        // Live bubble persistence must not abort an active turn.
      }
    };

    const persistError = (detail: string): number | null => {
      if (peerMissing()) return null;
      try {
        let rev: number | null = null;
        deps.db.transaction(() => {
          const errID = contactErrorMessageID(req.messageID);
          if (getContactMessage(db, errID)) return;
          insertContactMessage(db, {
            messageID: errID,
            assistantID: req.assistantID,
            role: 'assistant',
            turnID: req.turnID,
            createdAt: deps.clock(),
            ordinal: nextContactOrdinal(db, req.assistantID),
            status: 'error',
            parts: [{ type: 'text', text: detail }],
          });
          rev = deps.bump();
        });
        if (rev !== null) deps.publishChanged(rev);
        return rev;
      } catch {
        console.warn('[assistants] contact error could not be persisted');
        return null;
      }
    };

    const notifyComplete = (name: string, status: 'complete' | 'error', body: string) => {
      if (!deps.ports.onContactTurnComplete || deps.isClosed()) return;
      try {
        const res = deps.ports.onContactTurnComplete({
          assistantID: req.assistantID,
          name,
          turnID: req.turnID,
          status,
          body,
        });
        if (res && typeof (res as Promise<void>).catch === 'function') {
          (res as Promise<void>).catch(() => {});
        }
      } catch {
        // Notification fanout must not fail the turn.
      }
    };

    const flushBubbles = () => Effect.promise(() => bubbleEmitChain);

    if (req.signal.aborted || deps.isClosed() || peerMissing()) {
      req.onSettledActivity?.(true);
      yield* publishBus('yuri:contact-turn-end', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        status: 'cancelled',
      });
      return { status: 'cancelled', bubbles: [], cards: [] } satisfies ContactTurnExecutionOutcome;
    }

    const snapshot = deps.getAssistantSnapshot(req.assistantID);
    if (!snapshot) {
      req.onSettledActivity?.(true);
      yield* publishBus('yuri:contact-turn-end', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        status: 'error',
        error: 'not_found',
      });
      return { status: 'error', bubbles: [], cards: [], error: 'not_found', errorCode: 'not_found' };
    }

    const createChatCompletion = deps.ports.createChatCompletion;
    if (!createChatCompletion) {
      const detail = 'Clean LLM inference gateway is unavailable';
      persistError(detail);
      req.onSettledActivity?.(true);
      yield* publishBus('yuri:contact-turn-end', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        status: 'error',
        error: detail,
        code: 'executor_unavailable',
      });
      yield* publishBus('yuri:assistant-message', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        messageID: contactErrorMessageID(req.messageID),
        role: 'assistant',
        phase: 'error',
        errorCode: 'executor_unavailable',
      });
      return { status: 'error', bubbles: [], cards: [], error: detail, errorCode: 'executor_unavailable' };
    }

    // Build bounded three-tier history window (rolling summary prefix + aligned recent turns) for all turns including readOnly.
    const llmWindow = contactLlmWindow(db, req.assistantID, {
      excludeMessageIDs: req.readOnly ? [] : (req.excludeMessageIDs ?? [req.messageID]),
      beforeOrdinal: req.readOnly ? null : (req.beforeOrdinal ?? null),
    });

    // Materialize current-turn and historical attachments (<=20MiB inline data: URL; >20MiB disk path reference).
    const materializedHistoryResult = yield* Effect.tryPromise((fiberSignal) =>
      materializeContactHistory(db, deps.config.dataDir, req.assistantID, llmWindow.items, {
        signal: AbortSignal.any([req.signal, fiberSignal]),
      }),
    ).pipe(
      Effect.map((items) => ({ ok: true as const, items })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );

    const materializedUserPartsResult = yield* Effect.tryPromise((fiberSignal) =>
      materializeContactParts(db, deps.config.dataDir, req.assistantID, req.userParts, {
        tolerateMissing: Boolean(req.readOnly),
        signal: AbortSignal.any([req.signal, fiberSignal]),
      }),
    ).pipe(
      Effect.map((parts) => ({ ok: true as const, parts })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );

    if (!materializedUserPartsResult.ok) {
      const err = materializedUserPartsResult.error as { message?: string; code?: string } | undefined;
      const detail = err?.message?.trim() || err?.code || 'attachment_materialize_failed';
      const code = err?.code || 'attachment_materialize_failed';
      persistError(detail);
      req.onSettledActivity?.(true);
      yield* publishBus('yuri:contact-turn-end', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        status: 'error',
        error: detail,
        code,
      });
      yield* publishBus('yuri:assistant-message', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        messageID: contactErrorMessageID(req.messageID),
        role: 'assistant',
        phase: 'error',
        errorCode: code,
      });
      return { status: 'error', bubbles: [], cards: [], error: detail, errorCode: code };
    }

    const materializedUserParts = materializedUserPartsResult.parts;
    const materializedHistoryItems = materializedHistoryResult.ok ? materializedHistoryResult.items : llmWindow.items;
    const history = (llmWindow.summary
      ? [{ role: 'user' as const, content: `${CONTACT_SUMMARY_PREFIX}${llmWindow.summary.text}` }, ...materializedHistoryItems]
      : materializedHistoryItems) as Array<{ role: 'user' | 'assistant'; content: string; parts?: Array<Record<string, unknown>> }>;

    const registeredProjects = yield* Effect.tryPromise(async () => {
      if (!deps.ports.listProjects) return [] as Array<Record<string, unknown>>;
      const raw = filterRegisteredProjects(await deps.ports.listProjects(), '') as Array<Record<string, unknown> | null>;
      return raw.filter((item): item is Record<string, unknown> => item !== null);
    }).pipe(Effect.catch(() => Effect.succeed([] as Array<Record<string, unknown>>)));

    const assignedCards: Array<Record<string, unknown>> = [];
    const spokenByIndex = new Map<number, string>();
    let contactResetThisTurn = false;

    const persistCard = (cardInput: Record<string, unknown>) => {
      if (peerMissing()) throw new AssignError(ASSIGN_CODES.VALIDATION, 'Peer message was deleted.');
      const card = parseContactCard({ type: 'card', cardType: cardInput?.cardType || 'session', ...cardInput });
      if (!card) throw new AssignError(ASSIGN_CODES.VALIDATION, 'Invalid resource reference.');
      const existingIdx = assignedCards.findIndex((item) => contactCardIdentity(item) === contactCardIdentity(card));
      const slot = existingIdx < 0 ? assignedCards.length : existingIdx;
      const cardID = contactCardMessageID(req.messageID, slot);
      let rev: number | null = null;
      deps.db.transaction(() => {
        if (getContactMessage(db, cardID)) return;
        insertContactMessage(db, {
          messageID: cardID,
          assistantID: req.assistantID,
          role: 'assistant',
          turnID: req.turnID,
          bubbleIndex: 0,
          createdAt: deps.clock(),
          ordinal: nextContactOrdinal(db, req.assistantID),
          status: 'complete',
          parts: [card],
        });
        rev = deps.bump();
      });
      if (rev !== null) deps.publishChanged(rev);
      if (existingIdx < 0) assignedCards.push(card);
      return card;
    };

    const memory = createContactMemoryReader(db, req.assistantID, {
      beforeOrdinal: req.beforeOrdinal ?? null,
      assertAvailable: () => {
        if (!deps.getAssistantSnapshot(req.assistantID)) {
          throw Object.assign(new Error('Assistant not found'), { code: 'not_found' });
        }
      },
    });

    const openCodeClient = () => {
      const client = deps.ports.openCodeClient?.();
      if (!client) throw new AssignError(ASSIGN_CODES.UPSTREAM, 'OpenCode client is unavailable.');
      return client as Loose;
    };

    const withTargetScope = async <T>(
      rawTarget: unknown,
      signal: AbortSignal | undefined,
      work: (scope: { api: Loose; remote: Loose | null; target: Loose | undefined }) => Promise<T>,
    ): Promise<T> => {
      const target = parseExecutionTarget(rawTarget);
      if (!target) {
        return work({ api: openCodeClient(), remote: null, target: undefined });
      }
      if (!deps.ports.acquireExecution) {
        throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Remote execution is unavailable.');
      }
      const remote = (await deps.ports.acquireExecution(target, { signal: signal ?? req.signal })) as Loose;
      try {
        return await work({ api: remote.api, remote, target });
      } finally {
        try {
          remote?.release?.();
        } catch {
          // ignore release errors
        }
      }
    };

    const resolveReferencedSession = async ({
      sessionID,
      directoryHint,
      titleHint,
      signal,
      includeMessages = false,
      api,
      target,
    }: {
      sessionID: string;
      directoryHint?: string | null;
      titleHint?: string | null;
      signal?: AbortSignal;
      includeMessages?: boolean;
      api: Loose;
      target?: Loose;
    }) => {
      const sdkOpts = signal ? { signal } : undefined;
      const got = await api.session.get({ sessionID }, sdkOpts);
      if (isMissingResult(got)) {
        throw new AssignError(ASSIGN_CODES.NOT_FOUND, `No coding session ${sessionID} was found.`);
      }
      const session = got?.data ?? got;
      if (got?.error || !session || typeof session !== 'object' || !session.id) {
        throw new AssignError(ASSIGN_CODES.NOT_FOUND, `No coding session ${sessionID} was found.`);
      }
      const directory =
        (typeof session.location?.directory === 'string' && session.location.directory.trim()) ||
        (typeof session.directory === 'string' && session.directory.trim()) ||
        (typeof directoryHint === 'string' && directoryHint.trim()) ||
        '';
      if (!directory) {
        throw new AssignError(ASSIGN_CODES.VALIDATION, `Session ${sessionID} has no authoritative directory.`);
      }
      const title =
        (typeof session.title === 'string' && session.title.trim()) ||
        (typeof titleHint === 'string' && titleHint.trim()) ||
        sessionID;
      let messages: Loose[] = [];
      let status: 'busy' | 'question' | 'complete' | 'error' = 'complete';
      if (includeMessages && typeof api.session.messages === 'function') {
        try {
          const listed = await api.session.messages({ sessionID, limit: 20 }, sdkOpts);
          messages = Array.isArray(listed?.data) ? listed.data : Array.isArray(listed) ? listed : [];
          status = mapSessionToWatchStatus({ session, messages }) as 'busy' | 'question' | 'complete' | 'error';
          if (status === 'complete' && typeof api.session.active === 'function') {
            try {
              const activeRes = await api.session.active(undefined, sdkOpts);
              const activeList = Array.isArray(activeRes?.data) ? activeRes.data : Array.isArray(activeRes) ? activeRes : [];
              if (activeList.some((entry: Loose) => (entry?.id ?? entry?.sessionID) === sessionID)) {
                status = 'busy';
              }
            } catch {
              // Keep baseline status when active probe is unavailable.
            }
          }
        } catch {
          status = 'busy';
        }
      } else {
        status = mapSessionToWatchStatus({ session }) as 'busy' | 'question' | 'complete' | 'error';
      }
      return {
        sessionID: String(session.id),
        directory,
        title,
        status,
        session,
        messages,
        ...(target ? { target } : {}),
      };
    };

    const managedWorkspaceRoot = path.resolve(deps.config.dataDir, 'assistant-workspaces');
    const allowedRoots = () => {
      const roots = new Set<string>(deps.ports.allowedRoots?.() ?? [deps.config.opencodeWorkspaceDir]);
      for (const project of registeredProjects) {
        if (project.target) continue;
        if (typeof project.path === 'string' && project.path.trim()) roots.add(project.path.trim());
        if (Array.isArray(project.paths)) {
          for (const entry of project.paths) {
            if (typeof entry === 'string' && entry.trim()) roots.add(entry.trim());
          }
        }
      }
      return [...roots];
    };
    const turnFileParts = sanitizeAssignFileParts(
      materializedUserParts.filter((part) => part && typeof part === 'object' && part.type === 'file'),
    );
    const turnAttachmentScope = attachmentScopeKey(turnFileParts);

    const loadCatalogForTarget = async (target: Loose, directory?: string, signal?: AbortSignal) => {
      if (!deps.ports.loadModels) {
        throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Model catalog is unavailable.');
      }
      const loaded = await deps.ports.loadModels({ target, directory, signal: signal ?? req.signal });
      return loaded;
    };

    const assignWork = async (params: Record<string, unknown>, callSignal?: AbortSignal) => {
      const signal = callSignal ?? req.signal;
      return withTargetScope(params.target, signal, async ({ api, remote, target }) => {
        const targetFields = () => (target ? { target } : {});
        const sdkOptions = signal ? { signal } : undefined;
        const reuseSessionID = typeof params.sessionID === 'string' ? params.sessionID.trim() : '';
        const explicitModel = Boolean(params.providerID || params.modelID || params.model);
        const useTargetDefaults = Boolean(remote && !explicitModel);
        const fileParts = sanitizeAssignFileParts(
          Array.isArray(params.fileParts) ? params.fileParts : turnFileParts,
        );

        let reuseScope: Loose = null;
        if (reuseSessionID) {
          reuseScope = await resolveReferencedSession({
            sessionID: reuseSessionID,
            directoryHint: typeof params.directory === 'string' ? params.directory : typeof params.projectPath === 'string' ? params.projectPath : null,
            titleHint: typeof params.title === 'string' ? params.title : null,
            signal,
            includeMessages: !explicitModel && !useTargetDefaults,
            api,
            target,
          });
        }

        const followSessionModel = Boolean(reuseSessionID && !explicitModel && !useTargetDefaults);
        const resolveWorkerModel = async (directory: string) => {
          if (useTargetDefaults) return { source: 'target-default', acceptsImages: null };
          const needsCatalog = explicitModel || hasAssignImageParts(fileParts) || followSessionModel;
          let catalog: Loose = null;
          let sessionModel: Loose = null;
          if (needsCatalog) {
            if (followSessionModel && !explicitModel && !hasAssignImageParts(fileParts)) {
              try {
                catalog = await loadCatalogForTarget(target, directory, signal);
              } catch {
                catalog = null;
              }
            } else {
              catalog = await loadCatalogForTarget(target, directory, signal);
            }
          }
          if (followSessionModel && catalog && reuseScope) {
            sessionModel = extractAssignSessionModel({
              session: reuseScope.session,
              messages: reuseScope.messages,
            });
          }
          const workerModel = resolveAssignWorkerModel({
            providerID: params.providerID,
            modelID: params.modelID,
            model: params.model,
            fallback: { providerID: snapshot.providerID, modelID: snapshot.modelID },
            sessionModel,
            catalog,
          });
          let acceptsImages = workerModel.acceptsImages;
          if (hasAssignImageParts(fileParts) && acceptsImages == null && catalog?.models) {
            const entry = (catalog.models as Loose[]).find(
              (item) => item?.providerID === workerModel.providerID && item?.modelID === workerModel.modelID,
            );
            acceptsImages = entry?.acceptsImages === true;
          }
          return { ...workerModel, acceptsImages };
        };

        const assigned = await assignSession({
          ...params,
          useTargetDefaults,
          ...(reuseScope
            ? {
                sessionID: reuseScope.sessionID,
                directory: reuseScope.directory,
                projectPath: reuseScope.directory,
                branch: undefined,
                title:
                  typeof params.title === 'string' && params.title.trim()
                    ? params.title.trim()
                    : reuseScope.title,
              }
            : {}),
          fileParts,
          ...(params.variant !== undefined ? { variant: params.variant } : {}),
          signal,
          resolveModel: resolveWorkerModel,
          assistant: remote ? { id: snapshot.id, name: snapshot.name } : snapshot,
          defaultProjectPath: remote ? null : snapshot.workspacePath,
          ...(remote?.resolveDirectory ? { resolveDirectory: remote.resolveDirectory } : {}),
          allowedRoots: allowedRoots(),
          managedWorkspaceRoot,
          ...(remote?.worktrees ? { listWorktrees: remote.worktrees } : {}),
          createSession: (created: Loose) =>
            api.session.create(
              {
                title: created?.title,
                ...(created?.directory ? { location: { directory: created.directory } } : {}),
                ...(created?.agent ? { agent: created.agent } : {}),
                ...(created?.model
                  ? {
                      model: {
                        id: created.model.modelID ?? created.model.id,
                        providerID: created.model.providerID,
                        ...(created.variant ? { variant: created.variant } : {}),
                      },
                    }
                  : {}),
                ...(created?.metadata ? { metadata: created.metadata } : {}),
              },
              sdkOptions,
            ),
          promptExisting: async (prompted: Loose) => {
            if (typeof api.session.switchAgent === 'function' && prompted.agent) {
              await api.session.switchAgent({ sessionID: prompted.sessionID, agent: prompted.agent }, sdkOptions);
            }
            if (typeof api.session.switchModel === 'function' && prompted.model) {
              await api.session.switchModel(
                {
                  sessionID: prompted.sessionID,
                  model: {
                    id: prompted.model.modelID,
                    providerID: prompted.model.providerID,
                    ...(prompted.variant ? { variant: prompted.variant } : {}),
                  },
                },
                sdkOptions,
              );
            }
            const res = await api.session.prompt(
              toV2PromptInput(prompted.sessionID, prompted.parts, prompted.messageID),
              sdkOptions,
            );
            // @opencode/client unwraps JSON directly (and throws on non-2xx). Normalize to promptAdmitted shape.
            if (res && typeof res === 'object' && ('error' in res || 'response' in res || 'data' in res)) {
              return res;
            }
            return { data: res ?? true, response: { ok: true, status: 204 } };
          },
          deleteSession: (deleted: Loose) =>
            typeof api.session.remove === 'function'
              ? api.session.remove({ sessionID: deleted?.sessionID })
              : typeof api.session.delete === 'function'
                ? api.session.delete({ sessionID: deleted?.sessionID })
                : undefined,
          lookupMessage: async (lookup: Loose) => {
            if (typeof api.session.messages !== 'function') return null;
            const res = await api.session.messages({ sessionID: lookup.sessionID, limit: 20 }, sdkOptions);
            const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
            return list.some((m: Loose) => (m?.info?.id ?? m?.id) === lookup.messageID);
          },
          messageID: typeof params.messageID === 'string' && params.messageID ? params.messageID : `msg_assign_${crypto.randomUUID()}`,
        });

        // Watch registration belongs to assignment, independently of whether a card is explicitly published via reference_resource.
        if (typeof assigned?.sessionID === 'string' && assigned.sessionID) {
          let rev: number | null = null;
          deps.db.transaction(() => {
            upsertContactWatch(db, {
              assistantID: req.assistantID,
              sessionID: assigned.sessionID,
              directory: typeof assigned.directory === 'string' ? assigned.directory : undefined,
              status: assigned.status || 'busy',
              updatedAt: deps.clock(),
              messageID: typeof assigned.messageID === 'string' ? assigned.messageID : null,
              resumeAllowed: true,
              active: true,
              ...targetFields(),
            });
            rev = deps.bump();
          });
          if (rev !== null) deps.publishChanged(rev);
        }

        return { ...assigned, ...targetFields() };
      });
    };

    const watchSessionWork = async (params: Record<string, unknown>, callSignal?: AbortSignal) => {
      const sessionID = typeof params.sessionID === 'string' ? params.sessionID.trim() : '';
      if (!sessionID) throw new AssignError(ASSIGN_CODES.VALIDATION, 'watch_session requires sessionID.');
      const signal = (params.signal as AbortSignal | undefined) ?? callSignal ?? req.signal;
      return withTargetScope(params.target, signal, async ({ api, remote, target }) => {
        if (!remote && deps.projectWatches.hasWorker(req.assistantID, sessionID)) {
          throw new AssignError(ASSIGN_CODES.VALIDATION, 'This contact already watches that project workflow session.');
        }
        const resolved = await resolveReferencedSession({
          sessionID,
          directoryHint: null,
          titleHint: typeof params.title === 'string' ? params.title : null,
          signal,
          includeMessages: true,
          api,
          target,
        });
        signal?.throwIfAborted();
        let rev: number | null = null;
        deps.db.transaction(() => {
          upsertContactWatch(db, {
            assistantID: req.assistantID,
            sessionID: resolved.sessionID,
            directory: resolved.directory,
            status: resolved.status,
            updatedAt: deps.clock(),
            messageID: null,
            resumeAllowed: true,
            active: resolved.status === 'busy' || resolved.status === 'question',
            ...(target ? { target } : {}),
          });
          rev = deps.bump();
        });
        if (rev !== null) deps.publishChanged(rev);
        return {
          ...(target ? { target } : {}),
          sessionID: resolved.sessionID,
          directory: resolved.directory,
          title: resolved.title,
          status: resolved.status,
          watched: true,
          reused: true,
        };
      });
    };

    const stopSessionWork = async (params: Record<string, unknown>, callSignal?: AbortSignal) => {
      const sessionID = typeof params.sessionID === 'string' ? params.sessionID.trim() : '';
      if (!sessionID) throw new AssignError(ASSIGN_CODES.VALIDATION, 'stop_session requires sessionID.');
      const signal = (params.signal as AbortSignal | undefined) ?? callSignal ?? req.signal;
      return withTargetScope(params.target, signal, async ({ api, target }) => {
        const resolved = await resolveReferencedSession({
          sessionID,
          directoryHint: null,
          signal,
          includeMessages: false,
          api,
          target,
        });
        const sdkOpts = signal ? { signal } : undefined;
        if (typeof api.session.interrupt === 'function') {
          const res = await api.session.interrupt({ sessionID: resolved.sessionID }, sdkOpts);
          if (isMissingResult(res)) {
            throw new AssignError(ASSIGN_CODES.NOT_FOUND, `No coding session ${sessionID} was found.`);
          }
          if (res?.error || res?.data === false) {
            throw new AssignError(ASSIGN_CODES.UPSTREAM, res?.error?.message || 'Failed to abort that coding session.');
          }
        } else if (typeof api.session.abort === 'function') {
          await api.session.abort({ sessionID: resolved.sessionID }, sdkOpts);
        } else {
          throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Session interrupt is unavailable.');
        }
        let rev: number | null = null;
        deps.db.transaction(() => {
          upsertContactWatch(db, {
            assistantID: req.assistantID,
            sessionID: resolved.sessionID,
            directory: resolved.directory,
            status: 'cancelled',
            updatedAt: deps.clock(),
            resumeAllowed: false,
            active: false,
            ...(target ? { target } : {}),
          });
          updateSessionCardStatus(db, {
            assistantID: req.assistantID,
            sessionID: resolved.sessionID,
            status: 'cancelled',
            ...(target ? { target } : {}),
          });
          rev = deps.bump();
        });
        if (rev !== null) deps.publishChanged(rev);
        return {
          ...(target ? { target } : {}),
          sessionID: resolved.sessionID,
          directory: resolved.directory,
          title: resolved.title,
          aborted: true,
        };
      });
    };

    const mutateSessionWork = async (
      operation: 'steer' | 'archive' | 'delete',
      params: Record<string, unknown>,
      callSignal?: AbortSignal,
    ) => {
      const sessionID = typeof params.sessionID === 'string' ? params.sessionID.trim() : '';
      if (!sessionID) throw new AssignError(ASSIGN_CODES.VALIDATION, `${operation} requires sessionID.`);
      if (operation === 'steer' && (typeof params.text !== 'string' || !params.text.trim())) {
        throw new AssignError(ASSIGN_CODES.VALIDATION, 'steer requires text.');
      }
      const signal = (params.signal as AbortSignal | undefined) ?? callSignal ?? req.signal;
      return withTargetScope(params.target, signal, async ({ api, remote, target }) => {
        const resolved = await resolveReferencedSession({
          sessionID,
          signal,
          includeMessages: false,
          api,
          target,
        });
        signal?.throwIfAborted();
        const sdkOpts = signal ? { signal } : undefined;

        if (operation === 'steer') {
          const messageID = `msg_steer_${crypto.randomUUID()}`;
          const parts = [{ type: 'text', text: String(params.text).trim() }];
          const res = await api.session.prompt(
            toV2PromptInput(resolved.sessionID, parts, messageID, { delivery: 'steer' }),
            sdkOpts,
          );
          if (isMissingResult(res)) {
            throw new AssignError(ASSIGN_CODES.NOT_FOUND, `No coding session ${sessionID} was found.`);
          }
          if (res?.error) {
            throw new AssignError(ASSIGN_CODES.UPSTREAM, `Session steer was not confirmed. Do not resend automatically.`);
          }
          return {
            ...(target ? { target } : {}),
            sessionID: resolved.sessionID,
            directory: resolved.directory,
            operation,
            messageID,
            admitted: true,
          };
        }

        if (operation === 'archive') {
          const archivedAt = deps.clock();
          if (remote) {
            await remote.json(`/api/yuri/sessions/${encodeURIComponent(resolved.sessionID)}/archive`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ archivedAt, directory: resolved.directory }),
              ...(signal ? { signal } : {}),
            });
          } else {
            if (!deps.ports.archiveSessionHost) {
              throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Session archive is unavailable.');
            }
            await deps.ports.archiveSessionHost({
              sessionID: resolved.sessionID,
              directory: resolved.directory,
              archivedAt,
            });
          }
          let rev: number | null = null;
          deps.db.transaction(() => {
            upsertContactWatch(db, {
              assistantID: req.assistantID,
              sessionID: resolved.sessionID,
              directory: resolved.directory,
              status: 'archived',
              updatedAt: archivedAt,
              resumeAllowed: false,
              active: false,
              ...(target ? { target } : {}),
            });
            rev = deps.bump();
          });
          if (rev !== null) deps.publishChanged(rev);
          return {
            ...(target ? { target } : {}),
            sessionID: resolved.sessionID,
            directory: resolved.directory,
            operation,
            archivedAt,
          };
        }

        // operation === 'delete'
        const removeFn = typeof api.session.remove === 'function'
          ? api.session.remove
          : typeof api.session.delete === 'function'
            ? api.session.delete
            : null;
        if (!removeFn) {
          throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Session deletion is unavailable.');
        }
        const delRes = await removeFn({ sessionID: resolved.sessionID }, sdkOpts);
        if (isMissingResult(delRes)) {
          throw new AssignError(ASSIGN_CODES.NOT_FOUND, `No coding session ${sessionID} was found.`);
        }
        if (delRes?.error || delRes?.data === false) {
          throw new AssignError(ASSIGN_CODES.UPSTREAM, delRes?.error?.message || 'Failed to delete session.');
        }
        if (!remote && deps.ports.forgetSessionHost) {
          try {
            await deps.ports.forgetSessionHost(resolved.sessionID);
          } catch {
            // Host side-cache cleanup is idempotent / best-effort after upstream deletion.
          }
        }
        let rev: number | null = null;
        deps.db.transaction(() => {
          upsertContactWatch(db, {
            assistantID: req.assistantID,
            sessionID: resolved.sessionID,
            directory: resolved.directory,
            status: 'deleted',
            updatedAt: deps.clock(),
            resumeAllowed: false,
            active: false,
            ...(target ? { target } : {}),
          });
          rev = deps.bump();
        });
        if (rev !== null) deps.publishChanged(rev);
        return {
          ...(target ? { target } : {}),
          sessionID: resolved.sessionID,
          directory: resolved.directory,
          operation,
          deleted: true,
        };
      });
    };

    const configureProjectWatchWork = async (params: Record<string, unknown>, callSignal?: AbortSignal) => {
      const signal = callSignal ?? req.signal;
      signal?.throwIfAborted();
      const projectID = typeof params?.projectID === 'string' ? params.projectID.trim() : '';
      const enabled = params?.enabled;
      if (!projectID || typeof enabled !== 'boolean') {
        throw new AssignError(ASSIGN_CODES.VALIDATION, 'configure_project_session_watch requires projectID and boolean enabled.');
      }
      const projects = deps.ports.listProjects
        ? (filterRegisteredProjects(await deps.ports.listProjects(), '') as Array<Record<string, unknown> | null>).filter(
            (p): p is Record<string, unknown> => Boolean(p) && !p!.target,
          )
        : registeredProjects.filter((p) => !p.target);
      const project = projects.find((p) => p.id === projectID);
      if (!project || typeof project.path !== 'string') {
        throw new AssignError(ASSIGN_CODES.PROJECT_REQUIRED, 'projectID must be a registered local project from list_projects.');
      }
      const instructions = typeof params.instructions === 'string' ? params.instructions.trim() : '';
      if (enabled && !instructions) {
        throw new AssignError(ASSIGN_CODES.VALIDATION, 'instructions is required when enabling a project watch.');
      }
      let qaModel: Loose = null;
      let fixerModel: Loose = null;
      if (enabled) {
        let catalog: Loose = null;
        if (params.qaModel || params.fixerModel) {
          try {
            catalog = await loadCatalogForTarget(undefined, project.path, signal);
          } catch {
            catalog = null;
          }
        }
        qaModel = params.qaModel
          ? resolveAssignWorkerModel({
              ...(typeof params.qaModel === 'object' ? (params.qaModel as Record<string, unknown>) : { model: params.qaModel }),
              fallback: { providerID: snapshot.providerID, modelID: snapshot.modelID },
              catalog,
            })
          : { providerID: snapshot.providerID, modelID: snapshot.modelID };
        fixerModel = params.fixerModel
          ? resolveAssignWorkerModel({
              ...(typeof params.fixerModel === 'object' ? (params.fixerModel as Record<string, unknown>) : { model: params.fixerModel }),
              fallback: { providerID: snapshot.providerID, modelID: snapshot.modelID },
              catalog,
            })
          : null;
      }
      const watchID = `pwatch_${crypto.randomUUID()}`;
      deps.projectWatches.configure({
        id: watchID,
        assistantID: req.assistantID,
        projectID,
        directory: project.path,
        instructions,
        qaModel,
        fixerModel,
        reuseSource: params.reuseSourceForFix === true,
        enabled,
      });
      const rev = deps.bump();
      deps.publishChanged(rev);
      return {
        configured: true,
        enabled,
        projectID,
        directory: project.path,
        ...(enabled ? { qaModel, ...(fixerModel ? { fixerModel } : {}), reuseSourceForFix: params.reuseSourceForFix === true } : {}),
      };
    };

    const resolveResourceWork = async (input: Record<string, unknown>, callSignal?: AbortSignal) => {
      const signal = callSignal ?? req.signal;
      signal?.throwIfAborted();
      if (input.cardType === 'session') {
        return withTargetScope(input.target, signal, async ({ api, target }) => {
          const resolved = await resolveReferencedSession({
            sessionID: String(input.sessionID ?? ''),
            signal,
            includeMessages: false,
            api,
            target,
          });
          return createSessionCardPart(resolved);
        });
      }
      if (input.cardType === 'assistant') {
        const targetAssistant = deps.getAssistantSnapshot(String(input.assistantID ?? ''));
        if (!targetAssistant) {
          throw new AssignError(ASSIGN_CODES.NOT_FOUND, 'Assistant not found.');
        }
        return createAssistantCardPart({ ...targetAssistant, assistantID: targetAssistant.id });
      }
      if (input.cardType === 'schedule') {
        const projectID = String(input.projectID ?? '');
        const taskID = String(input.taskID ?? '');
        if (!deps.ports.scheduledTasks?.list) {
          throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Task lookup is unavailable.');
        }
        const tasks = await deps.ports.scheduledTasks.list(projectID);
        signal?.throwIfAborted();
        if (!Array.isArray(tasks)) throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Task lookup failed.');
        const task = (tasks as Loose[])
          .map((item) => (item?.task && typeof item.task === 'object' ? item.task : item))
          .find((item) => item?.id === taskID);
        if (!task) throw new AssignError(ASSIGN_CODES.NOT_FOUND, 'The scheduled task no longer exists.');
        return createScheduleCardPart({
          taskID: task.id,
          projectID,
          name: task.name,
          kind: task.schedule?.kind,
          time: task.schedule?.time || task.schedule?.times?.[0],
          timezone: task.schedule?.timezone,
          prompt: task.execution?.prompt,
          cron: task.schedule?.cron ?? null,
          date: task.schedule?.date ?? null,
          times: task.schedule?.times ?? null,
          weekdays: task.schedule?.weekdays ?? null,
        });
      }
      throw new AssignError(ASSIGN_CODES.VALIDATION, 'Unsupported cardType.');
    };

    const listSessionsWork = async (params: Record<string, unknown>, callSignal?: AbortSignal) => {
      const signal = (params.signal as AbortSignal | undefined) ?? callSignal ?? req.signal;
      const limit = Math.max(1, Math.min(Number(params.limit) || 20, 100));
      const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
      const directory = typeof params.projectPath === 'string' && params.projectPath.trim()
        ? params.projectPath.trim()
        : undefined;

      return withTargetScope(params.target, signal, async ({ api, remote, target }) => {
        if (!remote && deps.ports.sessionIndexSnapshot) {
          try {
            const idx = deps.ports.sessionIndexSnapshot();
            if (idx && Array.isArray(idx.directories)) {
              const rows: Array<Record<string, unknown>> = [];
              for (const entry of idx.directories) {
                if (directory && entry.directory !== directory && !entry.directory.startsWith(`${directory}/`)) continue;
                for (const s of entry.sessions ?? []) {
                  const id = String(s.id ?? s.sessionID ?? '');
                  if (!id) continue;
                  const title = String(s.title ?? '');
                  const updatedAt = Number((s.time as Loose)?.updated ?? s.updatedAt ?? 0);
                  if (query && !`${id} ${title} ${entry.directory}`.toLowerCase().includes(query)) continue;
                  rows.push({ sessionID: id, title, directory: entry.directory, updatedAt });
                }
              }
              rows.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
              return {
                sessions: rows.slice(0, limit),
                truncated: rows.length > limit,
                source: 'session-index',
              };
            }
          } catch {
            // Fall through to live SDK list.
          }
        }
        const res = await api.session.list(
          { ...(directory ? { directory } : {}), limit },
          signal ? { signal } : undefined,
        );
        const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
        const sessions = list
          .map((item: Loose) => ({
            ...(target ? { target } : {}),
            sessionID: String(item.id ?? item.sessionID ?? ''),
            title: String(item.title ?? ''),
            directory: String(item.location?.directory ?? item.directory ?? directory ?? ''),
            updatedAt: Number(item.time?.updated ?? item.updatedAt ?? 0),
          }))
          .filter((item: Loose) => item.sessionID && (!query || `${item.sessionID} ${item.title} ${item.directory}`.toLowerCase().includes(query)));
        return { sessions: sessions.slice(0, limit), truncated: sessions.length > limit };
      });
    };

    const readSessionWork = async (params: Record<string, unknown>, callSignal?: AbortSignal) => {
      const sessionID = typeof params.sessionID === 'string' ? params.sessionID.trim() : '';
      if (!sessionID) throw new AssignError(ASSIGN_CODES.VALIDATION, 'read_session requires sessionID.');
      const signal = (params.signal as AbortSignal | undefined) ?? callSignal ?? req.signal;
      const limit = Math.max(1, Math.min(Number(params.limit) || 20, 50));
      return withTargetScope(params.target, signal, async ({ api, target }) => {
        const resolved = await resolveReferencedSession({
          sessionID,
          signal,
          includeMessages: false,
          api,
          target,
        });
        const res = await api.session.messages(
          {
            sessionID: resolved.sessionID,
            limit,
            ...(typeof params.before === 'string' && params.before ? { before: params.before } : {}),
          },
          signal ? { signal } : undefined,
        );
        const messages = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
        return {
          ...(target ? { target } : {}),
          sessionID: resolved.sessionID,
          directory: resolved.directory,
          title: resolved.title,
          messages,
        };
      });
    };

    const resolveScheduleProjectID = (params: Record<string, unknown>): string => {
      const explicit = typeof params.projectID === 'string' && params.projectID.trim()
        ? params.projectID.trim()
        : typeof params.projectId === 'string' && params.projectId.trim()
          ? params.projectId.trim()
          : '';
      if (explicit) return explicit;
      const projectPath = typeof params.projectPath === 'string' ? params.projectPath.trim() : '';
      if (projectPath) {
        const match = registeredProjects.find((p) => !p.target && (p.id === projectPath || path.resolve(String(p.path ?? '')) === path.resolve(projectPath)));
        if (match && typeof match.id === 'string') return match.id;
        throw new AssignError(ASSIGN_CODES.PROJECT_REQUIRED, 'No registered project matches that projectPath.');
      }
      const localProjects = registeredProjects.filter((p) => !p.target);
      if (localProjects.length === 1 && typeof localProjects[0]!.id === 'string') {
        return localProjects[0]!.id;
      }
      throw new AssignError(ASSIGN_CODES.PROJECT_REQUIRED, 'Specify a registered projectPath or projectID from list_projects.');
    };

    const contactTools = createContactTools({
      searchMemory: memory.search,
      getMemoryContext: memory.read,
      listModels: deps.ports.loadModels
        ? async (params: Record<string, unknown> = {}) => {
            const directory = typeof params.directory === 'string' && params.directory.trim() ? params.directory.trim() : undefined;
            const loaded = await deps.ports.loadModels!({
              target: params.target,
              directory,
              signal: (params.signal as AbortSignal | undefined) ?? req.signal,
            });
            const providerNames = new Map<string, string>();
            for (const p of loaded.providers ?? []) {
              const pid = typeof p?.id === 'string' ? p.id : typeof p?.providerID === 'string' ? p.providerID : '';
              const pname = typeof p?.name === 'string' ? p.name : pid;
              if (pid) providerNames.set(pid, pname);
            }
            const connectedModels = (loaded.models ?? []).map((m) => {
              const providerID = String(m.providerID ?? '');
              const modelID = String(m.modelID ?? m.id ?? '');
              return {
                ...m,
                providerID,
                modelID,
                providerName: typeof m.providerName === 'string' && m.providerName ? m.providerName : (providerNames.get(providerID) ?? providerID),
              };
            });
            return {
              ...(params.target ? { target: params.target } : {}),
              ...(directory ? { directory } : {}),
              connectedModels,
              modelCatalogAvailable: loaded.catalogAvailable !== false,
              modelPreferences: null,
            };
          }
        : undefined,
      assignWork,
      watchSession: watchSessionWork,
      // Peer delegated turns keep normal tools/permissions; only configure_project_session_watch stays disabled.
      configureProjectWatch: req.peer ? undefined : configureProjectWatchWork,
      stopSession: stopSessionWork,
      steerSession: (params: Record<string, unknown>) => mutateSessionWork('steer', params),
      archiveSession: (params: Record<string, unknown>) => mutateSessionWork('archive', params),
      deleteSession: (params: Record<string, unknown>) => mutateSessionWork('delete', params),
      listSessions: listSessionsWork,
      readSession: readSessionWork,
      listProjects: async (params: Record<string, unknown> = {}) =>
        deps.ports.listProjects ? deps.ports.listProjects(params) : registeredProjects,
      listAssistants: () => deps.listAssistants(),
      createAssistant: (toolInput: Record<string, unknown>) => deps.createAssistant(toolInput),
      deleteAssistant: ({ assistantID: targetID, expectedRevision }: { assistantID: string; expectedRevision: number }) =>
        deps.removeAssistant(targetID, expectedRevision),
      deliverPeerMessage: (toolInput: Record<string, unknown>) => deps.deliverPeerMessage(req.assistantID, toolInput),
      clearContactMemory: () => {
        const res = deps.clearContactMemory(req.assistantID, { upToOrdinal: req.beforeOrdinal ?? null });
        contactResetThisTurn = true;
        spokenByIndex.clear();
        assignedCards.length = 0;
        return res;
      },
      resetContact: () => {
        const res = deps.resetContact(req.assistantID, { upToOrdinal: req.beforeOrdinal ?? null });
        contactResetThisTurn = true;
        spokenByIndex.clear();
        assignedCards.length = 0;
        return res;
      },
      readAssistantSettings: (input: Record<string, unknown> = {}) => {
        const targetID =
          typeof input?.assistantID === 'string' && input.assistantID.trim()
            ? input.assistantID.trim()
            : req.assistantID;
        const found = deps.getAssistantSnapshot(targetID);
        if (!found) throw Object.assign(new Error('Assistant not found'), { code: 'not_found' });
        return found;
      },
      updateAssistantSettings: (patch: Record<string, unknown>) => {
        const { assistantID: requestedID, ...rest } = patch;
        const targetID =
          typeof requestedID === 'string' && requestedID.trim() ? requestedID.trim() : req.assistantID;
        const updated = deps.updateAssistant(targetID, rest);
        return { updated: true, assistant: updated };
      },
      resolveResource: resolveResourceWork,
      scheduleTask: deps.ports.scheduledTasks?.create
        ? async (params: Record<string, unknown>) => {
            const projectID = resolveScheduleProjectID(params);
            const kind = typeof params.kind === 'string' && params.kind.trim() ? params.kind.trim() : 'daily';
            const weekdays = Array.isArray(params.weekdays)
              ? params.weekdays.map((item) => Number(item)).filter((item) => Number.isInteger(item))
              : typeof params.weekdays === 'string' && params.weekdays.trim()
                ? params.weekdays.split(',').map((item) => Number(item.trim())).filter((item) => Number.isInteger(item))
                : undefined;
            const time = typeof params.time === 'string' && params.time.trim() ? params.time.trim() : undefined;
            const timezone = typeof params.timezone === 'string' && params.timezone.trim() ? params.timezone.trim() : undefined;
            const date = typeof params.date === 'string' && params.date.trim() ? params.date.trim() : undefined;
            const cron = typeof params.cron === 'string' && params.cron.trim() ? params.cron.trim() : undefined;
            const taskPayload = {
              name: String(params.name ?? ''),
              enabled: true,
              schedule: {
                kind,
                ...(time ? { time, times: [time] } : {}),
                ...(timezone ? { timezone } : {}),
                ...(date ? { date } : {}),
                ...(weekdays && weekdays.length > 0 ? { weekdays } : {}),
                ...(cron ? { cron } : {}),
              },
              execution: {
                prompt: String(params.prompt ?? ''),
                providerID: String(params.providerID ?? snapshot.providerID),
                modelID: String(params.modelID ?? snapshot.modelID),
                reuseSession: params.reuseSession !== false && params.reuseSession !== 'false',
              },
            };
            const created = (await deps.ports.scheduledTasks!.create!(projectID, taskPayload)) as Loose;
            const task = created?.task ?? created;
            const taskID = String(task?.id ?? created?.taskID ?? '');
            if (projectID && taskID) deps.linkScheduledTask(req.assistantID, projectID, taskID);
            return {
              task,
              taskID,
              projectID,
              name: task?.name || taskPayload.name,
              kind: task?.schedule?.kind || kind,
              time: task?.schedule?.time || task?.schedule?.times?.[0] || time || null,
              timezone: task?.schedule?.timezone || timezone || null,
              prompt: task?.execution?.prompt || taskPayload.execution.prompt,
            };
          }
        : undefined,
      listScheduledTasks: deps.ports.scheduledTasks?.list
        ? async (params: Record<string, unknown> = {}) => {
            const projects = registeredProjects.filter((p) => !p.target);
            const scope = typeof params.projectPath === 'string' ? params.projectPath.trim() : '';
            const scoped = scope
              ? projects.filter((p) => p.id === scope || path.resolve(String(p.path ?? '')) === path.resolve(scope))
              : projects;
            if (scope && scoped.length === 0) {
              throw new AssignError(ASSIGN_CODES.PROJECT_REQUIRED, 'No registered project matches that projectPath.');
            }
            const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
            const tasks: Loose[] = [];
            const failed: Loose[] = [];
            for (const project of scoped) {
              try {
                const listed = await deps.ports.scheduledTasks!.list!(String(project.id));
                if (!Array.isArray(listed)) throw new Error('Invalid scheduled task list');
                for (const rawTask of listed as Loose[]) {
                  const task = rawTask?.task && typeof rawTask.task === 'object' ? rawTask.task : rawTask;
                  const summary = { ...summarizeScheduledTask(task, String(project.id)), projectPath: project.path };
                  if (query && !JSON.stringify([summary.id, summary.name, summary.providerID, summary.modelID, task?.execution?.prompt]).toLowerCase().includes(query)) {
                    continue;
                  }
                  tasks.push(summary);
                }
              } catch {
                failed.push({ projectID: project.id, projectPath: project.path });
              }
            }
            return { tasks, ...(failed.length > 0 ? { partial: true, failed } : {}) };
          }
        : async () => ({ tasks: deps.listScheduledTaskLinks(req.assistantID) }),
      updateScheduledTask: deps.ports.scheduledTasks?.update
        ? async (params: Record<string, unknown>) => {
            const projectID = String(params.projectID ?? params.projectId ?? '').trim();
            const taskID = String(params.taskID ?? params.taskId ?? '').trim();
            const localProjects = registeredProjects.filter((p) => !p.target);
            if (localProjects.length > 0 && !localProjects.some((p) => p.id === projectID)) {
              throw new AssignError(ASSIGN_CODES.PROJECT_REQUIRED, 'projectID must be a registered project from list_scheduled_tasks.');
            }
            const execution: Record<string, unknown> = {};
            if (typeof params.prompt === 'string' && params.prompt.trim()) execution.prompt = params.prompt.trim();
            if (params.providerID || params.modelID || params.model) {
              const catalog = deps.ports.loadModels
                ? await loadCatalogForTarget(undefined, undefined, req.signal).catch(() => null)
                : null;
              const workerModel = resolveAssignWorkerModel({
                providerID: params.providerID,
                modelID: params.modelID,
                model: params.model,
                fallback: { providerID: snapshot.providerID, modelID: snapshot.modelID },
                catalog,
              });
              execution.providerID = workerModel.providerID;
              execution.modelID = workerModel.modelID;
            }
            const schedule: Record<string, unknown> = {};
            for (const key of ['kind', 'time', 'timezone', 'date', 'cron'] as const) {
              const val = params[key];
              if (typeof val === 'string' && val.trim()) schedule[key] = val.trim();
            }
            if (Array.isArray(params.weekdays)) {
              const days = params.weekdays.map((item) => Number(item)).filter((item) => Number.isInteger(item));
              if (days.length > 0) schedule.weekdays = days;
            } else if (typeof params.weekdays === 'string' && params.weekdays.trim()) {
              const days = params.weekdays.split(',').map((item) => Number(item.trim())).filter((item) => Number.isInteger(item));
              if (days.length > 0) schedule.weekdays = days;
            }
            if (typeof schedule.time === 'string') schedule.times = [schedule.time];
            const patch: Record<string, unknown> = {
              ...(typeof params.name === 'string' && params.name.trim() ? { name: params.name.trim() } : {}),
              ...(params.enabled === true || params.enabled === 'true' ? { enabled: true } : {}),
              ...(params.enabled === false || params.enabled === 'false' ? { enabled: false } : {}),
              ...(Object.keys(schedule).length > 0 ? { schedule } : {}),
              ...(Object.keys(execution).length > 0 ? { execution } : {}),
            };
            if (Object.keys(patch).length === 0) {
              throw new AssignError(ASSIGN_CODES.VALIDATION, 'update_scheduled_task needs at least one field to change.');
            }
            const patched = (await deps.ports.scheduledTasks!.update!(projectID, taskID, patch)) as Loose;
            const task = patched?.task ?? patched;
            if (!task || !task.id) {
              throw new AssignError(ASSIGN_CODES.VALIDATION, 'Scheduled task not found. Use an exact taskID from list_scheduled_tasks.');
            }
            return { task, projectID };
          }
        : undefined,
      currentAssistant: snapshot,
      onCard: (card: Record<string, unknown>) => {
        req.signal.throwIfAborted();
        if (contactResetThisTurn) throw new AssignError(ASSIGN_CODES.VALIDATION, 'This turn reset its context.');
        return persistCard(card);
      },
      turnFileParts,
      turnAttachmentScope,
    });

    const yuriTools = createYuriContactTools({
      remoteHostGateway: deps.ports.remoteHostGateway,
      registerProject: deps.ports.registerProject
        ? async (input: { path: string; label?: string }, signal?: AbortSignal) => {
            signal?.throwIfAborted();
            if (!path.isAbsolute(input.path)) {
              throw new AssignError(ASSIGN_CODES.WORKSPACE_FORBIDDEN, 'Choose an existing absolute workspace outside assistant-workspaces.');
            }
            const realDir = fs.realpathSync(input.path);
            if (isManagedAssistantWorkspace(realDir, managedWorkspaceRoot)) {
              throw new AssignError(ASSIGN_CODES.WORKSPACE_FORBIDDEN, 'Choose an existing workspace outside assistant-workspaces.');
            }
            return deps.ports.registerProject!({ ...input, path: realDir }, signal);
          }
        : undefined,
    });

    const openCodeTools = deps.ports.openCodeClient
      ? createOpenCodeContactTools({
          resolveClient: openCodeClient,
          acquireExecution: deps.ports.acquireExecution,
          directory: resolveAssistantCwd(snapshot) ?? undefined,
        })
      : [];

    const pluginTools: ContactToolDefinition[] = (deps.ports.tools?.(req.assistantID) ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      execute: async (_id, params, callSignal) => {
        const res = await tool.execute(params, callSignal ?? req.signal);
        return {
          content: [{ type: 'text', text: typeof res === 'string' ? res : JSON.stringify(res) }],
          details: res,
          terminate: false,
        };
      },
    }));

    const allTools: ContactToolDefinition[] = [...contactTools, ...yuriTools, ...openCodeTools, ...pluginTools];
    const toolGroups = [
      ...createYuriContactToolGroups(allTools),
      ...createOpenCodeContactToolGroups(allTools),
    ];

    const traceEnabled = process.env.YURI_ASSISTANT_TRACE === '1' || Boolean(deps.ports.onContactTurnTrace);
    const runResult = yield* Effect.tryPromise((fiberSignal) =>
      runContactTurn({
        assistant: snapshot,
        history,
        userText: req.userText || textFromParts(materializedUserParts),
        userParts: materializedUserParts,
        language: req.language ?? '',
        createChatCompletion,
        tools: allTools,
        toolGroups,
        projects: registeredProjects,
        signal: AbortSignal.any([req.signal, fiberSignal]),
        readOnly: req.readOnly ?? false,
        allowSilent: req.allowSilent ?? false,
        allowWatchSession: req.allowWatchSession ?? false,
        customizationSkill: deps.ports.customizationSkill ?? null,
        ...(traceEnabled
          ? {
              onTurnTrace: (trace) => {
                if (deps.ports.onContactTurnTrace) {
                  deps.ports.onContactTurnTrace({ assistantID: req.assistantID, turnID: req.turnID, ...trace });
                } else if (process.env.YURI_ASSISTANT_TRACE === '1') {
                  console.debug('[assistants:trace]', JSON.stringify({ assistantID: req.assistantID, turnID: req.turnID, ...trace }));
                }
              },
            }
          : {}),
        onBubbleDelta: (bubbleIndex, delta, done) => {
          if (contactResetThisTurn || peerMissing()) return;
          emitBubbleDelta(bubbleIndex, delta, done, spokenByIndex);
        },
      }),
    ).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );

    // Ensure every streamed delta event is published before turn-end.
    yield* flushBubbles();

    if (req.signal.aborted || deps.isClosed() || peerMissing()) {
      req.onSettledActivity?.(true);
      yield* publishBus('yuri:contact-turn-end', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        status: 'cancelled',
      });
      return { status: 'cancelled', bubbles: [], cards: [] };
    }

    if (!runResult.ok) {
      const err = runResult.error as { message?: string; code?: string } | undefined;
      const detail =
        typeof err?.message === 'string' && err.message.trim()
          ? err.message.trim()
          : err?.code || 'upstream_error';
      const code = err?.code || 'upstream_error';
      persistError(detail);
      req.onSettledActivity?.(true);
      yield* publishBus('yuri:contact-turn-end', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        status: 'error',
        error: detail,
        ...(code !== detail ? { code } : {}),
      });
      yield* publishBus('yuri:assistant-message', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        messageID: contactErrorMessageID(req.messageID),
        role: 'assistant',
        phase: 'error',
        errorCode: code,
      });
      notifyComplete(snapshot.name, 'error', detail);
      return { status: 'error', bubbles: [], cards: [], error: detail, errorCode: code };
    }

    const generated = runResult.value;
    if (generated.silent) {
      req.onSettledActivity?.(true);
      yield* publishBus('yuri:contact-turn-end', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        status: 'complete',
        silent: true,
      });
      return { status: 'complete', bubbles: [], cards: [], silent: true };
    }

    const resetThisTurn = contactResetThisTurn || generated.reset === true;
    const rawBubbles = (Array.isArray(generated.bubbles) ? generated.bubbles : [])
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    const bubbles =
      resetThisTurn && generated.reset !== true
        ? []
        : rawBubbles.slice(0, resetThisTurn ? 1 : undefined);
    const cards = resetThisTurn
      ? []
      : [...assignedCards, ...(Array.isArray(generated.cards) ? generated.cards : [])].filter(
          (card, index, list) => list.findIndex((item) => contactCardIdentity(item) === contactCardIdentity(card)) === index,
        );

    if (bubbles.length === 0 && cards.length === 0) {
      if (resetThisTurn) {
        req.onSettledActivity?.(true);
        yield* publishBus('yuri:contact-turn-end', {
          assistantID: req.assistantID,
          turnID: req.turnID,
          status: 'complete',
        });
        return { status: 'complete', bubbles: [], cards: [] };
      }
      const detail = 'Model returned an empty reply.';
      persistError(detail);
      req.onSettledActivity?.(true);
      yield* publishBus('yuri:contact-turn-end', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        status: 'error',
        error: detail,
        code: 'empty_reply',
      });
      yield* publishBus('yuri:assistant-message', {
        assistantID: req.assistantID,
        turnID: req.turnID,
        messageID: contactErrorMessageID(req.messageID),
        role: 'assistant',
        phase: 'error',
        errorCode: 'empty_reply',
      });
      notifyComplete(snapshot.name, 'error', detail);
      return { status: 'error', bubbles: [], cards: [], error: detail, errorCode: 'empty_reply' };
    }

    // Reconcile final durable bubbles and cards atomically in SQLite.
    let finalRev: number | null = null;
    deps.db.transaction(() => {
      if (resetThisTurn) {
        deleteContactTurnAssistantOutputs(db, req.assistantID, req.turnID);
        // Ensure triggering user message remains visible above confirm bubble if bounded wipe removed it.
        if (!req.readOnly && !req.peer && !getContactMessage(db, req.messageID) && req.userParts.length > 0) {
          insertContactMessage(db, {
            messageID: req.messageID,
            assistantID: req.assistantID,
            role: 'user',
            turnID: req.turnID,
            bubbleIndex: 0,
            createdAt: deps.clock(),
            ordinal: nextContactOrdinal(db, req.assistantID),
            status: 'complete',
            parts: [...req.userParts],
          });
        }
      }
      for (let i = 0; i < bubbles.length; i += 1) {
        const bubbleID = contactBubbleMessageID(req.messageID, i);
        if (getContactMessage(db, bubbleID)) continue;
        insertContactMessage(db, {
          messageID: bubbleID,
          assistantID: req.assistantID,
          role: 'assistant',
          turnID: req.turnID,
          bubbleIndex: i,
          createdAt: deps.clock(),
          ordinal: nextContactOrdinal(db, req.assistantID),
          status: 'complete',
          parts: [{ type: 'text', text: bubbles[i]! }],
        });
      }
      for (let i = 0; i < cards.length; i += 1) {
        const cardID = contactCardMessageID(req.messageID, i);
        if (getContactMessage(db, cardID)) continue;
        insertContactMessage(db, {
          messageID: cardID,
          assistantID: req.assistantID,
          role: 'assistant',
          turnID: req.turnID,
          bubbleIndex: 0,
          createdAt: deps.clock(),
          ordinal: nextContactOrdinal(db, req.assistantID),
          status: 'complete',
          parts: [cards[i]!],
        });
      }
      finalRev = deps.bump();
    });

    req.onSettledActivity?.(false);
    if (finalRev !== null) deps.publishChanged(finalRev);

    yield* publishBus('yuri:assistant-message', {
      assistantID: req.assistantID,
      turnID: req.turnID,
      messageID: bubbles.length > 0 ? contactBubbleMessageID(req.messageID, 0) : contactCardMessageID(req.messageID, 0),
      role: 'assistant',
      phase: 'complete',
    });
    yield* publishBus('yuri:contact-turn-end', {
      assistantID: req.assistantID,
      turnID: req.turnID,
      status: 'complete',
    });

    const spoken = bubbles.filter((t) => !t.startsWith('oc.settle.'));
    const bodyText = spoken.at(-1) || (typeof cards[0]?.title === 'string' ? cards[0].title : '');
    notifyComplete(snapshot.name, 'complete', bodyText);

    return { status: 'complete', bubbles, cards } satisfies ContactTurnExecutionOutcome;
  });
}

/**
 * Forks a Scope-owned Effect Stream subscriber on `CanonicalEventBus` that detects terminal session states
 * (both local OpenCode events and remote `yuri:host-event` payloads) for watched worker sessions
 * and schedules read-only + silent-capable contact continuations.
 */
export function forkWatchSettlementFiber(input: {
  readonly db: SqliteDb;
  readonly bus: CanonicalEventBusService;
  readonly scope: Scope.Scope;
  readonly openCodeClient?: () => unknown;
  readonly acquireExecution?: (target: unknown, options?: { readonly signal?: AbortSignal }) => Promise<unknown>;
  readonly clock: () => number;
  readonly bump: () => number;
  readonly publishChanged: (rev: number) => void;
  readonly onRemoteWatchEvent?: (watch: Record<string, unknown>) => void;
  readonly onWorkerSettled: (event: {
    readonly assistantID: string;
    readonly sessionID: string;
    readonly status: 'complete' | 'error' | 'cancelled';
    readonly directory?: string;
    readonly updatedAt: number;
    readonly workerText: string;
    readonly target?: unknown;
  }) => void;
}) {
  const db = input.db as unknown as ContactDb;

  const classify = (type: string, props: Record<string, unknown>): 'complete' | 'error' | 'cancelled' | null => {
    if (type === 'session.status') {
      const statusObj = props.status as Record<string, unknown> | string | undefined;
      const statusType = typeof statusObj === 'string' ? statusObj : typeof statusObj?.type === 'string' ? statusObj.type : '';
      if (statusType === 'idle') return 'complete';
      if (statusType === 'error') {
        const err = (typeof statusObj === 'object' ? (statusObj as Loose).error : undefined) ?? props.error;
        return isAbortedError(err) ? 'cancelled' : 'error';
      }
      return null;
    }
    if (type === 'session.execution.succeeded' || type === 'turn.completed' || type === 'session.idle') {
      return 'complete';
    }
    if (type === 'session.execution.failed' || type === 'turn.failed' || type === 'session.error') {
      return isAbortedError(props.error) ? 'cancelled' : 'error';
    }
    if (type === 'session.execution.interrupted' || type === 'turn.interrupted') {
      if (props.reason === 'shutdown') return null;
      return 'cancelled';
    }
    return null;
  };

  return forkInScope(
    input.scope,
    input.bus.subscribe().pipe(
      Stream.runForEach((event) =>
        Effect.tryPromise(async () => {
          let effectiveType = event.type;
          let props = (event.properties ?? {}) as Record<string, unknown>;
          let eventTarget: { hubId: string; hostId: string; instanceId: string } | undefined;

          // Unwrap remote host events when present.
          if (event.type === 'yuri:host-event' && props.payload && typeof props.payload === 'object') {
            const payload = props.payload as Record<string, unknown>;
            effectiveType = typeof payload.type === 'string' ? payload.type : '';
            const innerProps = (payload.properties && typeof payload.properties === 'object'
              ? payload.properties
              : payload) as Record<string, unknown>;
            const hubId = typeof props.hubId === 'string' ? props.hubId : '';
            const hostId = typeof props.hostId === 'string' ? props.hostId : '';
            const instanceId = typeof props.instanceId === 'string' ? props.instanceId : '';
            if (hubId && hostId && instanceId) {
              eventTarget = { hubId, hostId, instanceId };
            }
            props = innerProps;
          }

          const status = classify(effectiveType, props);
          if (!status) return;
          const sessionID =
            event.sessionId ??
            (typeof props.sessionID === 'string'
              ? props.sessionID
              : typeof props.id === 'string'
                ? props.id
                : '');
          if (!sessionID) return;

          const watches = listWatchesBySession(db, sessionID, eventTarget) as Array<{
            assistantID: string;
            sessionID: string;
            directory?: string | null;
            status: string;
            active?: boolean;
            resumeAllowed?: boolean;
            target?: unknown;
          }>;
          const eventTargetKey = executionTargetKey(eventTarget);
          const activeWatches = watches.filter((w) => {
            if (w.active === false || (w.status !== 'busy' && w.status !== 'question')) return false;
            return executionTargetKey(w.target) === eventTargetKey;
          });
          if (activeWatches.length === 0) return;

          let workerText = '';
          if (eventTarget && input.acquireExecution) {
            let remote: Loose = null;
            try {
              remote = await input.acquireExecution(eventTarget);
              if (typeof remote?.api?.session?.messages === 'function') {
                const res = await remote.api.session.messages({ sessionID, limit: 20 });
                workerText = extractWorkerLastText(res?.data ?? res);
              }
            } catch {
              // Best-effort remote tail lookup.
            } finally {
              try {
                remote?.release?.();
              } catch {
                // ignore
              }
            }
          } else if (!eventTarget && input.openCodeClient) {
            try {
              const client = input.openCodeClient() as Loose;
              const listFn = typeof client.session?.messages === 'function'
                ? client.session.messages
                : typeof client.message?.list === 'function'
                  ? client.message.list
                  : null;
              if (listFn) {
                const res = await listFn({ sessionID, limit: 20 });
                workerText = extractWorkerLastText(res?.data ?? res);
              }
            } catch {
              // Best-effort worker tail lookup; continuation can call read_session.
            }
          }

          const updatedAt = input.clock();
          let rev: number | null = null;
          input.db.transaction(() => {
            for (const watch of activeWatches) {
              upsertContactWatch(db, {
                assistantID: watch.assistantID,
                sessionID: watch.sessionID,
                directory: watch.directory ?? undefined,
                status,
                updatedAt,
                resumeAllowed: false,
                active: false,
                target: watch.target,
              });
              updateSessionCardStatus(db, {
                assistantID: watch.assistantID,
                sessionID: watch.sessionID,
                status,
                target: watch.target,
              });
            }
            rev = input.bump();
          });
          if (rev !== null) input.publishChanged(rev);

          for (const watch of activeWatches) {
            if (watch.resumeAllowed !== false) {
              input.onWorkerSettled({
                assistantID: watch.assistantID,
                sessionID: watch.sessionID,
                status,
                directory: watch.directory ?? undefined,
                updatedAt,
                workerText,
                target: watch.target,
              });
            }
          }
        }).pipe(Effect.catch(() => Effect.void)),
      ),
    ),
  );
}

export { executionSessionKey };
