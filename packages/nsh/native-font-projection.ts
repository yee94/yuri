import type { AppliedNativeAppearance } from './appearance-core';

export type NativeFontState = { fontRevision?: number; fontTicket?: number; fontStatus?: 'ready' | 'loading' | 'failed' | 'unsupported' };
export type NativeFontEvent = Required<NativeFontState> & { hostID: string; uiFontFamily: string; monoFontFamily: string; assistantFontFamilies: { light: string; dark: string }; unsupportedFonts: string[] };

/** Data-only font projection. Neither events nor retries can carry a palette. */
export function nativeFontEvent(payload: unknown): NativeFontEvent | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const v = payload as Record<string, unknown>, assistants = v.assistantFontFamilies as Record<string, unknown> | undefined;
  const family = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9 -]{1,96}(?:, (?:system-ui|monospace))?$/.test(s);
  if (typeof v.hostID !== 'string' || !v.hostID || v.hostID.length > 512 || !Number.isSafeInteger(v.fontRevision) || (v.fontRevision as number) < 0
    || !Number.isSafeInteger(v.fontTicket) || (v.fontTicket as number) < 1 || !['ready', 'loading', 'failed', 'unsupported'].includes(String(v.fontStatus))
    || !family(v.uiFontFamily) || !family(v.monoFontFamily) || !assistants || !family(assistants.light) || !family(assistants.dark)
    || !Array.isArray(v.unsupportedFonts) || v.unsupportedFonts.length > 4 || !v.unsupportedFonts.every(family)) return null;
  return { hostID: v.hostID, fontRevision: v.fontRevision as number, fontTicket: v.fontTicket as number, fontStatus: v.fontStatus as NativeFontEvent['fontStatus'], uiFontFamily: v.uiFontFamily, monoFontFamily: v.monoFontFamily, assistantFontFamilies: { light: assistants.light, dark: assistants.dark }, unsupportedFonts: [...v.unsupportedFonts] };
}

export function adoptNativeFontEvent(current: AppliedNativeAppearance | null, event: NativeFontEvent, hostID: string | undefined, generation: number): AppliedNativeAppearance | null {
  if (!current || event.hostID !== hostID || current.sourceHost?.hostID !== hostID || current.sourceHost.generation !== generation || current.fontRevision !== event.fontRevision || current.fontTicket !== event.fontTicket) return current;
  if (current.fontStatus === event.fontStatus && current.uiFontFamily === event.uiFontFamily && current.monoFontFamily === event.monoFontFamily
    && current.assistantFontFamilies.light === event.assistantFontFamilies.light && current.assistantFontFamilies.dark === event.assistantFontFamilies.dark
    && current.unsupportedFonts.join('\0') === event.unsupportedFonts.join('\0')) return current;
  return { ...current, uiFontFamily: event.uiFontFamily, monoFontFamily: event.monoFontFamily, assistantFontFamilies: event.assistantFontFamilies, unsupportedFonts: event.unsupportedFonts, fontStatus: event.fontStatus };
}
