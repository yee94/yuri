import { createProjectIdFromPath } from '../ui/src/lib/projectId';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { Row } from './model';
import { createSettingsLaneOwner, settingsObject, settingsRows, type SettingsRequest, type SettingsRequestLane } from './settings-protocol';

export type ProjectSettingsRef = { id: string; path: string };
export type ProjectSettingsSection = 'actions' | 'setup';
export const projectSettingsActionIcons = [
  { key: 'play', Icon: 'play' }, { key: 'build', Icon: 'hammer' }, { key: 'lint', Icon: 'checkbox-circle' }, { key: 'terminal', Icon: 'terminal-box' }, { key: 'tools', Icon: 'tools' }, { key: 'bug', Icon: 'bug' },
  { key: 'flask', Icon: 'flask' }, { key: 'rocket', Icon: 'rocket' }, { key: 'code', Icon: 'code' }, { key: 'server', Icon: 'server' }, { key: 'branch', Icon: 'git-branch' }, { key: 'search', Icon: 'search' },
  { key: 'settings', Icon: 'settings-3' }, { key: 'brain', Icon: 'brain-ai-3' }, { key: 'stack', Icon: 'stack' }, { key: 'robot', Icon: 'robot-2' }, { key: 'command', Icon: 'command' }, { key: 'file', Icon: 'file-text' },
] as const;
export type ProjectSettingsAction = Row & { id: string; name: string; command: string; icon?: string | null; autoOpenUrl?: boolean; openUrl?: string };
export type ProjectSettingsDraft = { actions: ProjectSettingsAction[]; commands: string[]; wait: boolean };
export type ProjectSettingsSnapshot = ProjectSettingsDraft & { commandIDs: string[]; ready: Record<ProjectSettingsSection, boolean>; errors: Record<ProjectSettingsSection, string>; busy: ProjectSettingsSection | 'load' | null; pending: ProjectSettingsSection | null; saved: ProjectSettingsSection | null };

export const emptyProjectSettings = (): ProjectSettingsSnapshot => ({ actions: [], commands: [''], commandIDs: ['setup-command-initial'], wait: false, ready: { actions: false, setup: false }, errors: { actions: '', setup: '' }, busy: null, pending: null, saved: null });
export const projectSettingsSetupEditable = (s: ProjectSettingsSnapshot) => s.ready.setup && s.busy !== 'load';
export const projectSettingsErrorKey = (s: ProjectSettingsSection): I18nKey => s === 'actions' ? 'settings.projects.actions.toast.saveFailed' : 'settings.yuri.worktrees.setup.toast.saveFailed';
export const projectSettingsIdentityMatches = (a: Row, b: Row, keys: readonly string[]) => keys.every(k => (a[k] ?? null) === (b[k] ?? null));
export const projectSettingsActionsValid = (actions: readonly ProjectSettingsAction[]) => actions.every(a => !!a.id.trim() && !!a.name.trim() && !!a.command.trim()) && new Set(actions.map(a => a.id.trim())).size === actions.length;

const normPath = (p: string) => p.trim().replace(/\\/g, '/').replace(/\/+$/, '') || (p.trim() === '/' ? '/' : '');
const sectionValue = (c: Row, s: ProjectSettingsSection) => JSON.stringify((s === 'actions' ? ['projectActions', 'projectActionsPrimaryId'] : ['setup-worktree', 'setup-worktree-wait']).map(k => c[k]));
const draftValue = (d: ProjectSettingsDraft, s: ProjectSettingsSection) => JSON.stringify(s === 'actions' ? d.actions : [d.commands, d.wait]);

