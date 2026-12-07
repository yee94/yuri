import { resolveAgentModelSelection } from '../ui/src/components/chat/mobileControlsUtils';
import { BUILTIN_STARTERS, DEFAULT_GLOBAL_STARTERS, getBuiltInStarter, normalizeStarterLabel, sanitizeStarterRefs, starterKey, type DraftStarterRef } from '../ui/src/lib/draftStarters';
import { parseModelIdentifier } from '../ui/src/lib/modelIdentifier';
import { createProjectIdFromPath } from '../ui/src/lib/projectId';
import { modelRefs } from './chat-models-helpers';
import { list, record, text, type Row } from './model';
import type { NativeNewSessionSelection } from './new-session';

export { BUILTIN_STARTERS, DEFAULT_GLOBAL_STARTERS, getBuiltInStarter, normalizeStarterLabel, sanitizeStarterRefs, starterKey };
export type { DraftStarterRef };
export type StarterGroup = 'global' | 'project';
export type StarterItem = { ref: DraftStarterRef; group: StarterGroup; id: string; label: string; icon: typeof BUILTIN_STARTERS[number]['icon'] | 'terminal-box' | 'book-open'; submitText: string };
export type StarterRect = { id: string; x: number; y: number; width: number; height: number };
export const STARTER_TRASH = '__draft-starter-trash__';
export const starterID = (group: StarterGroup, ref: DraftStarterRef) => `${group}:${starterKey(ref)}`;
export const globalStarterRefs = (settings: Row): DraftStarterRef[] => sanitizeStarterRefs(Array.isArray(settings.draftStarters) ? settings.draftStarters : DEFAULT_GLOBAL_STARTERS);

export const resolveStarters = (refs: DraftStarterRef[], group: StarterGroup, commands: Row[], skills: Row[], label: (key: typeof BUILTIN_STARTERS[number]['labelKey']) => string): StarterItem[] =>
  refs.flatMap(ref => {
    const builtin = ref.type === 'command' ? getBuiltInStarter(ref.name) : undefined;
    if (!builtin && !(ref.type === 'command' ? commands : skills).some(row => row.name === ref.name)) return [];
    return [{ ref, group, id: starterID(group, ref), label: builtin ? label(builtin.labelKey) : normalizeStarterLabel(ref.name), icon: builtin?.icon ?? (ref.type === 'command' ? 'terminal-box' : 'book-open'), submitText: builtin?.command ?? `${ref.type === 'command' ? '/' : '@'}${ref.name}` }];
  });

export function moveStarter(refs: DraftStarterRef[], group: StarterGroup, fromID: string, toID: string): DraftStarterRef[] {
  const from = refs.findIndex(r => starterID(group, r) === fromID), to = refs.findIndex(r => starterID(group, r) === toID);
  if (from < 0 || to < 0 || from === to) return refs;
  const next = [...refs], [item] = next.splice(from, 1); next.splice(to, 0, item); return next;
}
export function closestStarter(rects: StarterRect[], active: StarterRect, dx: number, dy: number): string | null {
  const x = active.x + active.width / 2 + dx, y = active.y + active.height / 2 + dy;
  let nearest: string | null = null, distance = Infinity;
  for (const r of rects) {
    if (r.id === STARTER_TRASH) { if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return r.id; continue; }
    const next = Math.hypot(x - r.x - r.width / 2, y - r.y - r.height / 2);
    if (next < distance) { nearest = r.id; distance = next; }
  }
  return nearest;
}
/** Translation-only rect sorting, within the source group; never live-write ordering. */
export function starterShifts(activeID: string, overID: string | null, rects: StarterRect[]): Map<string, { x: number; y: number }> {
  const shifts = new Map<string, { x: number; y: number }>();
  if (!overID || overID === STARTER_TRASH || activeID === overID) return shifts;
  const members = rects.filter(r => r.id.startsWith(`${activeID.split(':')[0]}:`));
  const from = members.findIndex(r => r.id === activeID), to = members.findIndex(r => r.id === overID);
  if (from < 0 || to < 0) return shifts;
  for (let i = Math.min(from, to); i <= Math.max(from, to); i++) if (i !== from) { const own = members[i], target = members[from < to ? i - 1 : i + 1]; shifts.set(own.id, { x: target.x - own.x, y: target.y - own.y }); }
  return shifts;
}
export const starterTranslation = (id: string, activeID: string, overID: string | null, rects: StarterRect[]) => starterShifts(activeID, overID, rects).get(id) ?? { x: 0, y: 0 };

export function projectStarterLocation(home: string, projectPath: string) {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, ''), root = norm(projectPath), directory = `${norm(home)}/.config/yuri/projects`;
  if (!home.trim() || !root) throw new Error('new-session-invalid-project-scope');
  return { directory, path: `${directory}/${createProjectIdFromPath(root)}.json`, legacy: `${root}/.yuri/yuri.json`, root };
}
export function projectStarterConfig(raw: unknown): Row {
  if (typeof raw !== 'string') throw new Error('new-session-invalid-project-config');
  if (!raw.trim()) return {};
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('new-session-invalid-project-config');
  return record(value);
}
const providerModels = (p: Row) => (Array.isArray(p.models) ? list(p.models) : Object.values(record(p.models)).map(record));

