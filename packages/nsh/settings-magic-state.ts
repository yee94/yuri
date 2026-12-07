import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { nativeMagicDefaults } from './settings-magic-defaults';
import { createSettingsLaneOwner, createSettingsTransaction, settingsObject, type SettingsRequest, type SettingsRequestLane } from './settings-protocol';

const groupSpecs = {
  git: [['git.commit.generate', 'gitCommitGenerate'], ['git.pr.generate', 'gitPrGenerate'], ['git.conflict.resolve', 'gitConflictResolve'], ['git.integrate.cherrypick.resolve', 'gitCherrypickConflictResolve']],
  github: [['github.pr.review', 'githubPrReview'], ['github.issue.review', 'githubIssueReview'], ['github.pr.checks.review', 'githubPrFailedChecksReview'], ['github.pr.comments.review', 'githubPrCommentsReview'], ['github.pr.comment.single', 'githubSinglePrCommentReview']],
  session: [['session.explore', 'sessionExplore'], ['session.summary', 'sessionSummary'], ['session.review', 'sessionWorkspaceReview'], ['session.craftGoal', 'sessionCraftGoal'], ['session.catchup', 'sessionCatchUp'], ['session.debug', 'sessionDebug'], ['session.weigh', 'sessionWeigh'], ['session.fusion', 'sessionFusion']],
} as const;
export const magicPromptGroups = (['git', 'github', 'session'] as const).map(group => ({ group, entries: groupSpecs[group].map(([id, key]) => ({ id, label: key, section: key })) }));
export type MagicPromptEntry = { readonly id: typeof groupSpecs[keyof typeof groupSpecs][number][0]; readonly label: typeof groupSpecs[keyof typeof groupSpecs][number][1]; readonly section: typeof groupSpecs[keyof typeof groupSpecs][number][1] };

export type MagicPromptsSnapshot = { ready: boolean; busy: string | null; overrides: Record<string, string>; drafts: Record<string, string>; error: I18nKey | null; detail: string; notice: I18nKey | null };
export const emptyMagicPromptsSnapshot = (): MagicPromptsSnapshot => ({ ready: false, busy: null, overrides: {}, drafts: {}, error: null, detail: '', notice: null });
const owns = (value: Record<string, string>, key: string) => Object.prototype.hasOwnProperty.call(value, key);

export function parseMagicOverrides(value: unknown): Record<string, string> {
  const body = settingsObject(value);
  if (body.version !== 1) throw new Error('Invalid magic prompts version');
  const overrides = Object.fromEntries(Object.entries(settingsObject(body.overrides)).filter((e): e is [string, string] => typeof e[1] === 'string'));
  // Identical persisted compatibility to the Web editor: split the two legacy combined prompts.
  for (const id of ['git.commit.generate', 'git.pr.generate']) {
    const legacy = overrides[id];
    if (typeof legacy !== 'string') continue;
    const nl = legacy.indexOf('\n'), visible = (nl === -1 ? legacy : legacy.slice(0, nl)).trim(), instructions = nl === -1 ? '' : legacy.slice(nl + 1).trim();
    if (!owns(overrides, id + '.visible') && visible) overrides[id + '.visible'] = visible;
    if (!owns(overrides, id + '.instructions') && instructions) overrides[id + '.instructions'] = instructions;
  }
  return overrides;
}