export function projectSettingsFile(home: string, project: ProjectSettingsRef): string {
  const root = normPath(project.path), base = normPath(home), id = createProjectIdFromPath(root);
  if (!base || !root || !id) throw new Error('Invalid project configuration scope');
  return `${base === '/' ? '' : base}/.config/yuri/projects/${id}.json`;
}
export function parseProjectSettingsFile(raw: unknown): Row { if (typeof raw !== 'string' || !raw.trim()) throw new Error('Invalid project configuration file'); return settingsObject(JSON.parse(raw)); }
function parseActions(config: Row): ProjectSettingsAction[] {
  if (config.projectActions === undefined) return [];
  const seen = new Set<string>();
  return settingsRows(config.projectActions).map(r => {
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id || seen.has(id) || typeof r.name !== 'string' || !r.name.trim() || typeof r.command !== 'string' || !r.command.trim()) throw new Error('Invalid project actions');
    if ((r.icon !== undefined && r.icon !== null && typeof r.icon !== 'string') || (r.openUrl !== undefined && typeof r.openUrl !== 'string') || (r.autoOpenUrl !== undefined && typeof r.autoOpenUrl !== 'boolean')) throw new Error('Invalid project action fields');
    seen.add(id); return { ...r, id, name: r.name, command: r.command };
  });
}
function parseSetup(config: Row): { commands: string[]; wait: boolean } {
  const raw = config['setup-worktree'];
  if (raw !== undefined && (!Array.isArray(raw) || raw.some(i => typeof i !== 'string'))) throw new Error('Invalid worktree setup commands');
  if (config['setup-worktree-wait'] !== undefined && typeof config['setup-worktree-wait'] !== 'boolean') throw new Error('Invalid worktree setup wait strategy');
  return { commands: (raw as string[] | undefined)?.length ? [...(raw as string[])] : [''], wait: config['setup-worktree-wait'] === true };
}
export function projectSettingsUpdates(draft: ProjectSettingsDraft, section: ProjectSettingsSection): Row {
  if (section === 'setup') return { 'setup-worktree': draft.commands.filter(c => !!c.trim()), 'setup-worktree-wait': draft.wait };
  if (!projectSettingsActionsValid(draft.actions)) throw new Error('Incomplete project action');
  return { projectActions: draft.actions.map(a => { const next: Row = { ...a, id: a.id.trim(), name: a.name.trim().slice(0, 80), command: a.command.trim().slice(0, 4000), icon: typeof a.icon === 'string' ? a.icon.trim() || null : null }; delete next.autoOpenUrl; delete next.openUrl; if (a.autoOpenUrl === true) next.autoOpenUrl = true; if (a.openUrl?.trim()) next.openUrl = a.openUrl.trim().slice(0, 2000); return next; }) };
}

