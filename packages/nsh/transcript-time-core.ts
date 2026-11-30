import { formatMessageTimestampForLocale, formatTimeForLocale, type DisplayTimePreference } from '../ui/src/lib/time-format-core';
import { createContactDateFormatter, sameContactLocalDay } from '../ui/src/components/assistants/contactMessageTime';

/**
 * NSH 0.4 padded numeric 24h hours and uppercase en-GB periods; NSH 0.7.2's
 * QuickJS Intl table only ships en-US and en-GB (zh-CN/zh-Hans-CN/ja/ja-JP
 * fall back to `resolvedOptions().locale === 'en-US'` and format as `h12` with
 * English month names). When the runtime natively resolves the requested locale
 * (iOS JSC / Web / Node), native Intl stays authoritative; only missing CJK
 * runtime tables and known en-GB/CJK width/period gaps are adapted here.
 */
const pad2 = (value: number) => String(value).padStart(2, '0');

function formatCjkClock(date: Date, preference: DisplayTimePreference, japanese: boolean, japaneseH11: boolean, options: { precision?: 'minute' | 'second'; hour?: 'numeric' | '2-digit' }) {
  const hour24 = date.getHours();
  const minute = pad2(date.getMinutes());
  const second = options.precision === 'second' ? `:${pad2(date.getSeconds())}` : '';
  const twoDigit = options.hour === '2-digit';
  if (preference !== '12h') {
    const hourText = twoDigit ? pad2(hour24) : String(hour24);
    return `${hourText}:${minute}${second}`;
  }
  const am = hour24 < 12;
  const period = japanese ? (am ? '午前' : '午後') : (am ? '上午' : '下午');
  const rawHour = japaneseH11 ? hour24 % 12 : (hour24 % 12 || 12);
  const hourText = twoDigit ? pad2(rawHour) : String(rawHour);
  return `${period}${hourText}:${minute}${second}`;
}

function intlMissingCjkLocale(locale: string): boolean {
  const tag = locale.toLowerCase();
  const resolved = new Intl.DateTimeFormat(locale, { month: 'short' }).resolvedOptions().locale.toLowerCase();
  return (tag.startsWith('zh') || tag.startsWith('ja')) && resolved.startsWith('en');
}

export function createNativeContactDateFormatter(locale: string, todayLabel: string, yesterdayLabel: string, now: Date) {
  if (!intlMissingCjkLocale(locale)) return createContactDateFormatter(locale, todayLabel, yesterdayLabel, now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return (timestamp: number) => {
    const date = new Date(timestamp);
    if (sameContactLocalDay(date, now)) return todayLabel;
    if (sameContactLocalDay(date, yesterday)) return yesterdayLabel;
    const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
    return `${year}${date.getMonth() + 1}月${date.getDate()}日`;
  };
}

export const formatNativeTimeForLocale: typeof formatTimeForLocale = (timestamp, preference, locale, options = {}) => {
  const tag = locale.toLowerCase();
  const british = tag === 'en-gb';
  const chinese = tag === 'zh-cn' || tag === 'zh-hans-cn';
  const japanese = tag === 'ja' || tag === 'ja-jp';
  const japaneseH11 = tag === 'ja-jp' && preference === '12h';
  if (!british && !chinese && !japanese) return formatTimeForLocale(timestamp, preference, locale, options);
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return options.fallback ?? '';
  const formatter = new Intl.DateTimeFormat(locale, {
    hour: options.hour ?? 'numeric', minute: '2-digit',
    second: options.precision === 'second' ? '2-digit' : undefined,
    hour12: japaneseH11 ? undefined : preference === '12h' ? true : preference === '24h' ? false : undefined,
    hourCycle: japaneseH11 ? 'h11' : undefined,
  });
  const resolved = formatter.resolvedOptions();
  if ((chinese || japanese) && resolved.locale.toLowerCase().startsWith('en')) {
    return formatCjkClock(date, preference, japanese, japaneseH11, options);
  }
  const original = formatter.format(date);
  const parts = formatter.formatToParts(date);
  // Never reinterpret a runtime whose parts do not reproduce its actual string
  // (e.g. browser ICU can expose a narrow no-break space only in parts).
  if (parts.map(part => part.value).join('') !== original) return original;
  const cycle = resolved.hourCycle;
  return parts.map(part => {
    if (part.type === 'hour' && (options.hour ?? 'numeric') === 'numeric' && cycle === 'h23' && /^0\d$/.test(part.value)) return String(Number(part.value));
    if (part.type === 'dayPeriod' && british && /^(AM|PM)$/.test(part.value)) return part.value.toLowerCase();
    return part.value;
  }).join('');
};

export function formatNativeMessageTimestamp(timestamp: number, preference: DisplayTimePreference, locale: string, yesterdayWithTime: (time: string) => string, now = new Date()): string {
  const tag = locale.toLowerCase();
  const chineseOrJapanese = tag === 'zh-cn' || tag === 'zh-hans-cn' || tag === 'ja' || tag === 'ja-jp';
  if (!chineseOrJapanese || !intlMissingCjkLocale(locale)) {
    return formatMessageTimestampForLocale(timestamp, preference, locale, yesterdayWithTime, now, formatNativeTimeForLocale);
  }
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  const sameDay = (other: Date) => date.getFullYear() === other.getFullYear() && date.getMonth() === other.getMonth() && date.getDate() === other.getDate();
  const time = formatNativeTimeForLocale(date, preference, locale);
  if (sameDay(now)) return time;
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(yesterday)) return yesterdayWithTime(time);
  const datePart = `${date.getMonth() + 1}月 ${date.getDate()}`;
  return date.getFullYear() === now.getFullYear() ? `${datePart}, ${time}` : `${datePart}, ${date.getFullYear()}, ${time}`;
}
