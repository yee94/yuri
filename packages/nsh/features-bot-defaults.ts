import { parseModelIdentifier } from '../ui/src/lib/modelIdentifier';
import { mergeConfigDocuments } from '../ui/src/lib/opencode/v2-types';
import { list, record, text, unwrap, type Row } from './model';

export type BotDefaultSelection = { providerID: string; modelID: string; variant?: string };
export type BotDefaultContext = { directory?: string; selection?: BotDefaultSelection; agent?: string };

/** One projection of an actual composer choice; never a history/catalog guess. */
export function createBotCreationContext(generation: () => number) {
  let captured: { generation: number; context: BotDefaultContext } | undefined;
  return {
    update(directory: string, selection?: BotDefaultSelection, agent?: string) {
      captured = directory ? { generation: generation(), context: { directory, ...(agent ? { agent } : {}), ...(selection?.providerID && selection.modelID ? { selection: { ...selection } } : {}) } } : undefined;
    },
    snapshot(): BotDefaultContext | undefined {
      if (!captured || captured.generation !== generation()) return undefined;
      const { directory, selection, agent } = captured.context;
      return { directory, ...(agent ? { agent } : {}), ...(selection ? { selection: { ...selection } } : {}) };
    },
  };
}

/** Same precedence as AssistantsSettingsPage.resolveDefaultAssistantModel. */
export function resolveBotDefaultModel(input: { settings: Row; opencodeDefaultModel?: unknown; current?: BotDefaultSelection; providers: Row[] }): BotDefaultSelection | null {
  const value = input.settings.defaultModel ?? (!input.current?.modelID ? input.opencodeDefaultModel : undefined);
  const parsed = value ? parseModelIdentifier(value) : null;
  if (parsed) {
    return { providerID: parsed.providerId, modelID: parsed.modelId, ...(parsed.variant !== undefined || typeof input.settings.defaultVariant === 'string' ? { variant: parsed.variant ?? text(input.settings.defaultVariant) } : {}) };
  }
  if (input.current?.providerID && input.current.modelID) return { ...input.current };
  // Web's ConfigStore provider models are arrays. Host's sanitized catalog is
  // an insertion-ordered dictionary; adapt that shape without sorting it.
  for (const provider of input.providers) {
    const models = Array.isArray(provider.models) ? provider.models : Object.values(record(provider.models));
    const first = record(models[0]);
    if (text(provider.id) && text(first.id)) return { providerID: text(provider.id), modelID: text(first.id) };
  }
  return null;
}

const bad = (r: Row) => r.ok === false || r.failed === true || r.partial === true;

/** Reads only. Directory/selection must come from the real navigation owner. */
export async function readBotCreationDefaults(send: (path: string) => Promise<unknown>, context: { directory?: string; selection?: BotDefaultSelection } = {}) {
  const dir = context.directory;
  const [settingsVal, configVal, catalogVal, snapshotVal] = await Promise.all([
    send('/api/config/settings/bootstrap'),
    send(`/api/config${dir ? `?location%5Bdirectory%5D=${encodeURIComponent(dir)}` : ''}`),
    send(`/api/config/catalog/providers${dir ? `?directory=${encodeURIComponent(dir)}` : ''}`),
    send('/api/yuri/assistants/snapshot'),
  ]);
  const settings = { ...record(settingsVal) }, configEnv = record(configVal), entries = unwrap(configVal), catalog = record(catalogVal), snapshot = record(snapshotVal);
  const catalogBad = catalog.ok === false || catalog.failed === true || (catalog.partial === true && !list(catalog.providers).some(p => Object.keys(record(p.models)).length > 0));
  if (!settingsVal || typeof settingsVal !== 'object' || Array.isArray(settingsVal) || settings.schemaVersion !== 1 || settings.ok === false || settings.success === false || settings.failed === true
    || bad(configEnv) || !Array.isArray(entries)
    || catalog.schemaVersion !== 1 || !Array.isArray(catalog.providers) || catalogBad
    || !Array.isArray(snapshot.assistants) || bad(snapshot) || snapshot.assistants.some(item => !text(record(item).id))) {
    throw new Error('Invalid assistant defaults');
  }
  // The Web bootstrap parser trims these optional strings (512-char limit).
  // Only the two needed fields are consumed; no browser URL parser is loaded.
  for (const key of ['defaultModel', 'defaultVariant']) {
    if (settings[key] === undefined) continue;
    if (typeof settings[key] !== 'string' || settings[key].trim().length > 512) throw new Error('Invalid assistant defaults');
    settings[key] = settings[key].trim();
  }
  return {
    name: snapshot.assistants.length === 0 ? 'Yuri' : '',
    model: resolveBotDefaultModel({ settings, opencodeDefaultModel: mergeConfigDocuments(entries).model, current: context.selection, providers: list(catalog.providers) }),
  };
}
