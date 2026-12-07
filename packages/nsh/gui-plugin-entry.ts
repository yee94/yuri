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
      closeButton.textContent = '×';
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
    current = false; revision++;
    input.window.removeEventListener('pagehide', close);
    input.window.removeEventListener('message', onAppearanceMessage);
    try { composition?.close(); } finally { resources.close(); device.close(); channel.close(); root?.replaceChildren(); }
  }
  const onAppearanceMessage = (event: MessageEvent) => {
    if (!current) return;
    let payload: unknown = event.data;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch { return; }
    }
    if (!record(payload) || payload.__yuriGuiAppearance !== 1) return;
    const nextMode = payload.mode, nextLocale = payload.locale, nextThemeCSS = payload.themeCSS;
    if ((nextMode !== 'light' && nextMode !== 'dark') || typeof nextLocale !== 'string' || !nextLocale || typeof nextThemeCSS !== 'string' || !nextThemeCSS) return;
    try {
      composition?.setAppearance({ locale: nextLocale, mode: nextMode }, nextThemeCSS);
      const docRoot = input.window.document.documentElement;
      docRoot.classList.toggle('dark', nextMode === 'dark');
      docRoot.classList.toggle('light', nextMode === 'light');
      docRoot.setAttribute('data-theme', nextMode);
      docRoot.setAttribute('lang', nextLocale);
      docRoot.style.colorScheme = nextMode;
    } catch { /* Ignore stale appearance updates after close. */ }
  };
  input.window.addEventListener('message', onAppearanceMessage);
  function setModeAction(showingSource: boolean) {
    const label = showingSource ? labels.preview : labels.source;
    const artwork = showingSource ? iconSpriteData.eye : iconSpriteData['file-code'];
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${artwork}</svg>`;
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
  }, setAppearance(appearance: { locale: string; mode: 'light' | 'dark' }, nextThemeCSS: string) {
    if (!current) throw new Error('runtime_host_scope_stale'); composition?.setAppearance(appearance, nextThemeCSS);
  } };
}

function hasWebkitGuiPluginHandler(window: Window): { handler: Record<string, unknown>; postMessage: (...args: unknown[]) => unknown } | null {
  const webkit: unknown = Reflect.get(window, 'webkit');
  if (!record(webkit) || !record(webkit.messageHandlers) || !record(webkit.messageHandlers.guiPluginPreview)) return null;
  const handler = webkit.messageHandlers.guiPluginPreview;
  if (typeof handler.postMessage !== 'function') return null;
  return { handler, postMessage: handler.postMessage as (...args: unknown[]) => unknown };
}

/** Explicit property validation keeps the global registration narrow and typed. */
export function nativeGuiPluginPort(window: Window): GuiPluginReplyPort {
  const webkit = hasWebkitGuiPluginHandler(window);
  if (webkit) {
    return { async postMessage(input) { return await Reflect.apply(webkit.postMessage, webkit.handler, [input]); } };
  }
  const nshBridge: unknown = Reflect.get(window, 'nsh');
  if (!record(nshBridge) || typeof nshBridge.postMessage !== 'function') throw new Error('GUI_NATIVE_PORT_UNAVAILABLE');
  const postRaw = nshBridge.postMessage as (...args: unknown[]) => unknown;
  let nextCallId = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>();
  const onMessage = (event: MessageEvent) => {
    let data: unknown = event.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { return; }
    }
    if (!record(data) || data.__yuriGuiPort !== 1 || typeof data.callId !== 'number') return;
    const entry = pending.get(data.callId);
    if (!entry) return;
    pending.delete(data.callId);
    if (data.ok === true) entry.resolve(data.value);
    else entry.reject(new Error(typeof data.error === 'string' && data.error ? data.error : 'GUI_NATIVE_PORT_ERROR'));
  };
  window.addEventListener('message', onMessage);
  window.addEventListener('pagehide', () => {
    window.removeEventListener('message', onMessage);
    for (const entry of pending.values()) entry.reject(new Error('GUI_NATIVE_PORT_CLOSED'));
    pending.clear();
  }, { once: true });
  return {
    postMessage(input) {
      const callId = ++nextCallId;
      return new Promise<unknown>((resolve, reject) => {
        pending.set(callId, { resolve, reject });
        try {
          Reflect.apply(postRaw, nshBridge, [JSON.stringify({ __yuriGuiPort: 1, callId, payload: input })]);
        } catch (error) {
          pending.delete(callId);
          reject(error instanceof Error ? error : new Error('GUI_NATIVE_PORT_ERROR'));
        }
      });
    },
  };
}

/** Synchronous storage/device bridge: keeps window.prompt on iOS/Android WKWebView
 * and uses synchronous same-origin loopback XHR on Desktop NSH <WebView>. */
export function nshWebViewStoragePrompt(window: Window): (prompt: string, request: string) => string | null {
  if (hasWebkitGuiPluginHandler(window)) {
    return (name, input) => window.prompt(name, input);
  }
  return (name, input) => {
    try {
      const XHR = Reflect.get(window, 'XMLHttpRequest') as (new () => XMLHttpRequest) | undefined;
      if (typeof XHR !== 'function') return null;
      const xhr = new XHR();
      xhr.open('POST', '/__gui/storage', false);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.send(JSON.stringify({ prompt: name, request: input }));
      return xhr.status === 200 ? xhr.responseText : null;
    } catch {
      return null;
    }
  };
}
