import { locale, signal } from "nsh";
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
    "sessions.scheduledTasks.history.loading": "加载历史…",
    "sessions.scheduledTasks.history.loadingMore": "加载更多…",
    "sessions.scheduledTasks.dialog.loading": "加载计划…",
    "session.newWorktree.loadingBranches": "加载分支…",
    "directoryExplorerDialog.browse.loading": "加载目录…",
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
    "sessions.scheduledTasks.history.loading": "載入歷史…",
    "sessions.scheduledTasks.history.loadingMore": "載入更多…",
    "sessions.scheduledTasks.dialog.loading": "載入任務…",
    "session.newWorktree.loadingBranches": "載入分支…",
    "directoryExplorerDialog.browse.loading": "載入目錄…",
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

type RemoteProjectKey = "mobile.projects.remote.title" | "mobile.projects.remote.readOnly";
const remoteProjectCopy: Record<string, Record<RemoteProjectKey, string>> = {
  en: { "mobile.projects.remote.title": "Remote projects", "mobile.projects.remote.readOnly": "Read-only" },
  "zh-CN": { "mobile.projects.remote.title": "远程项目", "mobile.projects.remote.readOnly": "只读" },
  "zh-TW": { "mobile.projects.remote.title": "遠端專案", "mobile.projects.remote.readOnly": "唯讀" },
  ja: { "mobile.projects.remote.title": "リモートプロジェクト", "mobile.projects.remote.readOnly": "読み取り専用" },
  ko: { "mobile.projects.remote.title": "원격 프로젝트", "mobile.projects.remote.readOnly": "읽기 전용" },
  fr: { "mobile.projects.remote.title": "Projets distants", "mobile.projects.remote.readOnly": "Lecture seule" },
  es: { "mobile.projects.remote.title": "Proyectos remotos", "mobile.projects.remote.readOnly": "Solo lectura" },
  pl: { "mobile.projects.remote.title": "Projekty zdalne", "mobile.projects.remote.readOnly": "Tylko do odczytu" },
  "pt-BR": { "mobile.projects.remote.title": "Projetos remotos", "mobile.projects.remote.readOnly": "Somente leitura" },
  uk: { "mobile.projects.remote.title": "Віддалені проєкти", "mobile.projects.remote.readOnly": "Лише читання" },
};

function dictionaryLocale(value: string): string {
  const [base, regionOrScript] = value.toLowerCase().split(/[-_]/);
  if (base === "zh") {
    return /^(tw|hk|mo|hant)$/.test(regionOrScript ?? "") ? "zh-TW" : "zh-CN";
  }
  if (base === "pt") return "pt-BR";
  if (base === "ua") return "uk";
  return Object.hasOwn(dictionaries, base) ? base : "en";
}

export function t(
  key: I18nKey | RemoteProjectKey,
  params: Record<string, string | number> = {},
): string {
  const selected = language() === "system" ? locale() : language();
  const normalized = dictionaryLocale(selected);
  const value = key === "mobile.projects.remote.title" || key === "mobile.projects.remote.readOnly"
    ? remoteProjectCopy[normalized][key]
    : mobileOverrides[normalized]?.[key] ?? dictionaries[normalized][key] ?? en[key];
  return value.replace(/\{(\w+)\}/g, (whole, name: string) =>
    String(params[name] ?? whole),
  );
}