/** Pure injected-transport editor. No engine, filesystem, Host selection, command execution, or timers. */
export function createProjectSettingsEditor(send: SettingsRequest, current: () => boolean, reference: ProjectSettingsRef, changed: (s: ProjectSettingsSnapshot) => void) {
  const project = { ...reference, path: normPath(reference.path) }, transport = createSettingsLaneOwner(send, current);
  const autoSaveSections = new Set<ProjectSettingsSection>(), baseline: Partial<Record<ProjectSettingsSection, Row>> = {}, pristine: Partial<Record<ProjectSettingsSection, string>> = {};
  let snapshot = emptyProjectSettings(), commandSeq = 0, setupRev = 0, pending: { section: ProjectSettingsSection; file: string; expected: Row; acknowledged: boolean; before: Row; setup?: { commands: string[]; commandIDs: string[]; wait: boolean; revision: number } } | null = null;
  const nextID = () => `setup-command-${++commandSeq}`, publish = (patch: Partial<ProjectSettingsSnapshot>, lane = transport.capture()) => { if (lane?.current()) changed(snapshot = { ...snapshot, ...patch }); };
  const dirty = (s: ProjectSettingsSection) => snapshot.ready[s] && draftValue(snapshot, s) !== pristine[s], detail = (e: unknown) => e instanceof Error ? e.message : String(e);

  async function readOptional(path: string, lane: SettingsRequestLane): Promise<Row | null> {
    try { return parseProjectSettingsFile(await lane.request(`/api/fs/read?path=${encodeURIComponent(path)}&directory=${encodeURIComponent(project.path)}`)); }
    catch (e) { if (e && typeof e === 'object' && 'status' in e && e.status === 404) return null; throw e; }
  }
  async function read(lane: SettingsRequestLane) {
    const home = settingsObject(await lane.request('/api/fs/home')).home; if (typeof home !== 'string') throw new Error('Invalid Host home directory');
    const file = projectSettingsFile(home, project), config = await readOptional(file, lane) ?? await readOptional(`${project.path === '/' ? '' : project.path}/.yuri/yuri.json`, lane) ?? {};
    if (!lane.current()) throw new Error('Project configuration scope changed');
    return { file, config };
  }
  function adopt(config: Row, s: ProjectSettingsSection) {
    const setup = s === 'setup' ? parseSetup(config) : null, patch = setup ? { ...setup, commandIDs: setup.commands.map(nextID) } : { actions: parseActions(config) };
    if (s === 'setup') setupRev++;
    baseline[s] = config; pristine[s] = draftValue({ ...snapshot, ...patch }, s);
    publish({ ...patch, ready: { ...snapshot.ready, [s]: true }, errors: { ...snapshot.errors, [s]: '' } });
  }
  async function reconcile(lane: SettingsRequestLane) {
    const cap = pending; if (!cap) return;
    const actual = await readOptional(cap.file, lane); if (!lane.current()) throw new Error('Project configuration scope changed');
    if (actual && sectionValue(actual, cap.section) === sectionValue(cap.expected, cap.section)) {
      if (cap.section === 'setup') {
        if (!cap.setup) throw new Error('Missing submitted setup draft');
        baseline.setup = actual; pristine.setup = draftValue({ actions: [], commands: cap.setup.commands, wait: cap.setup.wait }, 'setup');
        publish({ ...(setupRev === cap.setup.revision ? { commands: cap.setup.commands, commandIDs: cap.setup.commandIDs, wait: parseSetup(actual).wait } : {}), errors: { ...snapshot.errors, setup: '' } });
      } else adopt(actual, cap.section);
      pending = null; publish({ pending: null, saved: dirty(cap.section) ? null : cap.section }); return;
    }
    if (!cap.acknowledged && sectionValue(actual ?? {}, cap.section) === sectionValue(cap.before, cap.section)) { pending = null; publish({ pending: null }); }
    throw new Error('Project configuration read-back does not match the saved draft');
  }
  async function operation(busy: ProjectSettingsSnapshot['busy'], section: ProjectSettingsSection | null, work: (lane: SettingsRequestLane) => Promise<void>) {
    const lane = transport.capture(); if (snapshot.busy || !lane?.current()) return;
    publish({ busy, saved: null, ...(section ? { errors: { ...snapshot.errors, [section]: '' } } : {}) }, lane);
    try { await work(lane); } catch (e) { const msg = detail(e); publish({ errors: section ? { ...snapshot.errors, [section]: msg } : { actions: msg, setup: msg } }, lane); } finally { publish({ busy: null }, lane); }
  }
  function editSetup(patch: Partial<ProjectSettingsDraft>, ids?: string[]) {
    if (!projectSettingsSetupEditable(snapshot) || !transport.capture()?.current()) return;
    const commands = patch.commands ? (patch.commands.length ? [...patch.commands] : ['']) : snapshot.commands, wait = patch.wait ?? snapshot.wait;
    const commandIDs = ids ?? (commands.length === snapshot.commands.length ? snapshot.commandIDs : commands.map((_, i) => snapshot.commandIDs[i] ?? nextID()));
    if (wait === snapshot.wait && commands.length === snapshot.commands.length && commands.every((v, i) => v === snapshot.commands[i]) && commandIDs.every((id, i) => id === snapshot.commandIDs[i])) return;
    setupRev++; autoSaveSections.add('setup');
    publish({ commands, commandIDs, wait, saved: null, errors: { ...snapshot.errors, setup: snapshot.pending ? snapshot.errors.setup : '' } });
  }
  return {
    snapshot: () => snapshot, dirty, autoSaveAllowed: (s: ProjectSettingsSection) => autoSaveSections.has(s),
    replaceLane(next: SettingsRequestLane | null) { transport.replaceLane(next); autoSaveSections.clear(); changed(snapshot = { ...snapshot, busy: null }); },
    resume: () => operation('load', null, async lane => { if (pending) return reconcile(lane); if (dirty('actions') || dirty('setup')) return; const { config } = await read(lane); if (lane.current()) for (const s of ['actions', 'setup'] as const) adopt(config, s); }),
    edit(s: ProjectSettingsSection, patch: Partial<ProjectSettingsDraft>) { if (s === 'setup') return editSetup(patch); if (snapshot.ready[s] && !snapshot.busy && !snapshot.pending && transport.capture()?.current()) { autoSaveSections.add(s); publish({ actions: patch.actions ?? snapshot.actions, saved: null, errors: { ...snapshot.errors, [s]: '' } }); } },
    updateCommand(id: string, value: string) { const i = snapshot.commandIDs.indexOf(id); if (i >= 0) editSetup({ commands: snapshot.commands.map((c, p) => p === i ? value : c) }); },
    appendCommand: () => editSetup({ commands: [...snapshot.commands, ''] }, [...snapshot.commandIDs, nextID()]),
    removeCommand(id: string) { const i = snapshot.commandIDs.indexOf(id); if (i < 0) return; const c = snapshot.commands.filter((_, p) => p !== i), ids = snapshot.commandIDs.filter((_, p) => p !== i); editSetup({ commands: c.length ? c : [''] }, c.length ? ids : [nextID()]); },
    load: () => (snapshot.pending || dirty('actions') || dirty('setup')) ? Promise.resolve() : operation('load', null, async lane => { const { config } = await read(lane); if (!lane.current()) return; for (const s of ['actions', 'setup'] as const) try { adopt(config, s); } catch (e) { publish({ errors: { ...snapshot.errors, [s]: detail(e) } }); } }),
    reload: (s: ProjectSettingsSection) => (snapshot.pending && snapshot.pending !== s) ? Promise.resolve() : operation('load', s, async lane => { const { config } = await read(lane); if (!lane.current()) return; adopt(config, s); if (pending?.section === s) { pending = null; publish({ pending: null }); } }),
    save: (s: ProjectSettingsSection) => (!snapshot.ready[s] || (snapshot.pending && snapshot.pending !== s) || (!snapshot.pending && !dirty(s))) ? Promise.resolve() : operation(s, s, async lane => {
      if (pending) return reconcile(lane);
      const setup = s === 'setup' ? { commands: [...snapshot.commands], commandIDs: snapshot.commandIDs, wait: snapshot.wait, revision: setupRev } : undefined, updates = projectSettingsUpdates(snapshot, s), fresh = await read(lane);
      if (!lane.current()) return;
      if (sectionValue(fresh.config, s) !== sectionValue(baseline[s] ?? {}, s)) throw new Error('Project configuration changed since loading; keep this draft and reload before replacing it');
      const expected: Row = { ...fresh.config, ...updates, projectPath: project.path }; if (s === 'actions') delete expected.projectActionsPrimaryId;
      pending = { section: s, file: fresh.file, expected, acknowledged: false, before: fresh.config, setup }; publish({ pending: s });
      try {
        const res = settingsObject(await lane.request(`/api/fs/write?directory=${encodeURIComponent(project.path)}`, 'POST', { path: fresh.file, content: JSON.stringify(expected, null, 2) }));
        if (!lane.current()) return;
        if (res.success !== true) { pending = null; publish({ pending: null }); throw new Error('Project configuration write was rejected'); }
        pending.acknowledged = true;
      } catch (e) { if (lane.current() && e && typeof e === 'object' && 'status' in e) { pending = null; publish({ pending: null }, lane); } throw e; }
      await reconcile(lane);
    }),
  };
}
