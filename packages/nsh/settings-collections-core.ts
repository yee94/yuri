import { catalogModelSelection, readStoredSystem } from '../ui/src/components/sections/agents/agentSaveConfig';
import { parseImportedMcpSnippet } from '../ui/src/components/sections/mcp/mcpImport';
import { toPermissionRuleset } from '../ui/src/sync/permission-rules';
import type { Row } from './model';
import { asRecord, scopedSettingsPath, settingsObject, settingsRows, type SettingsRequest } from './settings-protocol';
import { collectionMarkdownDefinition, readCollectionDefinitionFile } from './settings-collection-source';
import { collectionJSONCEntry, type CollectionJSONCSource } from './settings-collection-jsonc';

const optStr = (value: unknown) => typeof value === 'string' ? value : undefined;

/** Catalog identity is authoritative; the separate config owns editable prompt text. */
export async function nativeAgentEditor(send: SettingsRequest, item: Row, directory?: string): Promise<Row> {
  const detail = settingsObject(await send(scopedSettingsPath(`/api/config/agents/${encodeURIComponent(String(item.name))}/config`, directory)));
  const config = detail.config == null ? undefined : settingsObject(detail.config);
  // The stored model is what this editor writes; the catalog lags until the runtime reloads config.
  const stored = optStr(config?.model)?.trim(), storedVariant = optStr(config?.variant);
  const storedModel = stored && (stored.includes('#') || !storedVariant ? stored : `${stored}#${storedVariant}`);
  const rawModel = storedModel || (item.model ?? config?.model), sel = asRecord(rawModel);
  const model = typeof rawModel === 'string' ? rawModel : catalogModelSelection({
    model: { providerID: optStr(sel.providerID), modelID: optStr(sel.modelID), id: optStr(sel.id), variant: optStr(sel.variant) },
    variant: optStr(item.variant ?? config?.variant),
  });
  return { ...item, scope: detail.scope || item.scope || 'user', isBuiltIn: detail.source === 'none', model, system: readStoredSystem(config) ?? '', steps: item.steps ?? config?.steps, hidden: item.hidden ?? config?.hidden, permissions: toPermissionRuleset(item.permissions ?? item.permission ?? config?.permissions ?? config?.permission) };
}

/** Reverted edits disappear too; catalog-only fields are never a patch. */
export const nativeCollectionChanges = (draft: Row, initial: Row, touched: Row): Row =>
  Object.fromEntries(Object.keys(touched).filter(key => JSON.stringify(draft[key]) !== JSON.stringify(initial[key])).map(key => [key, draft[key]]));

export const nativeAgentPatch = (changes: Row): Row =>
  Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, ['model', 'system', 'description'].includes(key) && typeof value === 'string' ? value.trim() || null : value]));

/** Capture stored definitions before opening a local copy/rename draft. No write occurs here. */
export async function nativeCollectionDraft(send: SettingsRequest, domain: 'agents' | 'commands' | 'skills.installed', item: Row, directory?: string): Promise<{ editor: Row; config: Row; jsonc?: CollectionJSONCSource }> {
  const name = String(item.name), encoded = encodeURIComponent(name);
  if (domain === 'agents') {
    const detail = settingsObject(await send(scopedSettingsPath(`/api/config/agents/${encoded}/config`, directory)));
    return { editor: { ...(await nativeAgentEditor(async () => detail, item, directory)), isBuiltIn: detail.source === 'none' }, config: { ...settingsObject(detail.config) } };
  }
  if (domain === 'commands') {
    const detail = settingsObject(await send(scopedSettingsPath(`/api/config/commands/${encoded}`, directory)));
    const sources = settingsObject(detail.sources), md = settingsObject(sources.md), json = settingsObject(sources.json);
    let config: Row = {}, jsonc: CollectionJSONCSource | undefined;
    if (json.exists === true && typeof json.path === 'string') {
      const entry = collectionJSONCEntry(await readCollectionDefinitionFile(send, json.path, directory), 'command', name);
      config = entry.value;
      jsonc = { path: json.path, scope: String(json.scope), name, section: 'command', raw: `{"command": {${entry.leading}${JSON.stringify(name)}: ${entry.raw}}}`, directory };
    }
    if (md.exists === true && typeof md.path === 'string') config = { ...config, ...collectionMarkdownDefinition(await readCollectionDefinitionFile(send, md.path, directory), 'template') };
    if (!md.exists && !json.exists) { const { name: _n, id: _i, source: _s, scope: _sc, ...catalog } = item; config = catalog; }
    return { editor: { ...item, ...config, scope: detail.scope || item.scope || 'user', isBuiltIn: detail.isBuiltIn === true }, config, jsonc };
  }
  const detail = settingsObject(await send(scopedSettingsPath(`/api/config/skills/${encoded}`, directory)));
  const source = settingsObject(settingsObject(detail.sources).md);
  const supportingFiles = await Promise.all(settingsRows(source.supportingFiles || []).map(async file => {
    const path = String(file.path), body = settingsObject(await send(scopedSettingsPath(`/api/config/skills/${encoded}/files/${encodeURIComponent(path)}`, directory)));
    if (typeof body.content !== 'string') throw new Error('Invalid skill file');
    return { path, content: body.content };
  }));
  const def = typeof source.path === 'string' && source.path !== '<built-in>'
    ? collectionMarkdownDefinition(await readCollectionDefinitionFile(send, source.path, directory), 'instructions')
    : { description: source.description ?? item.description, instructions: source.instructions };
  const config = { ...def, source: item.source, supportingFiles };
  return { editor: { ...item, ...config }, config };
}

/** Same parser and transport clearing as Web; this function never performs I/O. */
export function nativeMcpImport(source: string, currentName: string, create: boolean): { ok: true; name: string; fields: Row } | { ok: false; error: string } {
  const parsed = parseImportedMcpSnippet(source, { fallbackName: currentName });
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const remote = parsed.type === 'remote';
  const oauth = remote && parsed.oauthEnabled ? Object.fromEntries([
    ['clientId', parsed.oauthClientId], ['clientSecret', parsed.oauthClientSecret], ['scope', parsed.oauthScope], ['redirectUri', parsed.oauthRedirectUri],
  ].filter(([, value]) => value)) : false;
  return { ok: true, name: create && parsed.name ? parsed.name : currentName, fields: {
    type: parsed.type, command: remote ? [] : parsed.command, url: remote ? parsed.url : '',
    environment: Object.fromEntries(parsed.environment.map(pair => [pair.key, pair.value])),
    headers: remote ? Object.fromEntries(parsed.headers.map(pair => [pair.key, pair.value])) : {},
    oauth, timeout: remote && parsed.timeout ? Number(parsed.timeout) : null, enabled: parsed.enabled,
  } };
}

const PLUGIN_FILENAME_PATTERN = /^[a-z0-9][a-z0-9-_.]*\.(js|ts|mjs|cjs)$/;
export const nativePluginFileNameValid = (value: string): boolean => PLUGIN_FILENAME_PATTERN.test(value.trim());
export function parseNativePluginOptions(raw: string): { ok: true; value?: Row } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ok: true, value: parsed as Row } : { ok: false };
  } catch { return { ok: false }; }
}
export const stringifyNativePluginOptions = (options: unknown): string =>
  options && typeof options === 'object' && !Array.isArray(options) && Object.keys(options).length ? JSON.stringify(options, null, 2) : '';
