import type { Theme } from '../ui/src/types/theme';
import type { Row } from './model';
import { settingsObject, settingsRows } from './settings-protocol';

// Wire identifiers from ui/src/lib/projectMeta.ts; no React/DOM renderer enters NSH.
export const settingsProjectIcons = {
  code: 'code-box', terminal: 'terminal-box', rocket: 'rocket', flask: 'flask',
  gamepad: 'gamepad', briefcase: 'briefcase', home: 'home', globe: 'global',
  leaf: 'leaf', shield: 'shield', palette: 'palette', server: 'server',
  phone: 'smartphone', database: 'database-2', lightbulb: 'lightbulb',
  music: 'music', camera: 'camera', book: 'book-open', heart: 'heart',
} as const;
export const settingsProjectColors = ['keyword', 'string', 'number', 'type', 'constant', 'comment', 'error', 'primary', 'success'] as const;
export type SettingsProjectColor = (typeof settingsProjectColors)[number];

const PROJECT_COLOR_FALLBACKS: Readonly<Record<SettingsProjectColor, readonly [light: string, dark: string]>> = {
  keyword: ['#C678DD', '#D896FF'],
  string: ['#2E9E6B', '#5EEAD4'],
  number: ['#D97706', '#FBBF24'],
  type: ['#2563EB', '#60A5FA'],
  constant: ['#EA580C', '#FB923C'],
  comment: ['#6B7280', '#9CA3AF'],
  error: ['#DC2626', '#F87171'],
  primary: ['#D97706', '#F59E0B'],
  success: ['#16A34A', '#4ADE80'],
};

/** Resolve a project accent color key from the active Web theme palette, with readable fallbacks. */
export function resolveProjectAccentColor(
  key: string | null | undefined,
  colors: Theme['colors'] | undefined,
  fallback: { dark?: boolean; error?: string; success?: string; primary?: string; mutedForeground?: string } = {},
): string {
  const muted = fallback.mutedForeground ?? '#868585';
  if (!key) return muted;
  if (colors) {
    if (key === 'keyword' || key === 'string' || key === 'number' || key === 'type' || key === 'comment') {
      const value = colors.syntax?.base?.[key];
      if (value) return value;
    }
    if (key === 'constant') {
      const value = colors.syntax?.tokens?.constant;
      if (value) return value;
    }
    if (key === 'error' || key === 'success') {
      const value = colors.status?.[key];
      if (value) return value;
    }
    if (key === 'primary') {
      const value = colors.primary?.base;
      if (value) return value;
    }
  }
  if (key === 'error' && fallback.error) return fallback.error;
  if (key === 'success' && fallback.success) return fallback.success;
  if (key === 'primary' && fallback.primary) return fallback.primary;
  if (Object.hasOwn(PROJECT_COLOR_FALLBACKS, key)) {
    const pair = PROJECT_COLOR_FALLBACKS[key as SettingsProjectColor];
    return fallback.dark ? pair[1] : pair[0];
  }
  return muted;
}

const PROJECT_ICON_MIMES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
};

export function projectIconMime(type: string, name: string): string | undefined {
  if (type === 'image/png' || type === 'image/jpeg' || type === 'image/svg+xml') return type;
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return Object.hasOwn(PROJECT_ICON_MIMES, ext) ? PROJECT_ICON_MIMES[ext] : undefined;
}

/** Merge into a fresh settings read; untouched projects and metadata stay byte-for-byte values. */
export function settingsProjectPatch(snapshot: unknown, projectID: string, changes: Row): { projects: Row[] } {
  const projects = settingsRows(settingsObject(snapshot).projects);
  if (!projects.some(project => project.id === projectID)) throw new Error('Project no longer exists');
  const allowed = ['label', 'icon', 'color', 'iconBackground', 'defaultModel', 'iconImage'];
  const patch = Object.fromEntries(allowed.filter(key => key in changes).map(key => [key, changes[key]]));
  if ('label' in patch) {
    if (typeof patch.label !== 'string' || !patch.label.trim()) throw new Error('Invalid project label');
    patch.label = patch.label.trim();
  }
  if ('icon' in patch && patch.icon !== null && !Object.hasOwn(settingsProjectIcons, String(patch.icon))) throw new Error('Invalid project icon');
  if ('color' in patch && patch.color !== null && !settingsProjectColors.some(color => color === patch.color)) throw new Error('Invalid project color');
  if ('iconBackground' in patch && patch.iconBackground !== null) {
    if (typeof patch.iconBackground !== 'string' || !/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(patch.iconBackground.trim())) throw new Error('Invalid project icon background');
    patch.iconBackground = patch.iconBackground.trim().toLowerCase();
  }
  if ('defaultModel' in patch && patch.defaultModel !== null && (typeof patch.defaultModel !== 'string' || !/^[^/\s]+\/\S+$/.test(patch.defaultModel))) throw new Error('Invalid project model');
  if ('iconImage' in patch && patch.iconImage !== null) throw new Error('Invalid project icon image');
  return { projects: projects.map(project => {
    if (project.id !== projectID) return project;
    const next = { ...project, ...patch };
    if (patch.defaultModel === null) delete next.defaultModel;
    if (patch.iconImage === null) delete next.iconImage;
    return next;
  }) };
}
