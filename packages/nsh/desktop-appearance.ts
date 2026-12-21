import { colorScheme, effect, host, lifecycle, signal, Storage, untracked } from 'nsh';
import { appearanceFromSettings, nativeAppearanceModePatch, nativeCssVarsForVariant, type AppliedNativeAppearance, type NativeAppearanceMode } from './appearance-core';
import { guiPluginThemesForHost, primeGuiPluginThemes, subscribeGuiPluginThemes } from './chrome-decorations-catalog';
import { deviceAppearance, loadDeviceAppearance } from './device-appearance';
import { runtimeEventFrom, type Row } from './model';
import { settingsObject } from './settings-protocol';
import { app, epoch, captureHostRequest, resolveActiveHostRuntime } from './state';

const visual = new Set(['themeId', 'themeVariant', 'useSystemTheme', 'lightThemeId', 'darkThemeId',
  'uiFont', 'monoFont', 'fontSize', 'padding', 'terminalFontSize', 'codeFontSize', 'editorFontSize',
  'timeFormatPreference', 'weekStartPreference', 'inputBarOffset', 'language', 'chatAmbientBackdropEnabled']);

// Keep only the behavior fields consumed by appearanceFromSettings between refreshes.
const behavior = ['followUpBehavior', 'queueModeEnabled', 'collapsibleUserMessages', 'chatRenderMode',
  'activityRenderMode', 'sessionGoalEnabled', 'showAssistantTps', 'showTurnChangedFiles',
  'collapsibleThinkingBlocks', 'wideChatLayoutEnabled', 'diffLayoutPreference', 'messageStreamTransport'];

function validateLocal(row: Row) {
  if (Object.keys(row).some(key => !visual.has(key))) throw new Error('Invalid desktop appearance');
  if (row.language !== undefined && typeof row.language !== 'string') throw new Error('Invalid language');
  if (row.chatAmbientBackdropEnabled !== undefined && typeof row.chatAmbientBackdropEnabled !== 'boolean') {
    throw new Error('Invalid chatAmbientBackdropEnabled');
  }
  for (const [key, min, max] of [['codeFontSize', 50, 200], ['editorFontSize', 9, 32]] as const) {
    const n = row[key];
    if (n !== undefined && (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)) throw new Error(key);
  }
}