export function agentDraftSelection(selection: NativeNewSessionSelection, agent: string, agents: Row[], providers: Row[], dropChangedVariant = false): NativeNewSessionSelection {
  const next = resolveAgentModelSelection({ providerID: selection.model?.providerID ?? '', modelID: selection.model?.id ?? '', agent: selection.agent ?? null }, agent,
    agents.map(row => ({ name: text(row.name), model: { providerID: text(record(row.model).providerID), modelID: text(record(row.model).modelID) } })),
    providers.map(p => ({ id: text(p.id), models: providerModels(p).map(m => ({ id: text(m.id) })) })));
  const changed = next.providerID !== selection.model?.providerID || next.modelID !== selection.model?.id;
  return { agent, ...(next.providerID && next.modelID ? { model: { providerID: next.providerID, id: next.modelID, ...(!dropChangedVariant || !changed ? (selection.model?.variant !== undefined ? { variant: selection.model.variant } : {}) : {}) } } : {}) };
}

/** Web `resolveDefaultAgentModelSelection` fallback cascade (without remembered picks): settings agent → build → first primary; settings model → agent-pinned model → first model. */
/** Mirrors Web `resolveDefaultAgentModelSelection` (useConfigStore). Native has no per-project
 *  "last user pick" unit, so the synced `recentModels[0]` stands in just before the last-resort
 *  "first available" model; it never overrides an explicit default. */
/** Wire agent rows carry `id` (machine key the server expects) and `name` (display label). Like Web's
 *  `projectAgent`, make `name` the selection/send key and keep the label as `displayName`. */
export const projectDraftAgent = (row: Row): Row => { const id = text(row.id) || text(row.name); return { ...row, id, name: id, displayName: text(row.displayName) || text(row.name) || id }; };
export const draftAgentLabel = (row: Row) => { const label = text(row.displayName) || text(row.name); return label.charAt(0).toUpperCase() + label.slice(1); };
/** Exact key, then id, then display label (legacy persisted selections stored the label). */
export const findDraftAgent = (agents: Row[], key: string | undefined): Row | undefined =>
  !key ? undefined : agents.find(r => text(r.name) === key) ?? agents.find(r => text(r.id) === key) ?? agents.find(r => text(r.displayName) === key);

export function defaultDraftSelection(agents: Row[], providers: Row[], settings: Row, opencode: { defaultAgent?: string; defaultModel?: string } = {}): NativeNewSessionSelection {
  const primary = agents.filter(a => text(a.name)), named = (n: string) => findDraftAgent(primary, n);
  const agent = named(text(settings.defaultAgent)) ?? named(text(opencode.defaultAgent)) ?? named('build') ?? primary[0];
  const exists = (pID: string, mID: string) => providers.some(p => text(p.id) === pID && providerModels(p).some(m => text(m.id) === mID));
  const parsed = parseModelIdentifier(settings.defaultModel), pinned = record(agent?.model), configured = parseModelIdentifier(opencode.defaultModel);
  const recent = modelRefs(settings.recentModels).find(r => exists(r.providerID, r.modelID)), firstProvider = providers.find(r => providerModels(r).length > 0), firstModel = firstProvider && providerModels(firstProvider)[0];
  const variant = parsed?.variant ?? (text(settings.defaultVariant) || undefined);
  const model = parsed ? { providerID: parsed.providerId, id: parsed.modelId, ...(variant ? { variant } : {}) }
    : text(pinned.providerID) && text(pinned.modelID) && exists(text(pinned.providerID), text(pinned.modelID)) ? { providerID: text(pinned.providerID), id: text(pinned.modelID), ...(text(agent?.variant) ? { variant: text(agent?.variant) } : {}) }
    : configured ? { providerID: configured.providerId, id: configured.modelId, ...(configured.variant ? { variant: configured.variant } : {}) }
    : recent ? { providerID: recent.providerID, id: recent.modelID, ...(recent.variant ? { variant: recent.variant } : {}) }
    : exists('opencode', 'big-pickle') ? { providerID: 'opencode', id: 'big-pickle' }
    : firstProvider && firstModel ? { providerID: text(firstProvider.id), id: text(firstModel.id) } : undefined;
  return { ...(agent ? { agent: text(agent.name) } : {}), ...(model ? { model } : {}) };
}

/** Button release after a long press must never also cycle. Ports keep this testable without NSH. */
export function createAgentPress(port: { enabled: () => boolean; cycle: () => void; open: () => void; schedule: (work: () => void) => unknown; cancelTimer: (timer: unknown) => void }) {
  let timer: unknown, suppressed = false;
  const up = () => { if (timer !== undefined) port.cancelTimer(timer); timer = undefined; };
  return {
    down() { up(); suppressed = false; if (port.enabled()) timer = port.schedule(() => { timer = undefined; if (port.enabled()) { suppressed = true; port.open(); } }); },
    up, press() { up(); if (!suppressed && port.enabled()) port.cycle(); suppressed = true; }, cancel() { up(); suppressed = true; },
  };
}
