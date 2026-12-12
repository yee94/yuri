import { unique } from 'radashi';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { PluginRuntimeInfo } from '../ui/src/lib/opencode/plugin-runtime-types';
import { configEntryRuntimeTarget, findRuntimeMatches, pluginFileRuntimeTarget, resolveEffectivePluginVersion, resolveLoadState, resolveUpdateFlag, type PluginRuntimeTarget } from '../ui/src/components/sections/plugins/pluginLoadState';
import { splitPluginSpec } from '../ui/src/components/sections/plugins/pluginPresentation';
import type { Row } from './model';
import { scopedSettingsPath, settingsObject, settingsRows, type SettingsRequest } from './settings-protocol';

export { findRuntimeMatches, resolveEffectivePluginVersion, resolveLoadState, resolveUpdateFlag, splitPluginSpec };
export type { PluginRuntimeInfo };
const nativePluginLocation = (path: string, directory?: string) => directory?.trim() ? `${path}?location%5Bdirectory%5D=${encodeURIComponent(directory.trim())}` : path;
export const nativePluginTarget = (item: Row): PluginRuntimeTarget | null =>
  item.file ? pluginFileRuntimeTarget(typeof item.absolutePath === 'string' ? item.absolutePath : undefined)
    : configEntryRuntimeTarget(String(item.spec || ''), typeof item.sourcePath === 'string' ? item.sourcePath : undefined);

/** Validate the installed generated client's PluginInfo shape, then use Web's pure matching. */
export function nativePluginInventory(payload: unknown): PluginRuntimeInfo[] {
  return settingsRows(settingsObject(payload).data).map(item => {
    const source = settingsObject(item.source), state = settingsObject(item.state);
    const mapped: PluginRuntimeInfo['source'] = source.type === 'package' && typeof source.target === 'string' && (source.version == null || typeof source.version === 'string')
      ? { kind: 'package', target: source.target, version: source.version as string | null ?? null, outdated: source.outdated === true, updating: source.updating === true }
      : source.type === 'local' && typeof source.path === 'string' ? { kind: 'local', path: source.path }
      : source.type === 'builtin' || source.type === 'sdk' ? { kind: 'builtin' } : (() => { throw new Error('Invalid plugin source'); })();
    if (state.status === 'active') return { source: mapped, state: { kind: 'active' } };
    if (state.status === 'failed' && typeof state.error === 'string' && (state.ref == null || typeof state.ref === 'string')) return { source: mapped, state: { kind: 'failed', error: state.error, ref: state.ref as string | null ?? null } };
    throw new Error('Invalid plugin state');
  });
}

export const readNativePluginInventory = async (send: SettingsRequest, directory?: string, check = false) =>
  nativePluginInventory(await send(nativePluginLocation(check ? '/api/plugin/check' : '/api/plugin', directory), check ? 'POST' : 'GET', check ? {} : undefined));

export async function reloadNativePlugins(send: SettingsRequest, current: () => boolean) {
  if (!current()) throw new Error('Runtime changed');
  const result = await send('/api/location/reload', 'POST');
  if (!current()) throw new Error('Runtime changed');
  if (result != null && result !== true) settingsObject(result);
}

export async function readNativePluginRegistry(send: SettingsRequest, spec: string, directory?: string, refresh = false): Promise<Row | null> {
  const payload = settingsObject(await send(scopedSettingsPath(`/api/config/plugins/registry?specs=${encodeURIComponent(spec)}${refresh ? '&refresh=true' : ''}`, directory)));
  return settingsRows(payload.results).find(item => item.spec === spec) || null;
}

export async function readNativePluginRegistries(send: SettingsRequest, specs: readonly string[], directory?: string, refresh = false): Promise<Record<string, Row>> {
  const deduped = unique(specs.map(s => s.trim()).filter(Boolean));
  if (!deduped.length) return {};
  const result: Record<string, Row> = {}, chunks: string[][] = [];
  let batch: string[] = [], length = 0;
  for (const spec of deduped) {
    const encoded = encodeURIComponent(spec), nextLength = batch.length ? length + 1 + encoded.length : encoded.length;
    if (batch.length && nextLength > 1500) { chunks.push(batch); batch = [spec]; length = encoded.length; }
    else { batch.push(spec); length = nextLength; }
  }
  if (batch.length) chunks.push(batch);
  for (const chunk of chunks) {
    const payload = settingsObject(await send(scopedSettingsPath(`/api/config/plugins/registry?specs=${chunk.map(encodeURIComponent).join(',')}${refresh ? '&refresh=true' : ''}`, directory)));
    for (const item of settingsRows(payload.results)) if (typeof item.spec === 'string') result[item.spec] = item;
  }
  return result;
}

