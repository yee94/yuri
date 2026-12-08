import { captureGuiPluginFactory } from './gui-plugin-factory';
import { createGuiPluginComposition } from './gui-plugin-composition';
import { createGuiPluginChannel, type GuiPluginReplyPort } from './gui-plugin-channel';
import { createGuiPluginStorage } from './gui-plugin-storage';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import { readGuiPluginDocumentIntent, type GuiWorkStatusWireInput } from './gui-plugin-preview';
import { createGuiPluginDevice } from './gui-plugin-browser/device';
import { installGuiPluginResourceURLs } from './gui-plugin-browser/resource-urls';
import { installWorkStatusSwr, type WorkStatusSwrHit } from './gui-plugin-work-status-swr';
import { iconSpriteData } from '../ui/src/components/icon/sprite';

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const toolbarIcon = (artwork: string) => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">${artwork}</svg>`;
const text = (v: unknown): string => { if (typeof v !== 'string' || !v) throw new Error('GUI_INVALID_BOOTSTRAP'); return v; };
const BOOTSTRAP_KEYS = ['intent', 'labels', 'runtimeKey', 'themeCSS', 'locale', 'preferenceKey', 'mode', 'network', 'workStatus'], LABEL_KEYS = ['loading', 'failed', 'retry', 'source', 'preview', 'close'];

