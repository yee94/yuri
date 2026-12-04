import type { ViewStyle } from 'nsh';
import { nativeDensityScale } from './native-density';
import { settingsProjectIcons } from './settings-projects-core';

export function configuredProjectIcon(icon?: string) {
  return icon && Object.hasOwn(settingsProjectIcons, icon) ? settingsProjectIcons[icon as keyof typeof settingsProjectIcons] : undefined;
}

/** Geometry mirrors mobile.css's project-shell overrides, in native points. */
export const projectHomeGeometry = {
  pageInset: 18, pageGap: 20, radius: 24, headerHeight: 74, headerInset: 10,
  icon: 38, glyph: 18, headerGap: 7, action: 36,
  groupsInset: 12, groupsTop: 2, groupsBottom: 14, groupGap: 10, groupRadius: 16,
  rowHeight: 40, worktreeHeight: 42,
  sessionRailWidth: 128, chevron: 16,
  title: { fontSize: 14, lineHeight: 18, letterSpacing: 14 * -.024 },
  meta: { fontSize: 12, lineHeight: 15 },
  sessionTitle: { fontSize: 12, lineHeight: 16, letterSpacing: 12 * -.012 },
  sessionMeta: { fontSize: 10, lineHeight: 12 },
  branch: { fontSize: 10, lineHeight: 14 },
} as const;

export function projectHomeDensityGeometry(padding = 100, os?: string) {
  const scale = nativeDensityScale(padding, os), base = projectHomeGeometry;
  const rowHeight = Math.max(36, base.rowHeight * scale);
  return {
    ...base,
    pageGap: base.pageGap * scale,
    headerHeight: Math.max(36, base.headerHeight * scale), headerInset: base.headerInset * scale,
    icon: base.icon * scale, glyph: base.glyph * scale, headerGap: base.headerGap * scale,
    action: Math.max(36, base.action * scale), groupsInset: base.groupsInset * scale,
    groupsTop: base.groupsTop * scale, groupsBottom: base.groupsBottom * scale,
    rowHeight, worktreeHeight: Math.max(36, base.worktreeHeight * scale),
    sessionMain: { paddingLeft: 16, paddingRight: 2 * scale, paddingVertical: 5 * scale, gap: 8 * scale },
    pagination: { minHeight: rowHeight, paddingLeft: 36 * scale, paddingRight: 10 * scale, paddingVertical: 6 * scale, gap: 7 * scale },
  };
}

/** Mobile Web's card elevation, without Liquid Glass's magnified edge reflection. */
export function projectHomeSurface(elevated: string, dark: boolean): ViewStyle {
  const highlight = dark ? 'rgb(255 255 255 / 0.18)' : 'rgb(255 255 255 / 0.6)';
  return {
    backgroundColor: projectColorOpacity(elevated, .45), borderRadius: projectHomeGeometry.radius,
    backdropFilter: 'blur(22px) saturate(1.35)',
    boxShadow: [
      `0 0 2px rgb(0 0 0 / ${dark ? '0.26' : '0.04'})`,
      `0 0 12px rgb(0 0 0 / ${dark ? '0.24' : '0.05'})`,
      `0 10px 24px -6px rgb(0 0 0 / ${dark ? '0.34' : '0.1'})`,
      `inset 0 1px 0 ${projectColorOpacity(elevated, dark ? .24 : .92)}`,
      `inset 0 0 0 0.5px ${highlight}`,
    ].join(', '),
  };
}

export function projectHomeControl(dark: boolean, inverseTint?: string): ViewStyle {
  const highlight = dark ? 'rgb(255 255 255 / 0.18)' : 'rgb(255 255 255 / 0.6)';
  return {
    backgroundColor: inverseTint ? projectColorOpacity(inverseTint, .68)
      : dark ? 'rgb(38 38 44 / 0.66)' : 'rgb(255 255 255 / 0.68)',
    backgroundImage: `linear-gradient(135deg, rgb(255 255 255 / ${dark ? '0.058' : '0.192'}), transparent 42%, transparent 72%, rgb(255 255 255 / ${dark ? '0.022' : '0.072'}))`,
    backdropFilter: `blur(20px) saturate(${dark ? 1.2 : 1.25})`,
    boxShadow: [
      `0 0 2px rgb(0 0 0 / ${dark ? '0.3' : '0.05'})`,
      `0 0 12px rgb(0 0 0 / ${dark ? '0.28' : '0.06'})`,
      `0 8px 20px -6px rgb(0 0 0 / ${dark ? '0.4' : '0.12'})`,
      `inset 0 1px 0 ${highlight}`,
      `inset 0 0 0 0.5px ${highlight}`,
    ].join(', '),
  };
}

/** NewWorktreeDialog's mobile spacing; typography still comes from canonical appearance. */
export function worktreeFormLayout(scale = 1) {
  return {
    body: { paddingHorizontal: 16 * scale, paddingTop: 8 * scale, paddingBottom: 16 * scale },
    fields: { gap: 24 * scale },
    group: { gap: 6 * scale },
    inline: { gap: 8 * scale },
    modes: { gap: 2 * scale, padding: 2 * scale, marginBottom: 16 * scale },
    mode: { minHeight: 38, paddingHorizontal: 8 * scale, gap: 6 * scale },
    control: { minHeight: 36, paddingHorizontal: 8 * scale, paddingVertical: 0, borderRadius: 6 },
    input: { minHeight: 36, paddingHorizontal: 12 * scale, paddingVertical: 4 * scale, borderRadius: 8 },
    inputHitSlop: { top: 4, bottom: 4, left: 0, right: 0 },
    reset: { minHeight: 36, paddingHorizontal: 6 * scale, paddingVertical: 2 * scale, gap: 4 * scale },
    footer: { flexShrink: 0, paddingHorizontal: 16 * scale, paddingTop: 8 * scale, paddingBottom: 12 * scale, gap: 8 * scale },
  };
}

export function projectHomeDivider(foreground: string, dark: boolean, kind: 'border' | 'row' | 'press' = 'border'): string {
  const opacity = kind === 'press' ? (dark ? .10 : .07) : dark ? (kind === 'row' ? .02 : .03) : .06;
  return projectColorOpacity(foreground, opacity);
}

function projectColorOpacity(color: string, opacity: number): string {
  const value = color.replace(/^#/, '');
  if (!/^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return color;
  const expanded = value.length <= 4 ? [...value].map(char => char + char).join('') : value;
  const alpha = (expanded.length === 8 ? parseInt(expanded.slice(6), 16) / 255 : 1) * opacity;
  return `#${expanded.slice(0, 6)}${Math.round(alpha * 255).toString(16).padStart(2, '0')}`;
}

/** Web design-system.css --solid-destructive-*; not the theme's status error palette. */
export const projectArchiveRailColors = { background: 'oklch(0.58 0.23 27)', foreground: 'white' } as const;
