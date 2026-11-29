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
const mobileOverrides: Record<string, Partial<Record<I18nKey, string>>> = {
  "zh-CN": { "chat.skillGroup.summaryOverflow": "{names} 等 {total} 个" },
  "zh-TW": { "chat.skillGroup.summaryOverflow": "{names} 等 {total} 個" },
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
