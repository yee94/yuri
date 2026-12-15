import { Context, Effect, Layer } from 'effect';
import { CanonicalEventBus, observeCanonicalEvents, type CanonicalEventBusService } from '../../core/event-bus.ts';
import type { GatewayRouter } from '../../core/router.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import { isPlainObject, json, route } from '../sessions/shared.ts';
import { isSyncReplica } from '../realtime/projection.ts';
import { isVisibleSession } from '../sessions/session-index.ts';
import { AutomationOwner, type AutoPolicyOwner } from './owner.ts';
import { AutomationPorts, type AutomationPortsData } from './ports.ts';

const prediction = `Predict the single short message the USER is most likely to type next, in their language and style. Whenever a sensible follow-up exists, give one concrete suggestion: an unfinished part of their goal, the most likely option the assistant just offered (such as verifying, testing, running, committing, pushing, deploying, or inspecting), or the natural next step for the work just completed. Return only one concise line of plain text with no quotes, markdown, or prefixes, at most 100 characters. Do not answer as the assistant, call tools, grant permission, or output slash/shell commands. Return <NONE> only when there is genuinely no useful next step.`;

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
];

function stripOuterQuotes(raw: string): string {
  let value = raw.trim();
  for (;;) {
    const pair = QUOTE_PAIRS.find(([open, close]) => {
      if (value.length < open.length + close.length || !value.startsWith(open) || !value.endsWith(close)) return false;
      const inner = value.slice(open.length, value.length - close.length);
      return !inner.includes(close);
    });
    if (!pair) return value;
    value = value.slice(pair[0].length, value.length - pair[1].length).trim();
  }
}

type SuggestionOutcome =
  | { readonly outcome: 'ok'; readonly text: string }
  | { readonly outcome: 'empty' | 'none' | 'too_long' | 'multiline' | 'unsafe_prefix' | 'generic'; readonly text: '' };

