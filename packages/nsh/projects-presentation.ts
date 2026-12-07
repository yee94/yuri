import type { ViewStyle } from 'nsh';
import { nativeDensityScale } from './native-density';
import { settingsProjectIcons } from './settings-projects-core';

export const configuredProjectIcon = (icon?: string) => icon && Object.hasOwn(settingsProjectIcons, icon) ? settingsProjectIcons[icon as keyof typeof settingsProjectIcons] : undefined;

export const projectHomeGeometry = {
  pageInset: 18, pageGap: 20, radius: 24, headerHeight: 74, headerInset: 10, icon: 38, glyph: 18, headerGap: 7, action: 36,
  groupsInset: 12, groupsTop: 2, groupsBottom: 14, groupGap: 10, groupRadius: 16, rowHeight: 40, worktreeHeight: 42, sessionRailWidth: 128, chevron: 16,
  title: { fontSize: 14, lineHeight: 18, letterSpacing: 14 * -.024 }, meta: { fontSize: 12, lineHeight: 15 },
  sessionTitle: { fontSize: 12, lineHeight: 16, letterSpacing: 12 * -.012 }, sessionMeta: { fontSize: 10, lineHeight: 12 }, branch: { fontSize: 10, lineHeight: 14 },
} as const;

export function projectHomeDensityGeometry(padding = 100, os?: string) {
  const s = nativeDensityScale(padding, os), b = projectHomeGeometry, rowHeight = Math.max(36, b.rowHeight * s);
  return {
    ...b, pageGap: b.pageGap * s, headerHeight: Math.max(36, b.headerHeight * s), headerInset: b.headerInset * s,
    icon: b.icon * s, glyph: b.glyph * s, headerGap: b.headerGap * s, action: Math.max(36, b.action * s),
    groupsInset: b.groupsInset * s, groupsTop: b.groupsTop * s, groupsBottom: b.groupsBottom * s, rowHeight, worktreeHeight: Math.max(36, b.worktreeHeight * s),
    sessionMain: { paddingLeft: 16, paddingRight: 2 * s, paddingVertical: 5 * s, gap: 8 * s },
    pagination: { minHeight: rowHeight, paddingLeft: 36 * s, paddingRight: 10 * s, paddingVertical: 6 * s, gap: 7 * s },
  };
}

function projectColorOpacity(color: string, opacity: number): string {
  const v = color.replace(/^#/, '');
  if (!/^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(v)) return color;
  const full = v.length <= 4 ? [...v].map(c => c + c).join('') : v;
  const a = (full.length === 8 ? parseInt(full.slice(6), 16) / 255 : 1) * opacity;
  return `#${full.slice(0, 6)}${Math.round(a * 255).toString(16).padStart(2, '0')}`;
}

export const projectHomeSurface = (elevated: string, dark: boolean): ViewStyle => ({
  backgroundColor: projectColorOpacity(elevated, .45), borderRadius: projectHomeGeometry.radius, backdropFilter: 'blur(22px) saturate(1.35)',
  boxShadow: [`0 0 2px rgb(0 0 0 / ${dark ? '0.26' : '0.04'})`, `0 0 12px rgb(0 0 0 / ${dark ? '0.24' : '0.05'})`, `0 10px 24px -6px rgb(0 0 0 / ${dark ? '0.34' : '0.1'})`, `inset 0 1px 0 ${projectColorOpacity(elevated, dark ? .24 : .92)}`, `inset 0 0 0 0.5px rgb(255 255 255 / ${dark ? '0.18' : '0.6'})`].join(', '),
});

export function projectHomeControl(dark: boolean, inverseTint?: string): ViewStyle {
  const hi = `rgb(255 255 255 / ${dark ? '0.18' : '0.6'})`;
  return {
    backgroundColor: inverseTint ? projectColorOpacity(inverseTint, .68) : dark ? 'rgb(38 38 44 / 0.66)' : 'rgb(255 255 255 / 0.68)',
    backgroundImage: `linear-gradient(135deg, rgb(255 255 255 / ${dark ? '0.058' : '0.192'}), transparent 42%, transparent 72%, rgb(255 255 255 / ${dark ? '0.022' : '0.072'}))`,
    backdropFilter: `blur(20px) saturate(${dark ? 1.2 : 1.25})`,
    boxShadow: [`0 0 2px rgb(0 0 0 / ${dark ? '0.3' : '0.05'})`, `0 0 12px rgb(0 0 0 / ${dark ? '0.28' : '0.06'})`, `0 8px 20px -6px rgb(0 0 0 / ${dark ? '0.4' : '0.12'})`, `inset 0 1px 0 ${hi}`, `inset 0 0 0 0.5px ${hi}`].join(', '),
  };
}

export const worktreeFormLayout = (s = 1) => ({
  body: { paddingHorizontal: 16 * s, paddingTop: 8 * s, paddingBottom: 16 * s }, fields: { gap: 24 * s }, group: { gap: 6 * s }, inline: { gap: 8 * s },
  modes: { gap: 2 * s, padding: 2 * s, marginBottom: 16 * s }, mode: { minHeight: 38, paddingHorizontal: 8 * s, gap: 6 * s },
  control: { minHeight: 36, paddingHorizontal: 8 * s, paddingVertical: 0, borderRadius: 6 }, input: { minHeight: 36, paddingHorizontal: 12 * s, paddingVertical: 4 * s, borderRadius: 8 },
  inputHitSlop: { top: 4, bottom: 4, left: 0, right: 0 }, reset: { minHeight: 36, paddingHorizontal: 6 * s, paddingVertical: 2 * s, gap: 4 * s },
  footer: { flexShrink: 0, paddingHorizontal: 16 * s, paddingTop: 8 * s, paddingBottom: 12 * s, gap: 8 * s },
});

export const projectHomeDivider = (fg: string, dark: boolean, kind: 'border' | 'row' | 'press' = 'border') =>
  projectColorOpacity(fg, kind === 'press' ? (dark ? .10 : .07) : dark ? (kind === 'row' ? .02 : .03) : .06);
export const projectArchiveRailColors = { background: 'oklch(0.58 0.23 27)', foreground: 'white' } as const;
