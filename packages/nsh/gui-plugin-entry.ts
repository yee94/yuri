import { captureGuiPluginFactory } from './gui-plugin-factory';
import { createGuiPluginComposition } from './gui-plugin-composition';
import { createGuiPluginChannel, type GuiPluginReplyPort } from './gui-plugin-channel';
import { createGuiPluginStorage } from './gui-plugin-storage';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import { readGuiPluginDocumentIntent } from './gui-plugin-preview';
import { createGuiPluginDevice } from './gui-plugin-browser/device';
import { installGuiPluginResourceURLs } from './gui-plugin-browser/resource-urls';
import { iconSpriteData } from '../ui/src/components/icon/sprite';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** Same Lucide sprite as native header icons; size and stroke come from the toolbar CSS. */
const toolbarIcon = (artwork: string) => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">${artwork}</svg>`;
const text = (value: unknown): string => { if (typeof value !== 'string' || !value) throw new Error('GUI_INVALID_BOOTSTRAP'); return value; };

/** The emitted IIFE exports this entry for the native document and synthetic
 * bundle fixture. It never discovers/installs a plugin or loads the main Web UI. */
export async function startGuiPluginPreview(input: {
  window: Window;
  port: GuiPluginReplyPort;
  storagePrompt(prompt: string, request: string): string | null;
}) {
  const bootstrap = await input.port.postMessage({ name: 'bootstrap' });
  if (!record(bootstrap) || !record(bootstrap.intent) || !record(bootstrap.labels)
    || Object.keys(bootstrap).some(key => !['intent', 'labels', 'runtimeKey', 'themeCSS', 'locale', 'preferenceKey', 'mode', 'network'].includes(key))
    || Object.keys(bootstrap.labels).some(key => !['loading', 'failed', 'retry', 'source', 'preview', 'close'].includes(key))) throw new Error('GUI_INVALID_BOOTSTRAP');
  const { expectedHost, owner, ...rawIntent } = bootstrap.intent;
  const scope = runtimeScopeFrom(expectedHost);
  if (!scope || (Object.hasOwn(bootstrap.intent, 'owner') || Object.hasOwn(rawIntent, 'kind'))
    && (typeof owner !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(owner))) throw new Error('GUI_INVALID_BOOTSTRAP');
  const intent = readGuiPluginDocumentIntent(rawIntent);
  const network = bootstrap.network;
  if (Object.hasOwn(bootstrap, 'network') && (!record(network) || Object.keys(network).some(key => key !== 'ready' && key !== 'mode')
    || !Object.hasOwn(network, 'ready') || typeof network.ready !== 'boolean'
    || (Object.hasOwn(network, 'mode') && (network.mode !== 'direct' || !network.ready)))) throw new Error('GUI_INVALID_BOOTSTRAP');
  const networkReady = record(network) && network.ready === true;
  const runtimeKey = text(bootstrap.runtimeKey), themeCSS = text(bootstrap.themeCSS), locale = text(bootstrap.locale), preferenceKey = text(bootstrap.preferenceKey);
  const mode = bootstrap.mode;
  if (mode !== 'light' && mode !== 'dark') throw new Error('GUI_INVALID_BOOTSTRAP');
  const labels = { loading: text(bootstrap.labels.loading), failed: text(bootstrap.labels.failed), retry: text(bootstrap.labels.retry), source: text(bootstrap.labels.source), preview: text(bootstrap.labels.preview) };
  const origin = input.window.location.protocol + '//' + input.window.location.host;
  const document = input.window.document;
  const root = document.getElementById('gui-plugin-root');
  if (!root || root.childNodes.length) throw new Error('GUI_INVALID_CONTAINER');
  let current = true;
  const isCurrent = (expected: RuntimeScope) => current && expected.hostID === scope.hostID && expected.lease === scope.lease;
  const channel = createGuiPluginChannel({ scope, port: input.port, isCurrent });
  const device = createGuiPluginDevice({ scope, window: input.window, port: input.port, isCurrent: () => current, prompt: input.storagePrompt });
  const file = 'path' in intent ? intent : undefined;
  const path = file?.path ?? (intent.directory === undefined ? undefined : intent.directory.replace(/\/$/, '') + '/');
  const resources = installGuiPluginResourceURLs({ window: input.window, directory: intent.directory, path, networkReady,
    directNetwork: record(network) && network.mode === 'direct' });
  const storage = createGuiPluginStorage({ scope, isCurrent, transact(expectedHost, operation) {
    const value = input.storagePrompt('yuri.gui.storage.v1', JSON.stringify({ expectedHost, operation }));
    if (value === null) throw new Error('GUI_STORAGE_UNAVAILABLE');
    const response: unknown = JSON.parse(value);
    if (!record(response) || response.ok !== true || !Object.hasOwn(response, 'value')) throw new Error('GUI_STORAGE_WRITE_FAILED');
    return response.value;
  } });
  const toolbar = document.createElement('header'), actions = document.createElement('div');
  const content = document.createElement('section'), source = document.createElement('pre'), status = document.createElement('p');
  const retry = document.createElement('button'), toggle = document.createElement('button');
  toolbar.className = 'gui-toolbar'; content.className = 'gui-content'; source.className = 'gui-source';
  actions.className = 'gui-actions'; status.className = 'gui-status'; status.setAttribute('role', 'status');
  retry.textContent = labels.retry;
  source.hidden = true; retry.hidden = true;
  if (file) {
    const title = document.createElement('span');
    title.className = 'gui-title';
    toggle.type = 'button'; toggle.className = 'gui-mode-toggle';
    setModeAction(false);
    toolbar.append(title, actions, toggle, retry);
    if (Object.hasOwn(bootstrap.labels, 'close')) {
      title.textContent = file.path.split(/[\\/]/).at(-1) ?? file.path;
      const closeButton = document.createElement('button');
      closeButton.type = 'button'; closeButton.className = 'gui-close';
      closeButton.setAttribute('aria-label', text(bootstrap.labels.close));
      closeButton.innerHTML = toolbarIcon(iconSpriteData.close);
      closeButton.onclick = () => { void channel.state('closed').catch(close); };
      toolbar.append(closeButton);
    }
    root.append(toolbar, status, source, content);
  }
  else if (intent.kind === 'page') root.append(content);
  let factory: ReturnType<typeof captureGuiPluginFactory> | undefined;
  let sourceMode = false, revision = 0;
  let composition: ReturnType<typeof createGuiPluginComposition> | undefined;
  try {
    composition = createGuiPluginComposition({ scope, origin, sender: channel.sender, intent, networkReady, content, actions,
      changed(state) {
        if (intent.kind === 'catalog') return;
        status.textContent = state.phase !== 'loading' && (state.failure || state.phase === 'error' || state.phase === 'unmatched') ? labels.failed : '';
        retry.hidden = !state.failure && state.phase !== 'error' && state.phase !== 'unmatched';
        const phase = state.refreshing && (state.phase === 'error' || state.phase === 'unmatched') ? 'loading' : state.phase;
        void channel.state(phase).catch(() => { close(); });
      },
      capture({ expectedHost, fetch, signal }) {
        factory = captureGuiPluginFactory({ expectedHost, origin, runtimeKey, directory: intent.directory, fetch, signal, storage, appearance: { locale, mode }, themeCSS, preferenceKey, networkReady,
          ...(intent.kind === 'page' ? { openPage: key => composition?.selectPage(key) ?? false } : {}), ...device });
        return factory;
      },
    });
  } catch (error) { close(); throw error; }
  const surface = composition;
  function close() {
    if (!current) return;
    current = false; revision++; input.window.removeEventListener('pagehide', close); input.window.removeEventListener('yuri.gui.refresh', revalidated);
    try { composition?.close(); } finally { resources.close(); device.close(); channel.close(); root?.replaceChildren(); }
  }
  function setModeAction(showingSource: boolean) {
    const label = showingSource ? labels.preview : labels.source;
    const artwork = showingSource ? iconSpriteData.eye : iconSpriteData['file-code'];
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.innerHTML = toolbarIcon(artwork);
  }
  retry.onclick = () => { factory?.readPreferences(); void surface.refresh(); };
  if (file) toggle.onclick = () => {
    sourceMode = !sourceMode; const attempt = ++revision;
    surface.source(sourceMode); source.hidden = !sourceMode; content.hidden = sourceMode;
    setModeAction(sourceMode);
    if (!sourceMode) return;
    source.textContent = '';
    void factory?.files.readFile?.(file.path, { directory: file.directory }).then(value => {
      if (current && sourceMode && revision === attempt) source.textContent = value.content;
    }).catch(() => { if (current && sourceMode && revision === attempt) source.textContent = labels.failed; });
  };
  input.window.addEventListener('pagehide', close, { once: true });
  // Native served cached plugin reads and found a newer Host answer; same revisions keep their DOM.
  function revalidated() { if (current) { factory?.readPreferences(); void surface.refresh().catch(() => {}); } }
  input.window.addEventListener('yuri.gui.refresh', revalidated);
  try {
    const catalog = await surface.refresh();
    if (intent.kind === 'catalog') {
      if (!catalog || !current) throw new Error('runtime_host_scope_stale');
      await channel.catalog(catalog);
      close();
    }
  } catch (error) { close(); throw error; }
  return { close, refresh: surface.refresh, setEnabled(id: string, enabled: boolean) {
    if (!current) throw new Error('runtime_host_scope_stale'); factory?.setEnabled(id, enabled); return surface.refresh();
  } };
}

/** Explicit property validation keeps the global registration narrow and typed. */
export function nativeGuiPluginPort(window: Window): GuiPluginReplyPort {
  const webkit: unknown = Reflect.get(window, 'webkit');
  if (!record(webkit) || !record(webkit.messageHandlers) || !record(webkit.messageHandlers.guiPluginPreview)) throw new Error('GUI_NATIVE_PORT_UNAVAILABLE');
  const handler = webkit.messageHandlers.guiPluginPreview;
  if (typeof handler.postMessage !== 'function') throw new Error('GUI_NATIVE_PORT_UNAVAILABLE');
  const postMessage = handler.postMessage;
  return { async postMessage(input) { return await Reflect.apply(postMessage, handler, [input]); } };
}