/** Emitted IIFE entry for the native document and synthetic bundle fixture. */
export async function startGuiPluginPreview(input: { window: Window; port: GuiPluginReplyPort; storagePrompt(prompt: string, request: string): string | null }) {
  const bootstrap = await input.port.postMessage({ name: 'bootstrap' });
  if (!record(bootstrap) || !record(bootstrap.intent) || !record(bootstrap.labels) || Object.keys(bootstrap).some(k => !BOOTSTRAP_KEYS.includes(k)) || Object.keys(bootstrap.labels).some(k => !LABEL_KEYS.includes(k))) throw new Error('GUI_INVALID_BOOTSTRAP');
  const { expectedHost, owner, ...rawIntent } = bootstrap.intent, scope = runtimeScopeFrom(expectedHost);
  if (!scope || ((Object.hasOwn(bootstrap.intent, 'owner') || Object.hasOwn(rawIntent, 'kind')) && (typeof owner !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(owner)))) throw new Error('GUI_INVALID_BOOTSTRAP');
  const intent = readGuiPluginDocumentIntent(rawIntent), network = bootstrap.network;
  if (Object.hasOwn(bootstrap, 'network') && (!record(network) || Object.keys(network).some(k => k !== 'ready' && k !== 'mode') || !Object.hasOwn(network, 'ready') || typeof network.ready !== 'boolean' || (Object.hasOwn(network, 'mode') && (network.mode !== 'direct' || !network.ready)))) throw new Error('GUI_INVALID_BOOTSTRAP');
  if (Object.hasOwn(bootstrap, 'workStatus') && (intent.kind !== 'work-status' || !record(bootstrap.workStatus))) throw new Error('GUI_INVALID_BOOTSTRAP');
  const initialWorkStatus = intent.kind === 'work-status' && record(bootstrap.workStatus) ? (bootstrap.workStatus as unknown as GuiWorkStatusWireInput) : undefined;
  const networkReady = record(network) && network.ready === true, mode = bootstrap.mode;
  if (mode !== 'light' && mode !== 'dark') throw new Error('GUI_INVALID_BOOTSTRAP');
  const runtimeKey = text(bootstrap.runtimeKey), themeCSS = text(bootstrap.themeCSS), locale = text(bootstrap.locale), preferenceKey = text(bootstrap.preferenceKey);
  const labels = { loading: text(bootstrap.labels.loading), failed: text(bootstrap.labels.failed), retry: text(bootstrap.labels.retry), source: text(bootstrap.labels.source), preview: text(bootstrap.labels.preview) };

  const origin = `${input.window.location.protocol}//${input.window.location.host}`, doc = input.window.document, root = doc.getElementById('gui-plugin-root');
  if (!root || root.childNodes.length) throw new Error('GUI_INVALID_CONTAINER');
  const isDesktopPort = hasDesktopNshPort(input.window);
  if (intent.kind === 'work-status' && (!isDesktopPort || !initialWorkStatus)) throw new Error('GUI_INVALID_BOOTSTRAP');
  let current = true, sourceMode = false, revision = 0, factory: ReturnType<typeof captureGuiPluginFactory> | undefined, composition: ReturnType<typeof createGuiPluginComposition> | undefined;
  const isCurrent = (e: RuntimeScope) => current && e.hostID === scope.hostID && e.lease === scope.lease;
  const channel = createGuiPluginChannel({ scope, port: input.port, isCurrent }), device = createGuiPluginDevice({ scope, window: input.window, port: input.port, isCurrent: () => current, prompt: input.storagePrompt, asyncToastMirror: isDesktopPort });
  const file = 'path' in intent ? intent : undefined, path = file?.path ?? (intent.directory === undefined ? undefined : intent.directory.replace(/\/$/, '') + '/');
  const resources = installGuiPluginResourceURLs({ window: input.window, directory: intent.directory, path, networkReady, directNetwork: record(network) && network.mode === 'direct' });
  const workStatusSwr = isDesktopPort && intent.kind === 'work-status'
    ? installWorkStatusSwr({
        window: input.window,
        origin,
        isCurrent: () => current,
        async readCache(key) {
          if (!current) return null;
          const res = await input.port.postMessage({ name: 'swrRead', expectedHost: scope, key });
          if (!record(res)) return null;
          if ((res.state !== 'fresh' && res.state !== 'stale') || res.status !== 200 || typeof res.contentType !== 'string' || typeof res.body !== 'string') return null;
          return { state: res.state, status: 200, contentType: res.contentType, body: res.body } satisfies WorkStatusSwrHit;
        },
        async writeCache(key, entry) {
          if (!current) return;
          await input.port.postMessage({ name: 'swrWrite', expectedHost: scope, key, status: entry.status, contentType: entry.contentType, body: entry.body });
        },
      })
    : undefined;
  const storage = createGuiPluginStorage({ scope, isCurrent, transact(expectedHost, operation) { const val = input.storagePrompt('yuri.gui.storage.v1', JSON.stringify({ expectedHost, operation })); if (val === null) throw new Error('GUI_STORAGE_UNAVAILABLE'); const parsed: unknown = JSON.parse(val); if (!record(parsed) || parsed.ok !== true) throw new Error('GUI_STORAGE_WRITE_FAILED'); return parsed.value; } });

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string) => { const n = doc.createElement(tag); if (cls) n.className = cls; return n; };
  const applyDocumentAppearance = (nextMode: 'light' | 'dark', nextLocale: string) => {
    const docRoot = doc.documentElement;
    docRoot.classList.toggle('dark', nextMode === 'dark');
    docRoot.classList.toggle('light', nextMode === 'light');
    docRoot.setAttribute('data-theme', nextMode);
    docRoot.setAttribute('lang', nextLocale);
    docRoot.style.colorScheme = nextMode;
  };
  applyDocumentAppearance(mode, locale);
  const hasClose = Object.hasOwn(bootstrap.labels, 'close'), floating = !hasClose;
  const toolbar = el('header', floating ? 'gui-toolbar gui-toolbar-floating' : 'gui-toolbar'), actions = el('div', 'gui-actions'), content = el('section', 'gui-content'), source = el('pre', 'gui-source'), status = el('div', 'gui-status'), retry = el('button', 'gui-retry'), toggle = el('button', 'gui-mode-toggle');
  if (floating) toolbar.setAttribute('data-gui-preview-controls', '');
  status.setAttribute('role', 'status'); retry.textContent = labels.retry; source.hidden = retry.hidden = true;
  const setModeAction = (showing: boolean) => { const label = showing ? labels.preview : labels.source; toggle.setAttribute('aria-label', label); toggle.title = label; toggle.innerHTML = toolbarIcon(floating ? (showing ? iconSpriteData['eye-off'] : iconSpriteData.eye) : (showing ? iconSpriteData.eye : iconSpriteData['file-code'])); };
  if (file) {
    toggle.type = 'button'; setModeAction(false);
    if (hasClose) {
      const title = el('span', 'gui-title');
      title.textContent = file.path.split(/[\\/]/).at(-1) ?? file.path;
      const closeBtn = el('button', 'gui-close'); closeBtn.type = 'button'; closeBtn.setAttribute('aria-label', text(bootstrap.labels.close));
      closeBtn.innerHTML = toolbarIcon(iconSpriteData.close); closeBtn.onclick = () => { void channel.state('closed').catch(close); };
      toolbar.append(title, actions, toggle, retry, closeBtn);
    } else {
      toolbar.append(actions, toggle, retry);
    }
    root.append(toolbar, status, source, content);
  } else if (intent.kind === 'work-status') {
    doc.documentElement.classList.add('gui-mode-work-status');
    doc.body.classList.add('gui-mode-work-status');
    root.classList.add('gui-mode-work-status');
    if (initialWorkStatus?.placement) root.dataset.placement = initialWorkStatus.placement;
    root.append(content);
  } else if (intent.kind === 'page') root.append(content);

  let resizeObserver: ResizeObserver | undefined;
  let lastReportedHeight = -1;
  const measureWorkStatusHeight = (entry?: ResizeObserverEntry) => {
    const boxSize = entry?.borderBoxSize;
    const borderHeight = Array.isArray(boxSize) && boxSize[0] && typeof boxSize[0].blockSize === 'number' ? boxSize[0].blockSize : 0;
    const contentHeight = entry?.contentRect ? entry.contentRect.height : 0;
    const rectHeight = typeof content.getBoundingClientRect === 'function' ? content.getBoundingClientRect().height : 0;
    return Math.max(borderHeight, contentHeight, rectHeight, content.scrollHeight || 0);
  };
  const reportWorkStatusHeight = (height: number) => {
    if (!current || intent.kind !== 'work-status') return;
    const nextH = Math.max(0, Math.min(600, Math.ceil(height)));
    if (nextH === lastReportedHeight) return;
    lastReportedHeight = nextH;
    void channel.resize(nextH).catch(() => {});
  };
  const ResizeObserverClass = doc.defaultView?.ResizeObserver;
  if (intent.kind === 'work-status' && ResizeObserverClass) {
    resizeObserver = new ResizeObserverClass(entries => {
      const entry = entries[0];
      if (entry) reportWorkStatusHeight(measureWorkStatusHeight(entry));
    });
    resizeObserver.observe(content);
  }

  const onHostMessage = (event: MessageEvent) => {
    if (!current || (event.source && event.source !== input.window)) return;
    let payload: unknown = event.data;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch { return; }
    }
    if (!record(payload)) return;
    if (payload.__yuriGuiAppearance === 1) {
      const nextMode = payload.mode, nextLocale = payload.locale, nextThemeCSS = payload.themeCSS;
      if ((nextMode !== 'light' && nextMode !== 'dark') || typeof nextLocale !== 'string' || !nextLocale || typeof nextThemeCSS !== 'string' || !nextThemeCSS) return;
      try {
        composition?.setAppearance({ locale: nextLocale, mode: nextMode }, nextThemeCSS);
        applyDocumentAppearance(nextMode, nextLocale);
      } catch { /* Ignore stale appearance updates after close. */ }
      return;
    }
    if (payload.__yuriGuiWorkStatus === 1 && intent.kind === 'work-status' && record(payload.input)) {
      const nextInput = payload.input as unknown as GuiWorkStatusWireInput;
      if (nextInput.placement === 'inline' || nextInput.placement === 'popover') {
        root.dataset.placement = nextInput.placement;
      }
      try {
        composition?.setWorkStatusInput(nextInput);
      } catch { /* Ignore stale work-status update. */ }
      return;
    }
    if (payload.__yuriGuiWorkStatusVisibility === 1 && intent.kind === 'work-status' && typeof payload.visible === 'boolean') {
      workStatusSwr?.setVisible(payload.visible, payload.revalidate === true);
    }
  };

  function close() {
    if (!current) return;
    current = false; revision++;
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    input.window.removeEventListener('pagehide', close);
    input.window.removeEventListener('yuri.gui.refresh', revalidated);
    input.window.removeEventListener('message', onHostMessage);
    try { composition?.close(); } finally { workStatusSwr?.close(); resources.close(); device.close(); channel.close(); root?.replaceChildren(); }
  }
  function revalidated() { if (current) { factory?.readPreferences(); void composition?.refresh().catch(() => {}); } }

  const openPageHandler = intent.kind === 'page'
    ? (key: string) => composition?.selectPage(key) ?? false
    : isDesktopPort && intent.kind === 'work-status'
      ? (key: string) => {
          if (!current) return false;
          void input.port.postMessage({ name: 'device', expectedHost: scope, method: 'openPage', input: { pageKey: key } }).catch(() => {});
          return true;
        }
      : undefined;
  const focusFileHandler = isDesktopPort && intent.kind === 'work-status'
    ? async (targetPath: string, directory: string) => {
        if (!current) return;
        await input.port.postMessage({ name: 'device', expectedHost: scope, method: 'openFile', input: { path: targetPath, directory } });
      }
    : undefined;

  try {
    let lastWorkStatusPhase: string | undefined;
    composition = createGuiPluginComposition({
      scope, origin, sender: channel.sender, intent, networkReady, content, actions,
      initialWorkStatus, desktopCatalog: isDesktopPort,
      changed(s) {
        if (intent.kind === 'catalog') return;
        if (intent.kind === 'work-status') {
          const phase = s.refreshing && s.phase === 'unmatched' ? 'loading' : s.phase;
          if (lastWorkStatusPhase !== phase) {
            lastWorkStatusPhase = phase;
            void channel.state(phase).catch(close);
          }
          if (phase === 'mounted') {
            queueMicrotask(() => {
              const measured = measureWorkStatusHeight();
              if (measured > 0) reportWorkStatusHeight(measured);
            });
          }
          return;
        }
        const failed = !!s.failure || s.phase === 'error' || s.phase === 'unmatched';
        status.textContent = s.phase !== 'loading' && failed ? labels.failed : ''; retry.hidden = !failed;
        void channel.state(s.refreshing && (s.phase === 'error' || s.phase === 'unmatched') ? 'loading' : s.phase).catch(close);
      },
      capture: ({ expectedHost, fetch, signal }) => factory = captureGuiPluginFactory({ expectedHost, origin, runtimeKey, directory: intent.directory, fetch, signal, storage, appearance: { locale, mode }, themeCSS, preferenceKey, networkReady, ...(openPageHandler ? { openPage: openPageHandler } : {}), ...(focusFileHandler ? { focusFile: focusFileHandler } : {}), ...device }),
    });
  } catch (error) { close(); throw error; }

  const surface = composition; retry.onclick = () => { factory?.readPreferences(); void surface.refresh(); };
  const toggleInlineSource = () => {
    sourceMode = !sourceMode; const attempt = ++revision; surface.source(sourceMode); source.hidden = !sourceMode; content.hidden = sourceMode; setModeAction(sourceMode);
    if (!sourceMode) return;
    source.textContent = ''; void factory?.files.readFile?.(file!.path, { directory: file!.directory }).then(v => { if (current && sourceMode && revision === attempt) source.textContent = v.content; }, () => { if (current && sourceMode && revision === attempt) source.textContent = labels.failed; });
  };
  if (file) toggle.onclick = () => {
    if (!sourceMode && isDesktopPort) {
      void input.port.postMessage({ name: 'device', expectedHost: scope, method: 'viewSource', input: {} }).then(reply => {
        if (!current) return;
        if (record(reply) && reply.ok === true && reply.value === true) return;
        toggleInlineSource();
      }, () => { if (current) toggleInlineSource(); });
      return;
    }
    toggleInlineSource();
  };
  input.window.addEventListener('pagehide', close, { once: true }); input.window.addEventListener('yuri.gui.refresh', revalidated); input.window.addEventListener('message', onHostMessage);
  try {
    const catalog = await surface.refresh();
    if (intent.kind === 'catalog') {
      if (!catalog || !current) throw new Error('runtime_host_scope_stale');
      await channel.catalog(catalog, isDesktopPort ? surface.hasWorkStatus() : undefined, isDesktopPort ? surface.workStatusPluginIds() : undefined);
      if (isDesktopPort && current) {
        void input.port.postMessage({ name: 'state', expectedHost: scope, phase: 'closed' }).catch(() => {});
      }
      close();
    }
  } catch (error) { close(); throw error; }
  return {
    close,
    refresh: surface.refresh,
    setEnabled(id: string, enabled: boolean) { if (!current) throw new Error('runtime_host_scope_stale'); factory?.setEnabled(id, enabled); return surface.refresh(); },
    setAppearance(appearance: { locale: string; mode: 'light' | 'dark' }, nextThemeCSS: string) { if (!current) throw new Error('runtime_host_scope_stale'); composition?.setAppearance(appearance, nextThemeCSS); },
  };
}

function hasWebkitGuiPluginHandler(window: Window): { handler: Record<string, unknown>; postMessage: (...args: unknown[]) => unknown } | null {
  const webkit: unknown = Reflect.get(window, 'webkit');
  if (!record(webkit) || !record(webkit.messageHandlers) || !record(webkit.messageHandlers.guiPluginPreview)) return null;
  const handler = webkit.messageHandlers.guiPluginPreview;
  if (typeof handler.postMessage !== 'function') return null;
  return { handler, postMessage: handler.postMessage as (...args: unknown[]) => unknown };
}

function hasDesktopNshPort(window: Window): boolean {
  if (hasWebkitGuiPluginHandler(window)) return false;
  const nshBridge: unknown = Reflect.get(window, 'nsh');
  return record(nshBridge) && typeof nshBridge.postMessage === 'function';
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
