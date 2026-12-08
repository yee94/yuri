import { createGuiPluginPreview, type GuiPluginPreviewJson, type GuiPluginPreviewHost, type GuiPluginDocumentIntent, type GuiPluginPreviewState, type GuiWorkStatusWireInput } from './gui-plugin-preview';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';

type GuiClient = { plugin: { list(input: undefined, options: { signal: AbortSignal }): Promise<unknown>; gui(input: { id: string }, options: { signal: AbortSignal }): Promise<unknown> } };
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const json = (v: unknown): v is GuiPluginPreviewJson => v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (Array.isArray(v) && v.every(json)) || (record(v) && Object.values(v).every(json));
const guiResponseData = (v: unknown): unknown => (record(v) && record(v.location) && Object.hasOwn(v, 'data') ? v.data : v);

/** Browser-only content entry. Bundle separately, never import into QuickJS/App.
 * The composition root must supply real captured SDK/files/storage adapters;
 * missing adapters are an integration gap, not a static preview fallback. */
export function createGuiPluginBrowser(input: {
  /** Construct with the real GuiPluginHost({ narrow: true, ...capturedAdapters }).
   * The native/QuickJS graph must never import that browser implementation. */
  host: GuiPluginPreviewHost; scope: RuntimeScope; appearance: { locale: string; mode: 'light' | 'dark' };
  /** Called once with the immutable admission scope, never at send time. */
  captureClient(expectedHost: RuntimeScope): GuiClient;
  intent: GuiPluginDocumentIntent; networkReady?: boolean; content: HTMLElement; actions: HTMLElement;
  desktopCatalog?: boolean;
  initialWorkStatus?: GuiWorkStatusWireInput;
  enabled(id: string): boolean; isCurrent(expectedHost: RuntimeScope): boolean; changed(state: GuiPluginPreviewState): void;
}) {
  const expectedHost = runtimeScopeFrom(input.scope);
  if (!expectedHost) throw new Error('scope_required');
  if (!input.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
  const client = input.captureClient(expectedHost);
  const isNarrow = () => input.intent.kind !== 'work-status' && !(typeof window !== 'undefined' && typeof Reflect.get(window, 'nsh') === 'object' && Reflect.get(window, 'nsh') !== null && window.innerWidth >= 768);
  input.host.setAppearance({ ...input.appearance, narrow: isNarrow() });
  const preview = createGuiPluginPreview({
    ...input, scope: expectedHost,
    list: async signal => guiResponseData(await client.plugin.list(undefined, { signal })),
    bundle: async (id, signal) => {
      const b = guiResponseData(await client.plugin.gui({ id }, { signal }));
      if (!record(b) || typeof b.code !== 'string' || typeof b.revision !== 'string' || !record(b.options) || !Object.values(b.options).every(json)) throw new Error('GUI_PLUGIN_INVALID_BUNDLE');
      return { code: b.code, revision: b.revision, options: b.options as Record<string, GuiPluginPreviewJson> };
    },
  });
  const close = () => { window.removeEventListener('pagehide', close); preview.close(); };
  window.addEventListener('pagehide', close, { once: true });
  return { ...preview, close };
}
