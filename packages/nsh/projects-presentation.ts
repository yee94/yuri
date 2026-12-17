import type { ViewStyle } from 'nsh';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { readSessionWorktreeMetadata, type SessionCheckout } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { formatWorktreeDirectorySubtitle } from './desktop-sidebar-model';
import { record, text } from './model';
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

export type PinnedSessionCheckout =
  | { kind: 'branch'; label: string }
  | { kind: 'worktree'; label: string };

export function formatPinnedBranchLabel(branch: string, projectLabel?: string): string {
  const trimmed = branch.trim().replace(/^refs\/heads\//, '').replace(/^heads\//, '').trim();
  if (!trimmed || trimmed === 'HEAD') return '';
  const label = projectLabel?.trim();
  if (label && trimmed === label) return '';
  return trimmed;
}

export function readPinnedSessionBranch(session: { directory?: string; branch?: string; metadata?: unknown }): string {
  const wt = readSessionWorktreeMetadata(session);
  const dir = session.directory?.trim();
  const wtMatchesDir = !!wt && (!dir || !wt.path || normalizePath(dir) === normalizePath(wt.path));
  if (wtMatchesDir && wt.branch?.trim()) return wt.branch.trim();
  const directBranch = session.branch?.trim();
  if (directBranch && directBranch !== 'HEAD') return directBranch;
  const meta = record(session.metadata);
  const direct = text(record(meta.yuri).branch).trim() || text(meta.branch).trim();
  return direct && direct !== 'HEAD' ? direct : '';
}

export function resolvePinnedSessionCheckout(input: {
  session: { directory?: string; branch?: string; metadata?: unknown };
  projectPath?: string | null;
  projectPaths?: readonly string[] | null;
  projectLabel?: string | null;
  ownerKind?: 'project' | 'worktree';
  indexedCheckout?: SessionCheckout;
  linkedWorktree?: { path: string; branch?: string | null; name?: string | null } | null;
  liveBranch?: string | null;
}): PinnedSessionCheckout | null {
  const { session, projectPath, projectPaths, projectLabel, ownerKind, indexedCheckout, linkedWorktree, liveBranch } = input;
  const formatBranch = (value?: string | null) => formatPinnedBranchLabel(value ?? '', projectLabel ?? undefined);
  const rawDir = session.directory?.trim() || '';
  const normDir = rawDir ? normalizePath(rawDir) : '';

  if (indexedCheckout) {
    const branch = formatBranch(indexedCheckout.branch);
    if (branch) return { kind: 'branch', label: branch };
    if (indexedCheckout.linked) {
      const dirLabel = formatWorktreeDirectorySubtitle(indexedCheckout.path, rawDir);
      return dirLabel ? { kind: 'worktree', label: dirLabel } : null;
    }
    return null;
  }

  const directBranch = formatBranch(readPinnedSessionBranch(session) || linkedWorktree?.branch || liveBranch || '');
  if (directBranch) return { kind: 'branch', label: directBranch };

  const roots = (projectPaths && projectPaths.length > 0 ? projectPaths : projectPath ? [projectPath] : [])
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => normalizePath(p));
  const isMemberRoot = (dir: string) => roots.includes(dir);
  const isWithinAnyRoot = (dir: string) => roots.some(root => dir === root || dir.startsWith(root === '/' ? '/' : `${root}/`));

  if (linkedWorktree && (!normDir || !isMemberRoot(normDir))) {
    const dirLabel = formatWorktreeDirectorySubtitle(linkedWorktree.path, rawDir || linkedWorktree.path, linkedWorktree.name);
    if (dirLabel) return { kind: 'worktree', label: dirLabel };
  }

  const rawWt = readSessionWorktreeMetadata(session);
  const worktree = rawWt && (!normDir || !rawWt.path || normDir === normalizePath(rawWt.path)) ? rawWt : null;
  if (worktree && (!normDir || !isMemberRoot(normDir))) {
    const dirLabel = formatWorktreeDirectorySubtitle(worktree.worktreeRoot ?? worktree.path, rawDir || worktree.path, worktree.name);
    if (dirLabel) return { kind: 'worktree', label: dirLabel };
  }

  if (normDir && roots.length > 0 && !isMemberRoot(normDir) && (ownerKind === 'worktree' || !isWithinAnyRoot(normDir))) {
    const dirLabel = formatWorktreeDirectorySubtitle(rawDir, rawDir);
    if (dirLabel) return { kind: 'worktree', label: dirLabel };
  }
  return null;
}

export type PinnedHomeEntry<L, R> =
  | { kind: 'local'; key: string; orderId: string; created: number; activity: number; local: L; remote?: never }
  | { kind: 'remote'; key: string; orderId: string; created: number; activity: number; remote: R; local?: never };

export function mergePinnedHomeEntries<L, R>(
  local: readonly { item: L; id: string; created: number; activity: number }[],
  remote: readonly { item: R; key: string; created: number; activity: number }[],
  manualOrder?: readonly string[],
): PinnedHomeEntry<L, R>[] {
  const rank = manualOrder && manualOrder.length > 0 ? new Map(manualOrder.map((id, idx) => [id, idx])) : null;
  const fallback = manualOrder?.length ?? 0;
  const combined: PinnedHomeEntry<L, R>[] = [
    ...local.map(entry => ({ kind: 'local' as const, key: `local:${entry.id}`, orderId: entry.id, created: entry.created, activity: entry.activity, local: entry.item })),
    ...remote.map(entry => ({ kind: 'remote' as const, key: `remote:${entry.key}`, orderId: entry.key, created: entry.created, activity: entry.activity, remote: entry.item })),
  ];
  return combined.sort((a, b) => {
    if (rank) {
      const diff = (rank.get(a.orderId) ?? fallback) - (rank.get(b.orderId) ?? fallback);
      if (diff !== 0) return diff;
    }
    return b.created - a.created || b.activity - a.activity;
  });
}
