import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  const state = {
    scheme: 'dark' as 'dark' | 'light',
    os: 'macos' as 'macos' | 'windows' | 'linux' | 'ios' | 'android',
  };
  return {
    state,
    nsh: {
      computed: <T>(fn: () => T) => fn,
      colorScheme: () => state.scheme,
      setColorScheme: (next: 'dark' | 'light' | 'system') => {
        if (next === 'dark' || next === 'light') state.scheme = next;
      },
      token: () => '',
      platform: {
        get os() {
          return state.os;
        },
        desktop: true,
      },
    },
  };
});

vi.mock('nsh', () => env.nsh);
vi.mock('./appearance', () => ({
  nativeAgentPaletteTokens: () => ({}),
  nativeAppearance: { current: () => null },
}));

import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { desktopGlassTaskCardHoverBg, desktopGlassTaskCardStyle } from './desktop-theme';

const root = path.dirname(fileURLToPath(import.meta.url));

function loadSidebarFunction<T extends (...args: never[]) => unknown>(name: string): T {
  const filename = path.join(root, 'desktop-sidebar.tsx');
  const source = ts.createSourceFile(
    filename,
    readFileSync(filename, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let declaration = '';
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      declaration = node.getText(source);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!declaration) throw new Error(`Missing declaration ${name} in desktop-sidebar.tsx`);

  const compiled = ts.transpileModule(declaration, {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
    },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports: exportsObj });
  return exportsObj[name] as T;
}

const formatDesktopTaskBranchLabel = loadSidebarFunction<
  (branch: string, projectLabel?: string) => string
>('formatDesktopTaskBranchLabel');

beforeEach(() => {
  env.state.scheme = 'dark';
  env.state.os = 'macos';
});

describe('formatDesktopTaskBranchLabel', () => {
  it('returns only the trimmed branch name without appending a folder suffix', () => {
    expect(formatDesktopTaskBranchLabel('feat/nsh-desktop', 'yuri')).toBe('feat/nsh-desktop');
    expect(formatDesktopTaskBranchLabel('  main  ', 'yuri')).toBe('main');
    expect(formatDesktopTaskBranchLabel('feat/nsh-desktop')).toBe('feat/nsh-desktop');
    expect(formatDesktopTaskBranchLabel('feat/nsh-desktop', 's_rpmi64k3_01m97y')).not.toContain('·');
  });

  it('returns empty string for blank input, detached HEAD, or branch matching projectLabel', () => {
    expect(formatDesktopTaskBranchLabel('', 'yuri')).toBe('');
    expect(formatDesktopTaskBranchLabel('   ', 'yuri')).toBe('');
    expect(formatDesktopTaskBranchLabel('HEAD', 'yuri')).toBe('');
    expect(formatDesktopTaskBranchLabel('  HEAD  ', 'yuri')).toBe('');
    expect(formatDesktopTaskBranchLabel('yuri', 'yuri')).toBe('');
    expect(formatDesktopTaskBranchLabel(' yuri ', '  yuri  ')).toBe('');
  });
});

describe('desktopGlassTaskCardStyle & desktopGlassTaskCardHoverBg', () => {
  it('uses 8px default radius, borderless flat neutral fill, and no gradient or shadow in dark mode', () => {
    env.state.scheme = 'dark';
    const idle = desktopGlassTaskCardStyle(false);
    expect(idle.borderRadius).toBe(8);
    expect(idle.borderWidth).toBe(0);
    expect(idle.backgroundColor).toBe('transparent');
    expect(idle.backgroundImage).toBeUndefined();
    expect(idle.boxShadow).toBeUndefined();

    const active = desktopGlassTaskCardStyle(true);
    expect(active.borderRadius).toBe(8);
    expect(active.borderWidth).toBe(0);
    expect(active.backgroundColor).toBe('rgba(241, 241, 241, 0.06)');
    expect(active.backgroundImage).toBeUndefined();
    expect(active.boxShadow).toBeUndefined();

    expect(desktopGlassTaskCardHoverBg(false)).toBe('rgba(241, 241, 241, 0.04)');
    expect(desktopGlassTaskCardHoverBg(true)).toBe('rgba(241, 241, 241, 0.08)');
  });

  it('uses flat neutral fill without gradient or shadow in light mode', () => {
    env.state.scheme = 'light';
    const idle = desktopGlassTaskCardStyle(false);
    expect(idle.borderRadius).toBe(8);
    expect(idle.borderWidth).toBe(0);
    expect(idle.backgroundColor).toBe('transparent');
    expect(idle.backgroundImage).toBeUndefined();
    expect(idle.boxShadow).toBeUndefined();

    const active = desktopGlassTaskCardStyle(true);
    expect(active.borderRadius).toBe(8);
    expect(active.borderWidth).toBe(0);
    expect(active.backgroundColor).toBe('rgba(33, 33, 33, 0.06)');
    expect(active.backgroundImage).toBeUndefined();
    expect(active.boxShadow).toBeUndefined();

    expect(desktopGlassTaskCardHoverBg(false)).toBe('rgba(33, 33, 33, 0.04)');
    expect(desktopGlassTaskCardHoverBg(true)).toBe('rgba(33, 33, 33, 0.075)');
  });

  it('respects custom radius overrides and omits borderCurve on Android', () => {
    env.state.os = 'android';
    const active = desktopGlassTaskCardStyle(true, 9);
    expect(active.borderRadius).toBe(9);
    expect(active.borderCurve).toBeUndefined();
    expect(active.backgroundColor).toBe('rgba(241, 241, 241, 0.06)');
  });
});

describe('worktree session ownership resolution', () => {
  it('maps a worktree slug directory back to its registered project via canonical OpenCode project roots', () => {
    const worktreeSession = {
      id: 'ses_wt_1',
      directory: '/worktrees/s_rpmi64k3_01m97y6nkm6j4k0wn0fcwm694e',
      projectID: 'oc_proj_yuri',
    };
    const projects = [{ id: 'proj_yuri', normalizedPath: '/repos/yuri' }];

    const base = createSessionOwnershipIndex([worktreeSession], projects, new Map(), false);
    expect(base.bySessionId.get('ses_wt_1')).toBeUndefined();
    expect(base.unresolvedOpenCodeProjectIds).toEqual(['oc_proj_yuri']);

    const resolved = createSessionOwnershipIndex(
      [worktreeSession],
      projects,
      new Map(),
      false,
      [],
      new Map([['oc_proj_yuri', '/repos/yuri']]),
    );
    expect(resolved.bySessionId.get('ses_wt_1')?.projectId).toBe('proj_yuri');
  });
});
