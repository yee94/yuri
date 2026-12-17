import { locale, localeSettings, platform, signal } from "nsh";
import { dict as en, type I18nKey } from "../ui/src/lib/i18n/messages/en";

type Dictionary = Record<I18nKey, string>;
type LocaleLoader = () => Promise<{ dict: Dictionary }>;

const SUPPORTED_LOCALES = ["en", "zh-CN", "zh-TW", "ja", "ko", "fr", "es", "pl", "pt-BR", "uk"] as const;
type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

const dictionaryLoaders: Record<Exclude<SupportedLocale, "en">, LocaleLoader> = {
  "zh-CN": () => import("../ui/src/lib/i18n/messages/zh-CN"),
  "zh-TW": () => import("../ui/src/lib/i18n/messages/zh-TW"),
  ja: () => import("../ui/src/lib/i18n/messages/ja"),
  ko: () => import("../ui/src/lib/i18n/messages/ko"),
  fr: () => import("../ui/src/lib/i18n/messages/fr"),
  es: () => import("../ui/src/lib/i18n/messages/es"),
  pl: () => import("../ui/src/lib/i18n/messages/pl"),
  "pt-BR": () => import("../ui/src/lib/i18n/messages/pt-BR"),
  uk: () => import("../ui/src/lib/i18n/messages/uk"),
};

const loadedDictionaries: Partial<Record<SupportedLocale, Dictionary>> = { en };
const inflightLoads = new Map<SupportedLocale, Promise<void>>();
const dictVersion = signal(0);

const defaultLanguage = signal("system");
let windowLanguage: (() => string | undefined) | undefined;
export function setWindowLanguageReader(read?: () => string | undefined) {
  windowLanguage = read;
}
export const language = Object.assign(() => windowLanguage?.() ?? defaultLanguage(), { set: (next: string) => defaultLanguage.set(next) });

function isSupportedLocale(value: string): value is SupportedLocale {
  return value === "en" || Object.prototype.hasOwnProperty.call(dictionaryLoaders, value);
}

function loadLocale(loc: SupportedLocale): Promise<void> {
  if (loadedDictionaries[loc]) return Promise.resolve();
  if (loc === "en") return Promise.resolve();
  const existing = inflightLoads.get(loc);
  if (existing) return existing;
  const promise = dictionaryLoaders[loc]()
    .then(mod => {
      loadedDictionaries[loc] = mod.dict;
      dictVersion.set(dictVersion() + 1);
    })
    .catch(() => {
      // Keep fallback resolution resilient if a chunk fails transiently.
    })
    .finally(() => {
      inflightLoads.delete(loc);
    });
  inflightLoads.set(loc, promise);
  return promise;
}

/** Ensures the active (or specified) locale dictionary chunk is loaded into memory. */
export function ensureLocaleLoaded(target?: string): Promise<void> {
  const normalized = target ? dictionaryLocale(target) : effectiveLocale();
  const loc: SupportedLocale = isSupportedLocale(normalized) ? normalized : "en";
  return loadLocale(loc);
}

/** Preloads every locale dictionary (intended for synchronous multi-locale unit tests). */
export async function preloadAllLocales(): Promise<void> {
  await Promise.all(SUPPORTED_LOCALES.map(loc => loadLocale(loc)));
}