export function createMagicPromptsEditor(send: SettingsRequest, current: () => boolean, changed: (snapshot: MagicPromptsSnapshot) => void) {
  let snapshot = emptyMagicPromptsSnapshot(), recovered = false;
  let pending: { id: string; expected: string | null; kind: 'save' | 'reset' | 'all'; edits: Map<string, number> } | null = null;
  const transport = createSettingsLaneOwner(send, current), draftEdits = new Map<string, number>();
  const publish = (patch: Partial<MagicPromptsSnapshot>, lane = transport.capture()) => { if (lane?.current()) { snapshot = { ...snapshot, ...patch }; changed(snapshot); } };
  const baseline = (id: string) => owns(snapshot.overrides, id) ? snapshot.overrides[id] : nativeMagicDefaults[id];
  const value = (id: string) => owns(snapshot.drafts, id) ? snapshot.drafts[id] : baseline(id);
  const known = (id: string) => Object.prototype.hasOwnProperty.call(nativeMagicDefaults, id);

  async function operation(id: string, failed: I18nKey, work: (lane: SettingsRequestLane) => Promise<void>) {
    const lane = transport.capture();
    if (snapshot.busy || !lane?.current()) return;
    publish({ busy: id, error: null, detail: '', notice: null }, lane);
    try { await work(lane); } catch (e) { publish({ error: failed, detail: e instanceof Error ? e.message : '' }, lane); }
    finally { publish({ busy: null }, lane); }
  }
  async function read(lane: SettingsRequestLane) {
    const overrides = parseMagicOverrides(await lane.request('/api/magic-prompts'));
    if (!lane.current()) return;
    let drafts = snapshot.drafts;
    if (pending && (pending.id === 'all' ? !Object.keys(overrides).length : pending.expected === null ? !owns(overrides, pending.id) : overrides[pending.id] === pending.expected)) {
      const tx = pending;
      if (tx.kind === 'reset' && draftEdits.get(tx.id) === tx.edits.get(tx.id)) drafts = { ...drafts, [tx.id]: nativeMagicDefaults[tx.id] };
      if (tx.kind === 'all') drafts = Object.fromEntries(Object.entries(drafts).filter(([id]) => draftEdits.get(id) !== tx.edits.get(id)));
      pending = null;
    }
    publish({ overrides, drafts, ready: true }, lane);
  }
  async function mutate(id: string, kind: 'save' | 'reset' | 'all', expected: string | null, failed: I18nKey, notice: I18nKey, path: string, method: string, body?: unknown, draftsPatch?: () => Record<string, string>) {
    await operation(id, failed, async lane => {
      if (pending && recovered) { await read(lane); return; }
      pending = { id, expected, kind, edits: new Map(draftEdits) };
      const overrides = parseMagicOverrides(await createSettingsTransaction(lane.request, lane.current)(path, method, body));
      if (!lane.current()) return;
      pending = null;
      publish({ overrides, ...(draftsPatch ? { drafts: draftsPatch() } : {}), notice }, lane);
    });
  }

  return {
    snapshot: () => snapshot, value, baseline, dirty: (id: string) => value(id) !== baseline(id), overridden: (id: string) => owns(snapshot.overrides, id),
    replaceLane(next: SettingsRequestLane | null) { transport.replaceLane(next); recovered = true; snapshot = { ...snapshot, busy: null }; changed(snapshot); },
    setDraft(id: string, text: string) { if (known(id) && !snapshot.busy && transport.capture()?.current()) { draftEdits.set(id, (draftEdits.get(id) ?? 0) + 1); publish({ drafts: { ...snapshot.drafts, [id]: text }, error: null, detail: '', notice: null }); } },
    load: () => operation('load', 'settings.magicPrompts.page.toast.loadFailed', read),
    async save(id: string) {
      if (!snapshot.ready || !known(id) || snapshot.busy || !transport.capture()?.current()) return;
      const text = value(id);
      if (id.endsWith('.visible') && !text.trim()) { publish({ error: 'settings.magicPrompts.page.toast.visiblePromptRequired', detail: '' }); return; }
      const reset = text === nativeMagicDefaults[id];
      await mutate(id, 'save', reset ? null : text, 'settings.magicPrompts.page.toast.saveFailed', 'settings.magicPrompts.page.toast.saved', `/api/magic-prompts/${encodeURIComponent(id)}`, reset ? 'DELETE' : 'PUT', reset ? undefined : { text });
    },
    reset: (id: string) => snapshot.ready && known(id) ? mutate(id, 'reset', null, 'settings.magicPrompts.page.toast.resetFailed', 'settings.magicPrompts.page.toast.resetSuccess', `/api/magic-prompts/${encodeURIComponent(id)}`, 'DELETE', undefined, () => ({ ...snapshot.drafts, [id]: nativeMagicDefaults[id] })) : Promise.resolve(),
    resetAll: () => snapshot.ready ? mutate('all', 'all', null, 'settings.magicPrompts.page.toast.resetAllFailed', 'settings.magicPrompts.page.toast.resetAllSuccess', '/api/magic-prompts', 'DELETE', undefined, () => ({})) : Promise.resolve(),
  };
}