/** One owner per workspace. Never resolve the focused window after awaiting I/O. */
export function createDesktopAppearance(windowId: string) {
  const current = signal<AppliedNativeAppearance | null>(null), error = signal(''), saving = signal(false);
  const showReasoningTraces = signal(false), preferences = signal<Row>({});
  const language = signal<string | undefined>(undefined);
  const pending = signal<NativeAppearanceMode | null>(null);
  const mode = () => pending() ?? current()?.mode ?? 'system';
  const scheme = () => { const m = mode(); return m === 'system' ? colorScheme() : m; };
  const colors = (): Partial<import('nsh').Tokens> | undefined => {
    const appearance = current();
    return appearance ? nativeCssVarsForVariant(appearance, scheme()) : undefined;
  };
  const merge = (settings: Row) => ({ ...Object.fromEntries(Object.entries(settings).filter(([key]) => !visual.has(key))), ...preferences() });
  let binding: ReturnType<typeof connect> | undefined;
  let revision = 0, modeRevision = 0;
  let ready = Promise.resolve();
  let remote: Row = {};
  let runtime: ReturnType<typeof resolveActiveHostRuntime> = null;
  const currentHost = () => runtime ? runtime.runtimeScope() : app.runtimeScope();
  const currentTransportID = () => (runtime ? runtime.connection() : app.connection())?.transportID ?? null;

  function connect(key: string, request: ReturnType<typeof captureHostRequest>, sourceHost: { hostID: string; generation: number; url: string }) {
    let tail: Promise<unknown> = Promise.resolve();
    let local: Row | undefined, signature = '';
    let flight: Promise<void> | undefined;
    const run = (patch?: Row, admitted = () => true, settings?: Row) => {
      const valid = () => binding === owner && admitted();
      const work = async () => {
        if (!valid()) throw new Error('Retired desktop appearance');
        if (!local) {
          const raw = await Storage.getItem(key);
          const saved = raw === null ? {} : settingsObject(JSON.parse(raw));
          validateLocal(saved);
          if (saved.codeFontSize === undefined || saved.editorFontSize === undefined) {
            const device = deviceAppearance() ?? await loadDeviceAppearance();
            local = { codeFontSize: device.codeFontSize, editorFontSize: device.editorFontSize, ...saved };
          } else local = saved;
        }
        if (!valid()) throw new Error('Retired desktop appearance');
        if (settings) {
          remote = Object.fromEntries(behavior.map(field => [field, settings[field]]));
          showReasoningTraces.set(settings.showReasoningTraces === true);
        }
        // Resolve both palettes inside the write queue so a previous selection
        // cannot become the legacy themeId fallback for the opposite variant.
        const variant = patch?.themeVariant;
        const appearance = patch && 'useSystemTheme' in patch ? current() : null;
        const modePatch = appearance && (variant === 'light' || variant === 'dark')
          ? nativeAppearanceModePatch(appearance, patch?.useSystemTheme ? 'system' : variant, variant)
          : undefined;
        const next: Row = { ...local, ...modePatch, ...patch };
        validateLocal(next);
        await primeGuiPluginThemes(sourceHost.hostID);
        if (!valid()) throw new Error('Retired desktop appearance');
        const loadAllThemes = async () => {
          const payload = await request('/api/config/themes');
          const hostThemes = payload && typeof payload === 'object' && Array.isArray((payload as { themes?: unknown }).themes)
            ? (payload as { themes: unknown[] }).themes
            : [];
          return { themes: [...hostThemes, ...guiPluginThemesForHost(sourceHost.hostID)] };
        };
        const a = await appearanceFromSettings({ ...remote, ...next }, loadAllThemes);
        if (!valid()) throw new Error('Retired desktop appearance');
        const serialized = JSON.stringify(next);
        if (patch) await Storage.setItem(key, serialized);
        if (binding !== owner) throw new Error('Retired desktop appearance');
        local = next;
        const nextSignature = JSON.stringify([a, serialized]);
        if (signature === nextSignature) { error.set(''); return; }
        signature = nextSignature;
        language.set(typeof next.language === 'string' ? next.language : undefined);
        preferences.set(next);
        current.set({ ...a, sourceHost, codeFontSize: Number(next.codeFontSize), uiFontFamily: a.fonts.ui,
          monoFontFamily: a.fonts.mono, assistantFontFamilies: { light: a.fonts.assistantLight, dark: a.fonts.assistantDark }, unsupportedFonts: [] });
        error.set('');
      };
      const result = tail.then(work, work);
      tail = result;
      return result;
    };
    const read = async (admitted?: () => boolean) => {
      if (flight && !admitted) return flight;
      if (flight) await flight.catch(() => {});
      if (binding !== owner || (admitted && !admitted())) return;
      const task = (async () => {
        const settings = settingsObject(await request('/api/config/settings'));
        await run(undefined, admitted, settings);
      })();
      flight = task;
      try { await task; } finally { if (flight === task) flight = undefined; }
    };
    const owner = { run, read };
    return owner;
  }

  async function refresh(afterCurrent?: () => boolean) {
    const owner = binding;
    if (!owner) return;
    try { await owner.read(afterCurrent); }
    catch { if (owner === binding && (!afterCurrent || afterCurrent())) error.set('Desktop appearance refresh failed'); }
  }
  async function save(patch: Row, admitted: () => boolean) {
    const owner = binding;
    if (!owner) throw new Error('No desktop appearance owner');
    const ticket = ++revision;
    saving.set(true);
    try { await owner.run({ ...patch }, admitted); }
    finally { if (ticket === revision) saving.set(false); }
  }
  async function saveMode(next: NativeAppearanceMode, admitted: () => boolean) {
    pending.set(next);
    const ticket = ++modeRevision;
    try { await save({ useSystemTheme: next === 'system', themeVariant: next === 'system' ? colorScheme() : next }, admitted); }
    finally { if (ticket === modeRevision) pending.set(null); }
  }
  function mount() {
    let identity = '';
    effect(() => {
      const rt = resolveActiveHostRuntime();
      runtime = rt;
      const conn = rt ? rt.connection() : app.connection();
      const scope = rt ? rt.runtimeScope() : app.runtimeScope();
      const generation = rt ? rt.epoch() : epoch();
      const active = lifecycle() !== 'background';
      const route = conn?.transportID || conn?.id;
      const nextIdentity = JSON.stringify([conn?.id, route, conn?.authorizationID, conn?.url]);
      if (identity !== nextIdentity) {
        identity = nextIdentity;
        remote = {};
        current.set(null); preferences.set({}); language.set(undefined); showReasoningTraces.set(false); error.set('');
      }
      if (!active || !conn || !route || !scope || scope.hostID !== conn.id || !/^[\w-]{1,128}$/.test(route)) return;
      const request = rt ? rt.captureHostRequest() : captureHostRequest();
      binding = connect(`desktop-appearance-v1.${windowId}.${route}`, request, { hostID: conn.id, generation, url: conn.url });
      const owner = binding;
      untracked(() => {
        ready = owner.run();
        void ready.catch(() => { if (owner === binding) error.set('Desktop appearance load failed'); });
        void refresh();
      });
      const timer = setInterval(() => { void refresh(); }, 30_000);
      const stop = host.on('runtime.event', payload => {
        const event = runtimeEventFrom(payload);
        if (event?.key === 'global' && event.type === 'reconnected') void refresh();
      });
      const stopThemes = subscribeGuiPluginThemes(changedHostID => {
        if (changedHostID === conn.id) void refresh();
      });
      return () => {
        binding = undefined; revision++; modeRevision++; pending.set(null); saving.set(false);
        clearInterval(timer);
        stop();
        stopThemes();
      };
    });
  }
  return { windowId, current, preferences, language, showReasoningTraces, error, saving, mode, scheme, colors, merge, mount, refresh, save, saveMode,
    currentHost, currentTransportID, ready: () => ready, owns: (key: string) => visual.has(key) };
}

export type DesktopAppearance = ReturnType<typeof createDesktopAppearance>;