function inspectSuggestion(raw: string): SuggestionOutcome {
  const value = stripOuterQuotes(raw);
  if (!value) return { outcome: 'empty', text: '' };
  if (/<none>/i.test(value)) return { outcome: 'none', text: '' };
  if (/[\r\n\u2028\u2029]/.test(value)) return { outcome: 'multiline', text: '' };
  if (value.length > 100) return { outcome: 'too_long', text: '' };
  if (/^[!/@`#>{\["“]|^[-*•]\s|^\d+[.)、]\s*/.test(value)) return { outcome: 'unsafe_prefix', text: '' };
  if (/^(?:继续|好的?|谢谢|可以|ok|thanks|continue|yes)[.!。！]?$/i.test(value)) return { outcome: 'generic', text: '' };
  return { outcome: 'ok', text: value };
}

const events = new Set([
  'session.execution.succeeded',
  'session.execution.started', 'session.execution.failed', 'session.execution.interrupted',
  'session.error', 'session.deleted', 'session.archived', 'session.reverted', 'session.inbox.delivered',
]);

interface Turn {
  sequence?: number;
  created?: number;
  succeeded: boolean;
  text: string;
}

function makeNextPrompt(bus: CanonicalEventBusService, owner: Pick<AutoPolicyOwner, 'tryClaim' | 'holdsClaim'>, ports: AutomationPortsData) {
  const turns = new Map<string, Turn>();
  const generate = async (id: string, turn: Turn, event: CanonicalEvent) => {
    const upstream = ports.upstream;
    if (!upstream) return;
    if (!owner.tryClaim()) {
      console.info(`[next-prompt] session=${id} outcome=not_owner`);
      return;
    }
    const startedAt = Date.now();
    const path = `/session/${encodeURIComponent(id)}`;
    const result = await upstream(path);
    if (!result.ok || !isPlainObject(result.body)) {
      console.warn(`[next-prompt] session=${id} stage=session_get status=${result.status} elapsedMs=${Date.now() - startedAt}`);
      return;
    }
    const session = isPlainObject(result.body.data) ? result.body.data : result.body;
    if (session.id !== id || session.parentID || !isVisibleSession(session) ||
      (isPlainObject(session.time) && session.time.archived)) return;
    if (turns.get(id) !== turn || !owner.holdsClaim()) {
      console.info(`[next-prompt] session=${id} outcome=superseded elapsedMs=${Date.now() - startedAt}`);
      return;
    }
    const response = await upstream(`${path}/generate`, { method: 'POST', body: { prompt: prediction } });
    const elapsedMs = Date.now() - startedAt;
    if (turns.get(id) !== turn || !owner.holdsClaim()) {
      console.info(`[next-prompt] session=${id} outcome=superseded elapsedMs=${elapsedMs}`);
      return;
    }
    if (!response.ok || !isPlainObject(response.body)) {
      console.warn(`[next-prompt] session=${id} stage=generate status=${response.status} elapsedMs=${elapsedMs}`);
      return;
    }
    const data = response.body.data;
    if (!isPlainObject(data) || typeof data.text !== 'string') {
      console.warn(`[next-prompt] session=${id} stage=generate outcome=invalid_payload elapsedMs=${elapsedMs}`);
      return;
    }
    const inspected = inspectSuggestion(data.text);
    console.info(
      `[next-prompt] session=${id} outcome=${inspected.outcome} rawLen=${data.text.trim().length} textLen=${inspected.text.length} elapsedMs=${elapsedMs}`,
    );
    turn.text = inspected.text;
    if (!turn.text) return;
    const directory = isPlainObject(session.location) ? session.location.directory : session.directory;
    await Effect.runPromise(bus.publish({
      type: 'yuri:session-next-prompt-changed', sessionId: id, instanceId: event.instanceId, persist: false,
      directory: typeof directory === 'string' ? directory : event.directory,
      properties: { sessionID: id },
    }));
  };

  function handleEvent(event: CanonicalEvent) {
    const succeeded = event.type === 'session.execution.succeeded';
    const props = event.properties;
    const id = event.sessionId ?? props.sessionID;
    if (typeof id !== 'string' || !id || event.targetHostId || isSyncReplica(props) ||
      (ports.defaultInstanceId && event.instanceId !== ports.defaultInstanceId())) return;
    const previous = turns.get(id);
    const sequence = isPlainObject(props.durable) && typeof props.durable.seq === 'number' ? props.durable.seq : undefined;
    const created = typeof props.created === 'number' ? props.created : undefined;
    if (sequence !== undefined && previous?.sequence !== undefined ? sequence <= previous.sequence
      : created !== undefined && previous?.created !== undefined && created < previous.created) return;
    // Bridges may assign a new envelope ID to a replay. A success with no clock
    // stays consumed until another execution starts, even for <NONE> or failure.
    if (succeeded && previous?.succeeded && sequence === undefined && (!created || created === previous.created)) return;
    const turn: Turn = { sequence: sequence ?? previous?.sequence, created: created ?? previous?.created, succeeded, text: '' };
    turns.delete(id);
    turns.set(id, turn);
    if (turns.size > 10_000) turns.delete(turns.keys().next().value!);
    if (succeeded) {
      void generate(id, turn, event).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[next-prompt] session=${id} outcome=error message=${message}`);
      });
    }
  }
  return { handleEvent, snapshot: (id: string) => ({ text: turns.get(id)?.text ?? '' }), dispose: () => turns.clear() };
}

type NextPromptReader = Pick<ReturnType<typeof makeNextPrompt>, 'snapshot'>;
export class NextPrompt extends Context.Service<NextPrompt, NextPromptReader>()('@yuriai/gateway/NextPrompt') {}

export const NextPromptLive = Layer.effect(NextPrompt, Effect.gen(function* () {
  const bus = yield* CanonicalEventBus;
  const service = makeNextPrompt(bus, yield* AutomationOwner, yield* AutomationPorts);
  yield* Effect.addFinalizer(() => Effect.sync(service.dispose));
  yield* observeCanonicalEvents(bus, { name: 'next-prompt', types: events, handle: service.handleEvent });
  return { snapshot: service.snapshot };
}));

export function registerNextPromptRoutes(router: GatewayRouter, reader: NextPromptReader) {
  router.get('/api/yuri/session/:id/next-prompt', route((ctx) => json(reader.snapshot(ctx.params.id!))));
}