export const nativePluginRewrite = (registry: Row | null): string | null =>
  registry?.kind === 'npm-ok' && registry.hasUpdate === true && typeof registry.name === 'string' && typeof registry.latestVersion === 'string' && registry.latestVersion ? `${registry.name}@${registry.latestVersion}` : null;

const WARNING_TONES: Record<string, 'muted' | 'warning' | 'error'> = {
  'npm-network': 'muted', 'path-unreadable': 'warning', 'npm-missing-version': 'warning',
  'npm-missing-package': 'error', 'npm-malformed': 'error', 'path-missing': 'error',
};
export const PLUGIN_WARNING_KEYS: Record<string, I18nKey> = {
  'npm-network': 'settings.plugins.registry.badge.network.tooltip',
  'npm-missing-version': 'settings.plugins.registry.banner.invalid.missingVersion',
  'npm-missing-package': 'settings.plugins.registry.banner.invalid.missingPackage',
  'npm-malformed': 'settings.plugins.registry.banner.invalid.malformed',
  'path-missing': 'settings.plugins.registry.banner.invalid.pathMissing',
  'path-unreadable': 'settings.plugins.registry.banner.invalid.pathUnreadable',
};
export const nativePluginRegistryWarning = (registry: Row | null) => {
  const kind = typeof registry?.kind === 'string' ? registry.kind : '';
  return WARNING_TONES[kind] ? { tone: WARNING_TONES[kind], kind } : null;
};

/** Shared pure plugin presentation view-model used by both plugin list and detail views. */
export function pluginItemInfo(item: Row, inventory: PluginRuntimeInfo[] | null, registry: Row | null) {
  const isFile = !!item.file, target = nativePluginTarget(item), isPackage = target?.kind === 'package';
  const spec = isFile
    ? { name: String(item.fileName || item.filename || item.id || ''), version: null }
    : splitPluginSpec(String(item.spec || ''), item.parsedKind === 'npm' || isPackage);
  const matches = target && inventory ? findRuntimeMatches(target, inventory) : [];
  const load = resolveLoadState(matches), update = resolveUpdateFlag(matches);
  const version = inventory ? resolveEffectivePluginVersion(matches) : null;
  const scopeKey: I18nKey = item.scope === 'project'
    ? (isFile ? 'settings.plugins.sidebar.group.projectFiles' : 'settings.plugins.sidebar.group.projectEntries')
    : (isFile ? 'settings.plugins.sidebar.group.userFiles' : 'settings.plugins.sidebar.group.userEntries');
  const icon = isFile ? 'file-text' as const : isPackage ? 'plug' as const : 'folder' as const;
  const registryIcon = isPackage && typeof registry?.icon === 'string' ? registry.icon : '';
  const imageSource = /^(https:\/\/|data:image\/)/i.test(registryIcon) ? registryIcon : undefined;
  return { isFile, target, isPackage, spec, matches, load, update, version, registryWarning: nativePluginRegistryWarning(registry), rewrite: nativePluginRewrite(registry), scopeKey, icon, imageSource };
}

/** A registry-selected new version rewrites only spec; mutable targets use plugin.update. */
export async function updateNativePlugin(send: SettingsRequest, target: PluginRuntimeTarget, entryID: string, registry: Row | null, directory: string | undefined, current: () => boolean): Promise<{ warning?: string }> {
  if (!current() || target.kind !== 'package' || !target.target.trim()) throw new Error('Plugin package target required');
  const spec = registry?.spec === target.target ? nativePluginRewrite(registry) : null;
  const result = spec && entryID
    ? await send(scopedSettingsPath(`/api/config/plugins/entry/${encodeURIComponent(entryID)}`, directory), 'PATCH', { spec })
    : await send(nativePluginLocation('/api/plugin/update', directory), 'POST', { targets: [target.target] });
  if (!current()) throw new Error('Runtime changed');
  if (result != null && result !== true) {
    const body = settingsObject(result);
    if (body.reloadFailed) return { warning: String(body.warning || body.message || 'Plugin reload failed after update') };
  }
  return {};
}