// The current Web Chinese summaries use the total; the shared baseline still uses the hidden count.
// Transient status captions follow WeChat's short "…中…" style (<=6 CJK chars); Web/desktop copy is unchanged.
const mobileOverrides: Record<string, Partial<Record<I18nKey, string>>> = {
  "zh-CN": {
    "chat.skillGroup.summaryOverflow": "{names} 等 {total} 个", "common.loading": "加载中…",
    "mobile.connect.connecting": "连接中…", "mobile.connect.splash.connectingTo": "连接中…",
    "mobile.chat.syncingMessages": "同步中…", "chat.history.loadingMore": "加载更多…",
    "sessions.scheduledTasks.history.loadingMore": "加载更多…", "sessions.scheduledTasks.dialog.loading": "加载计划…",
    "session.newWorktree.loadingBranches": "加载分支…", "directoryExplorerDialog.actions.cloning": "克隆中…",
    "diffView.state.loadingDiff": "加载差异…", "chat.activity.outputLoading": "加载输出…",
    "chat.activity.compacting": "压缩中…", "chat.assistantStatus.delegatingTask": "委派中…",
    "chat.btw.pending": "准备中…", "chat.dictation.processing": "转写中…",
    "chat.questionDelegate.pausing": "暂停中…", "chat.questionDelegate.submitting": "提交中…",
    "remoteDesktop.connecting": "连接中…", "guiPlugins.preview.loadingTitle": "准备预览…",
    "settings.github.native.cancelling": "停止授权…", "settings.yuri.about.state.checking": "检查中…",
  },
  "zh-TW": {
    "chat.skillGroup.summaryOverflow": "{names} 等 {total} 個", "common.loading": "載入中…",
    "mobile.connect.connecting": "連線中…", "mobile.connect.splash.connectingTo": "連線中…",
    "mobile.chat.syncingMessages": "同步中…", "chat.history.loadingMore": "載入更多…",
    "sessions.scheduledTasks.history.loadingMore": "載入更多…", "sessions.scheduledTasks.dialog.loading": "載入任務…",
    "session.newWorktree.loadingBranches": "載入分支…", "directoryExplorerDialog.actions.cloning": "複製中…",
    "diffView.state.loadingDiff": "載入差異…", "chat.activity.outputLoading": "載入輸出…",
    "chat.activity.compacting": "壓縮中…", "chat.assistantStatus.delegatingTask": "委派中…",
    "chat.btw.pending": "準備中…", "chat.dictation.processing": "轉寫中…",
    "chat.questionDelegate.pausing": "暫停中…", "chat.questionDelegate.submitting": "提交中…",
    "remoteDesktop.connecting": "連線中…", "guiPlugins.preview.loadingTitle": "準備預覽…",
    "settings.github.native.cancelling": "停止授權…", "settings.yuri.about.state.checking": "檢查中…",
  },
};

function matchDictionaryLocale(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const [base, regionOrScript] = trimmed.toLowerCase().split(/[-_]/);
  if (base === "zh") return /^(tw|hk|mo|hant)$/.test(regionOrScript ?? "") ? "zh-TW" : "zh-CN";
  if (base === "pt") return "pt-BR";
  if (base === "ua") return "uk";
  if (base === "en") return "en";
  return Object.hasOwn(dictionaryLoaders, base) ? base : null;
}

function dictionaryLocale(value: string): string {
  return matchDictionaryLocale(value) ?? "en";
}

export function resolveSystemLocale(
  preferredLanguages?: readonly string[],
  fallbackLocale?: string,
): string {
  if (Array.isArray(preferredLanguages)) {
    for (const tag of preferredLanguages) {
      const matched = matchDictionaryLocale(tag);
      if (matched) return matched;
    }
  }
  return dictionaryLocale(fallbackLocale ?? "en");
}

function activeSystemLocale(): string {
  let preferred: readonly string[] | undefined;
  try {
    preferred = typeof localeSettings === "function" ? localeSettings()?.languages : undefined;
  } catch {
    preferred = undefined;
  }
  return resolveSystemLocale(preferred, locale());
}

export function effectiveLocale(): string {
  return language() === "system" ? activeSystemLocale() : dictionaryLocale(language());
}

export function t(key: I18nKey, params: Record<string, string | number> = {}): string {
  // Subscribe to async chunk arrivals so views re-evaluate once a locale chunk finishes loading.
  void dictVersion();
  const normalized = effectiveLocale();
  const loc: SupportedLocale = isSupportedLocale(normalized) ? normalized : "en";
  let isDesktop = false;
  try {
    isDesktop = platform?.desktop === true;
  } catch {
    isDesktop = false;
  }
  const activeDict = loadedDictionaries[loc];
  if (!activeDict) void loadLocale(loc);
  let value =
    (!isDesktop ? mobileOverrides[loc]?.[key] : undefined) ??
    activeDict?.[key] ??
    loadedDictionaries.en?.[key];
  if (value === undefined) {
    if (loc !== "en" && !loadedDictionaries.en) void loadLocale("en");
    value = key;
  }
  return value.replace(/\{(\w+)\}/g, (whole, name: string) => String(params[name] ?? whole));
}
