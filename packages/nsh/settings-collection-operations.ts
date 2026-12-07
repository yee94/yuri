import type { Row } from './model';
import { createSettingsLaneOwner, scopedSettingsPath, settingsObject, type SettingsRequest, type SettingsRequestLane } from './settings-protocol';
import { nativeCollectionDraft } from './settings-collections-core';
import { collectionValuesEqual } from './settings-collection-value';

export function collectionCopyName(name: string, rows: readonly Row[]) {
  const names = new Set(rows.map(row => row.name));
  let next = `${name}-copy`, index = 1;
  while (names.has(next)) next = `${name}-copy-${++index}`;
  return next;
}

export function mergeCollectionEnv(source: Row, input: string): Row {
  const result = { ...source };
  let count = 0;
  for (const line of input.split('\n')) {
    const trimmed = line.trim(), index = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || index < 1) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (key) { Object.defineProperty(result, key, { value, configurable: true, enumerable: true, writable: true }); count++; }
  }
  if (!count) throw new Error('No KEY=VALUE pairs');
  return result;
}

export function renameCollectionKey(source: Row, key: string, nextKey: string): Row {
  const next = nextKey.trim();
  if (!next || (next !== key && Object.hasOwn(source, next))) throw new Error('Invalid or duplicate key');
  return Object.fromEntries(Object.entries(source).map(([name, value]) => [name === key ? next : name, value]));
}

export type CollectionRenamePlan = Readonly<{
  domain: 'agents' | 'commands' | 'skills.installed'; name: string; nextName: string;
  scope: string; directory?: string; config: Row;
}>;
type Phase = 'draft' | 'create-unknown' | 'created' | 'delete-unknown' | 'done';

/** One captured operation. An uncertain response admits reads only on the next explicit action. */
export function createCollectionRename(plan: CollectionRenamePlan, send: SettingsRequest, current: () => boolean) {
  const transport = createSettingsLaneOwner(send, current);
  let phase: Phase = 'draft', busy = false;
  const domain = plan.domain === 'skills.installed' ? 'skills' : plan.domain;
  const path = (name: string) => scopedSettingsPath(`/api/config/${domain}/${encodeURIComponent(name)}`, plan.directory);
  const agentConfig = (name: string) => scopedSettingsPath(`/api/config/agents/${encodeURIComponent(name)}/config`, plan.directory);
  const accepted = (value: unknown) => { if (value != null && value !== true) settingsObject(value); };
  const exists = async (name: string, lane: SettingsRequestLane) => {
    const check = () => { if (!lane.current()) throw new Error('Runtime changed'); };
    try {
      const value = await lane.request(domain === 'agents' ? agentConfig(name) : path(name), 'GET');
      check(); const body = settingsObject(value);
      return body.source === 'none' || body.isBuiltIn === true ? null : body;
    } catch (error) { check(); if (error && typeof error === 'object' && 'status' in error && error.status === 404) return null; throw error; }
  };
  async function advance() {
    const lane = transport.capture();
    if (!lane?.current()) throw new Error('Runtime changed');
    if (busy) throw new Error('Rename pending');
    if (phase === 'done') return;
    const check = () => { if (!lane.current()) throw new Error('Runtime changed'); };
    busy = true;
    try {
      if (phase === 'create-unknown') {
        const found = domain === 'agents' ? settingsObject(await lane.request(agentConfig(plan.nextName), 'GET')) : await exists(plan.nextName, lane);
        check();
        if (!found || found.source === 'none' || domain === 'agents' && found.scope !== plan.scope) throw new Error('Created definition is not confirmed');
        const config = domain === 'agents' ? settingsObject(found.config) : (await nativeCollectionDraft(lane.request, plan.domain, { name: plan.nextName }, plan.directory)).config;
        check();
        if (!collectionValuesEqual(config, domain === 'skills' ? { ...plan.config, name: plan.nextName } : plan.config)) throw new Error('Created definition differs; inspect before continuing');
        phase = 'created'; return;
      }
      if (phase === 'delete-unknown') { phase = await exists(plan.name, lane) ? 'created' : 'done'; check(); return; }
      if (phase === 'draft') {
        if (!plan.nextName.trim() || plan.nextName === plan.name) throw new Error('New name required');
        phase = 'create-unknown';
        accepted(await lane.request(path(plan.nextName), 'POST', { ...plan.config, ...(domain === 'skills' ? { name: plan.nextName } : {}), scope: plan.scope }));
        check(); phase = 'created';
      }
      const source = await nativeCollectionDraft(lane.request, plan.domain, { name: plan.name }, plan.directory);
      check();
      if (!collectionValuesEqual(source.config, plan.config)) throw new Error('Original definition changed; both definitions retained');
      phase = 'delete-unknown';
      accepted(await lane.request(path(plan.name), 'DELETE', domain === 'agents' ? { scope: plan.scope } : undefined));
      check(); phase = 'done';
    } finally { busy = false; }
  }
  return { advance, phase: () => phase, replaceLane: transport.replaceLane };
}
