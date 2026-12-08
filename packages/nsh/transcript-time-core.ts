import { formatAbsoluteMessageTimestamp, formatMessageTimestampForLocale, formatTimeForLocale, type DisplayTimePreference } from '../ui/src/lib/time-format-core';
import { createContactDateFormatter, sameContactLocalDay } from '../ui/src/components/assistants/contactMessageTime';

export { formatAbsoluteMessageTimestamp };

/** Matches Electron MessageBody footer timestamp: completedAt preferred, createdAt fallback, local `YYYY-MM-DD HH:mm`. */
export function formatAssistantFooterTimestamp(time?: { completed?: number; created?: number }): string | undefined {
  const ts = typeof time?.completed === 'number' && time.completed > 0
    ? time.completed
    : typeof time?.created === 'number' && time.created > 0
      ? time.created
      : undefined;
  if (ts === undefined) return undefined;
  return formatAbsoluteMessageTimestamp(ts) || undefined;
}

/**
 * NSH 0.4 padded numeric 24h hours and uppercase en-GB periods; NSH 0.7.2's
 * QuickJS Intl table only ships en-US and en-GB (zh-CN/zh-Hans-CN/ja/ja-JP
 * fall back to `resolvedOptions().locale === 'en-US'` and format as `h12` with
 * English month names). When the runtime natively resolves the requested locale
 * (iOS JSC / Web / Node), native Intl stays authoritative; only missing CJK
 * runtime tables and known en-GB/CJK width/period gaps are adapted here.
 */
const pad2 = (v: number) => String(v).padStart(2, '0');
const isCjkTag = (tag: string) => ['zh-cn', 'zh-hans-cn', 'ja', 'ja-jp'].includes(tag);
const intlMissingCjkLocale = (locale: string) => /^(?:zh|ja)/i.test(locale) && new Intl.DateTimeFormat(locale, { month: 'short' }).resolvedOptions().locale.toLowerCase().startsWith('en');
const yesterdayOf = (now: Date) => { const d = new Date(now); d.setDate(d.getDate() - 1); return d; };

function formatCjkClock(date: Date, preference: DisplayTimePreference, japanese: boolean, japaneseH11: boolean, options: { precision?: 'minute' | 'second'; hour?: 'numeric' | '2-digit' }) {
  const hour24 = date.getHours(), min = pad2(date.getMinutes()), sec = options.precision === 'second' ? `:${pad2(date.getSeconds())}` : '';
  const fmt = (h: number) => options.hour === '2-digit' ? pad2(h) : String(h);
  if (preference !== '12h') return `${fmt(hour24)}:${min}${sec}`;
  return `${japanese ? (hour24 < 12 ? '午前' : '午後') : (hour24 < 12 ? '上午' : '下午')}${fmt(japaneseH11 ? hour24 % 12 : (hour24 % 12 || 12))}:${min}${sec}`;
}

export function createNativeContactDateFormatter(locale: string, todayLabel: string, yesterdayLabel: string, now: Date) {
  if (!intlMissingCjkLocale(locale)) return createContactDateFormatter(locale, todayLabel, yesterdayLabel, now);
  const yesterday = yesterdayOf(now);
  return (ts: number) => {
    const d = new Date(ts);
    return sameContactLocalDay(d, now) ? todayLabel : sameContactLocalDay(d, yesterday) ? yesterdayLabel : `${d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日`;
  };
}

export const formatNativeTimeForLocale: typeof formatTimeForLocale = (timestamp, preference, locale, options = {}) => {
  const tag = locale.toLowerCase(), british = tag === 'en-gb', japanese = tag === 'ja' || tag === 'ja-jp', japaneseH11 = tag === 'ja-jp' && preference === '12h';
  if (!british && !isCjkTag(tag)) return formatTimeForLocale(timestamp, preference, locale, options);
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return options.fallback ?? '';
  const formatter = new Intl.DateTimeFormat(locale, {
    hour: options.hour ?? 'numeric', minute: '2-digit', second: options.precision === 'second' ? '2-digit' : undefined,
    hour12: japaneseH11 ? undefined : preference === '12h' ? true : preference === '24h' ? false : undefined, hourCycle: japaneseH11 ? 'h11' : undefined,
  });
  const resolved = formatter.resolvedOptions();
  if (!british && resolved.locale.toLowerCase().startsWith('en')) return formatCjkClock(date, preference, japanese, japaneseH11, options);
  const original = formatter.format(date), parts = formatter.formatToParts(date);
  // Never reinterpret a runtime whose parts do not reproduce its actual string
  // (e.g. browser ICU can expose a narrow no-break space only in parts).
  if (parts.map(p => p.value).join('') !== original) return original;
  return parts.map(p => p.type === 'hour' && (options.hour ?? 'numeric') === 'numeric' && resolved.hourCycle === 'h23' && /^0\d$/.test(p.value) ? String(Number(p.value))
    : p.type === 'dayPeriod' && british && /^(AM|PM)$/.test(p.value) ? p.value.toLowerCase() : p.value).join('');
};

export function formatNativeMessageTimestamp(timestamp: number, preference: DisplayTimePreference, locale: string, yesterdayWithTime: (time: string) => string, now = new Date()): string {
  if (!isCjkTag(locale.toLowerCase()) || !intlMissingCjkLocale(locale)) return formatMessageTimestampForLocale(timestamp, preference, locale, yesterdayWithTime, now, formatNativeTimeForLocale);
  const d = new Date(timestamp);
  if (!Number.isFinite(d.getTime())) return '';
  const time = formatNativeTimeForLocale(d, preference, locale);
  if (sameContactLocalDay(d, now)) return time;
  if (sameContactLocalDay(d, yesterdayOf(now))) return yesterdayWithTime(time);
  const datePart = `${d.getMonth() + 1}月 ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? `${datePart}, ${time}` : `${datePart}, ${d.getFullYear()}, ${time}`;
}
