import { locale, localeSettings, platform, signal } from "nsh";
import { dict as en, type I18nKey } from "../ui/src/lib/i18n/messages/en";
import { dict as zhCN } from "../ui/src/lib/i18n/messages/zh-CN";
import { dict as zhTW } from "../ui/src/lib/i18n/messages/zh-TW";
import { dict as ja } from "../ui/src/lib/i18n/messages/ja";
import { dict as ko } from "../ui/src/lib/i18n/messages/ko";
import { dict as fr } from "../ui/src/lib/i18n/messages/fr";
import { dict as es } from "../ui/src/lib/i18n/messages/es";
import { dict as pl } from "../ui/src/lib/i18n/messages/pl";
import { dict as ptBR } from "../ui/src/lib/i18n/messages/pt-BR";
import { dict as uk } from "../ui/src/lib/i18n/messages/uk";

export const language = signal("system");
const dictionaries: Record<string, Record<I18nKey, string>> = {
  en,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  ja,
  ko,
  fr,
  es,
  pl,
  "pt-BR": ptBR,
  uk,
};

// The current Web Chinese summaries use the total; the shared baseline still uses the hidden count.
// Transient status captions follow WeChat's short "…中…" style (<=6 CJK chars); Web/desktop copy is unchanged.
const mobileOverrides: Record<string, Partial<Record<I18nKey, string>>> = {
  "zh-CN": {
    "chat.skillGroup.summaryOverflow": "{names} 等 {total} 个",
    "common.loading": "加载中…",
    "mobile.connect.connecting": "连接中…",
    "mobile.connect.splash.connectingTo": "连接中…",
    "mobile.chat.syncingMessages": "同步中…",
    "chat.history.loadingMore": "加载更多…",
    "sessions.scheduledTasks.history.loadingMore": "加载更多…",
    "sessions.scheduledTasks.dialog.loading": "加载计划…",
    "session.newWorktree.loadingBranches": "加载分支…",
    "directoryExplorerDialog.actions.cloning": "克隆中…",
    "diffView.state.loadingDiff": "加载差异…",
    "chat.activity.outputLoading": "加载输出…",
    "chat.activity.compacting": "压缩中…",
    "chat.assistantStatus.delegatingTask": "委派中…",
    "chat.btw.pending": "准备中…",
    "chat.dictation.processing": "转写中…",
    "chat.questionDelegate.pausing": "暂停中…",
    "chat.questionDelegate.submitting": "提交中…",
    "remoteDesktop.connecting": "连接中…",
    "guiPlugins.preview.loadingTitle": "准备预览…",
    "settings.github.native.cancelling": "停止授权…",
    "settings.yuri.about.state.checking": "检查中…",
  },
  "zh-TW": {
    "chat.skillGroup.summaryOverflow": "{names} 等 {total} 個",
    "common.loading": "載入中…",
    "mobile.connect.connecting": "連線中…",
    "mobile.connect.splash.connectingTo": "連線中…",
    "mobile.chat.syncingMessages": "同步中…",
    "chat.history.loadingMore": "載入更多…",
    "sessions.scheduledTasks.history.loadingMore": "載入更多…",
    "sessions.scheduledTasks.dialog.loading": "載入任務…",
    "session.newWorktree.loadingBranches": "載入分支…",
    "directoryExplorerDialog.actions.cloning": "複製中…",
    "diffView.state.loadingDiff": "載入差異…",
    "chat.activity.outputLoading": "載入輸出…",
    "chat.activity.compacting": "壓縮中…",
    "chat.assistantStatus.delegatingTask": "委派中…",
    "chat.btw.pending": "準備中…",
    "chat.dictation.processing": "轉寫中…",
    "chat.questionDelegate.pausing": "暫停中…",
    "chat.questionDelegate.submitting": "提交中…",
    "remoteDesktop.connecting": "連線中…",
    "guiPlugins.preview.loadingTitle": "準備預覽…",
    "settings.github.native.cancelling": "停止授權…",
    "settings.yuri.about.state.checking": "檢查中…",
  },
};

function matchDictionaryLocale(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const [base, regionOrScript] = trimmed.toLowerCase().split(/[-_]/);
  if (base === "zh") {
    return /^(tw|hk|mo|hant)$/.test(regionOrScript ?? "") ? "zh-TW" : "zh-CN";
  }
  if (base === "pt") return "pt-BR";
  if (base === "ua") return "uk";
  return Object.hasOwn(dictionaries, base) ? base : null;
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

export function t(
  key: I18nKey,
  params: Record<string, string | number> = {},
): string {
  const normalized = effectiveLocale();
  const isDesktop = platform?.desktop === true;
  const value =
    (!isDesktop ? mobileOverrides[normalized]?.[key] : undefined) ??
    dictionaries[normalized][key] ??
    en[key];
  return value.replace(/\{(\w+)\}/g, (whole, name: string) =>
    String(params[name] ?? whole),
  );
}
