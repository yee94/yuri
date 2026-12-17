import { createGuiPluginBrowser } from './gui-plugin-browser';
import { createGuiPluginFetch, type GuiPluginCapturedSender } from './gui-plugin-transport';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';

type BrowserInput = Parameters<typeof createGuiPluginBrowser>[0];
/** Generated current Host theme CSS, not a copied/default palette. */
type CapturedBrowser = Pick<BrowserInput, 'host' | 'appearance' | 'enabled' | 'captureClient'> & { themeCSS: string; dispose(): void };

/** A browser composition boundary for the real host, QueryClient, FilesAPI and
 * SDK singletons. Modules are constructed by the injected browser-only factory;
 * QuickJS never imports the Web implementation. */
export function createGuiPluginComposition(input: {
  scope: RuntimeScope; origin: string; sender: GuiPluginCapturedSender; intent: BrowserInput['intent'];
  networkReady?: boolean; content: HTMLElement; actions: HTMLElement; changed: BrowserInput['changed'];
  desktopCatalog?: boolean;
  initialWorkStatus?: BrowserInput['initialWorkStatus'];
  capture(input: { expectedHost: RuntimeScope; fetch: typeof fetch; signal: AbortSignal }): CapturedBrowser;
}) {
  const expectedHost = runtimeScopeFrom(input.scope);
  if (!expectedHost) throw new Error('scope_required');
  const lifetime = new AbortController(), fetch = createGuiPluginFetch({ scope: expectedHost, origin: input.origin, sender: input.sender, signal: lifetime.signal });
  let deps: CapturedBrowser;
  try { deps = input.capture({ expectedHost, fetch, signal: lifetime.signal }); } catch (error) { lifetime.abort(); throw error; }
  if (!input.sender.isCurrent(expectedHost)) { lifetime.abort(); deps.dispose(); throw new Error('runtime_host_scope_stale'); }
  const style = input.content.ownerDocument.createElement('style');
  style.dataset.nshGuiTheme = ''; style.textContent = deps.themeCSS; input.content.ownerDocument.head.append(style);
  let closed = false;
  const release = () => { if (closed) return; closed = true; lifetime.abort(); style.remove(); window.removeEventListener('pagehide', release); deps.dispose(); };
  let browser: ReturnType<typeof createGuiPluginBrowser>;
  try {
    browser = createGuiPluginBrowser({
      host: deps.host, scope: expectedHost, appearance: deps.appearance, captureClient: deps.captureClient, enabled: deps.enabled,
      intent: input.intent, networkReady: input.networkReady, content: input.content, actions: input.actions,
      initialWorkStatus: input.initialWorkStatus, desktopCatalog: input.desktopCatalog,
      isCurrent: scope => !lifetime.signal.aborted && input.sender.isCurrent(scope),
      changed: state => { if (state.phase === 'closed') release(); input.changed(state); },
    });
  } catch (error) { try { deps.host.dispose(); } finally { release(); } throw error; }
  window.addEventListener('pagehide', release, { once: true });
  return {
    refresh: browser.refresh, selectPage: browser.selectPage, source: browser.source,
    setWorkStatusInput: browser.setWorkStatusInput, hasWorkStatus: browser.hasWorkStatus, workStatusPluginIds: browser.workStatusPluginIds,
    commandShortcuts: browser.commandShortcuts,
    pluginThemes: browser.pluginThemes,
    pluginBranding: browser.pluginBranding,
    chromeDecorations: browser.chromeDecorations,
    runShortcutCommand: browser.runShortcutCommand,
    setAppearance(appearance: CapturedBrowser['appearance'], themeCSS: string) {
      if (closed || !input.sender.isCurrent(expectedHost)) throw new Error('runtime_host_scope_stale');
      const desktopWide = input.intent.kind === 'work-status' || (typeof window !== 'undefined' && typeof Reflect.get(window, 'nsh') === 'object' && Reflect.get(window, 'nsh') !== null && window.innerWidth >= 768);
      style.textContent = themeCSS;
      deps.host.setAppearance({ ...appearance, narrow: !desktopWide });
    },
    close() { try { browser.close(); } finally { release(); } },
  };
}
