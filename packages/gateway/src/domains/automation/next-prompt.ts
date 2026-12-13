import { Context, Effect, Layer } from 'effect';
import { CanonicalEventBus, observeCanonicalEvents, type CanonicalEventBusService } from '../../core/event-bus.ts';
import type { GatewayRouter } from '../../core/router.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import { isPlainObject, json, route } from '../sessions/shared.ts';
import { isSyncReplica } from '../realtime/projection.ts';
import { isVisibleSession } from '../sessions/session-index.ts';
import { AutomationOwner, type AutoPolicyOwner } from './owner.ts';
import { AutomationPorts, type AutomationPortsData } from './ports.ts';

const prediction = `Predict the single message the USER is most likely to type next, in their language and style. Prefer a concrete unfinished part of their stated goal. Return only one short line of plain text, at most 100 characters. Do not answer as the assistant, call tools, invent tasks, choose between unresolved alternatives, grant permission or suggest commands. If the task is done, the next step is unclear or the result would be generic, return <NONE>.`;

function cleanSuggestion(raw: string) {
  const value = raw.trim();
  if (!value || value.length > 100 || /[\r\n\u2028\u2029]|<none>/i.test(value)) return '';
  if (/^[!/@`#>{\["“]|^[-*•]\s|^\d+[.)、]\s*/.test(value)) return '';
  return /^(?:继续|好的?|谢谢|可以|ok|thanks|continue|yes)[.!。！]?$/i.test(value) ? '' : value;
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
    if (!upstream || !owner.tryClaim()) return;
    const path = `/session/${encodeURIComponent(id)}`;
    const result = await upstream(path);
    if (!result.ok || !isPlainObject(result.body)) return;
    const session = isPlainObject(result.body.data) ? result.body.data : result.body;
    if (session.id !== id || session.parentID || !isVisibleSession(session) ||
      (isPlainObject(session.time) && session.time.archived)) return;
    if (turns.get(id) !== turn || !owner.holdsClaim()) return;
    const response = await upstream(`${path}/generate`, { method: 'POST', body: { prompt: prediction } });
    if (turns.get(id) !== turn || !owner.holdsClaim() || !response.ok || !isPlainObject(response.body)) return;
    const data = response.body.data;
    if (!isPlainObject(data) || typeof data.text !== 'string') return;
    turn.text = cleanSuggestion(data.text);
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
    if (succeeded) void generate(id, turn, event).catch(() => { /* Optional suggestion. */ });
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
