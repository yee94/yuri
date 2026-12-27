import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockRuntime = vi.hoisted(() => {
  type Reaction = { run: () => void; dependencies: Set<Set<Reaction>>; cleanups: Array<() => void> };
  let tracking: Reaction | undefined;
  let currentOwnerCleanups: Array<() => void> | undefined;
  const activeCleanups: Array<() => void> = [];

  const appearance = {
    scheme: 'dark' as 'dark' | 'light',
    os: 'macos' as 'macos' | 'windows' | 'android' | 'ios',
  };

  const untracked = <T>(work: () => T): T => {
    const before = tracking;
    tracking = undefined;
    try {
      return work();
    } finally {
      tracking = before;
    }
  };

  function signal<T>(initial: T) {
    let value = initial;
    const dependencies = new Set<Reaction>();
    const read = () => {
      if (tracking) {
        dependencies.add(tracking);
        tracking.dependencies.add(dependencies);
      }
      return value;
    };
    const set = (next: T) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const reaction of [...dependencies]) reaction.run();
    };
    return Object.assign(read, {
      set,
      update: (fn: (prev: T) => T) => set(fn(value)),
    });
  }

  function computed<T>(fn: () => T) {
    return () => fn();
  }

  function cleanup(fn: () => void) {
    if (currentOwnerCleanups) currentOwnerCleanups.push(fn);
    else activeCleanups.push(fn);
  }

  function effect(fn: () => void) {
    const reaction: Reaction = {
      dependencies: new Set(),
      cleanups: [],
      run() {
        for (const dep of reaction.dependencies) dep.delete(reaction);
        reaction.dependencies.clear();
        for (const c of reaction.cleanups.splice(0)) c();
        const prevTracking = tracking;
        const prevCleanups = currentOwnerCleanups;
        tracking = reaction;
        currentOwnerCleanups = reaction.cleanups;
        try {
          fn();
        } finally {
          tracking = prevTracking;
          currentOwnerCleanups = prevCleanups;
        }
      },
    };
    reaction.run();
    cleanup(() => {
      for (const dep of reaction.dependencies) dep.delete(reaction);
      reaction.dependencies.clear();
      for (const c of reaction.cleanups.splice(0)) c();
    });
  }

  type BoundKey = {
    key: string;
    handler: () => void;
    options?: Record<string, unknown>;
  };
  let boundKeys: BoundKey[] = [];
  let keymapBindCount = 0;

  function resetAllCleanups() {
    for (const c of activeCleanups.splice(0)) c();
    boundKeys = [];
    keymapBindCount = 0;
  }

  function bindKeymap(
    first: string | Record<string, () => void>,
    second?: (() => void) | Record<string, unknown>,
    third?: Record<string, unknown>,
  ) {
    keymapBindCount++;
    const entries: BoundKey[] = [];
    if (typeof first === 'string' && typeof second === 'function') {
      entries.push({ key: first.toLowerCase(), handler: second, options: third });
    } else if (first && typeof first === 'object') {
      const opts = typeof second === 'object' ? second : undefined;
      for (const [k, fn] of Object.entries(first)) {
        entries.push({ key: k.toLowerCase(), handler: fn, options: opts });
      }
    }
    boundKeys.push(...entries);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      boundKeys = boundKeys.filter(entry => !entries.includes(entry));
    };
  }

  function pressKeymap(key: string): boolean {
    const normalized = key.toLowerCase();
    for (let i = boundKeys.length - 1; i >= 0; i--) {
      if (boundKeys[i]!.key === normalized) {
        boundKeys[i]!.handler();
        return true;
      }
    }
    return false;
  }

  const colors: Record<string, string> = {
    background: '#18181b',
    foreground: '#f4f4f5',
    card: '#202024',
    border: '#3f3f46',
    'muted-foreground': '#a1a1aa',
  };

  const platform = {
    get os() {
      return appearance.os;
    },
    get desktop() {
      return appearance.os === 'macos' || appearance.os === 'windows';
    },
  };

  return {
    appearance,
    resetAllCleanups,
    getBoundKeys: () => [...boundKeys],
    getKeymapBindCount: () => keymapBindCount,
    pressKeymap,
    nsh: {
      signal,
      computed,
      effect,
      cleanup,
      untracked,
      batch: <T>(fn: () => T) => fn(),
      colorScheme: () => appearance.scheme,
      setColorScheme: (next: 'dark' | 'light' | 'system') => {
        if (next === 'dark' || next === 'light') appearance.scheme = next;
      },
      platform,
      token: (name: string) => colors[name] ?? '#888888',
      reduceMotion: () => false,
      locale: () => 'en-US',
      lifecycle: () => 'active',
      createMotion: () => ({
        style: {},
        play: async () => {},
        stop: () => {},
        reset: () => {},
      }),
      keymap: { bind: bindKeymap },
      LayoutAnimation: { configureNext: () => {} },
      nativeComponent: () => () => null,
      View: () => null,
      Text: () => null,
      Scroll: () => null,
      Image: () => null,
    },
    nshBase: {
      Button: () => null,
      Input: () => null,
      Popover: () => null,
    },
  };
});

vi.mock('nsh', () => mockRuntime.nsh);
vi.mock('nsh/base', () => mockRuntime.nshBase);
vi.mock('./appearance', () => ({
  nativeAgentPaletteTokens: () => ({}),
  nativeAppearance: { current: () => null },
}));

import {
  editNativeReferences,
  insertNativeReference,
  type NativeReference,
  type ReferenceCandidate,
  type ReferenceScope,
  type ScopedReferenceDocument,
} from './composer-references';
import type { NativeCommandContext } from './composer-commands-model';
import type { Attachment, Row } from './model';
import type { SendOptions, SendPreparationInput } from './state';
import {
  createDesktopComposerController,
  DESKTOP_AUTOCOMPLETE_CAPTURE_KEYS,
  DESKTOP_SHELL_EMPTY_CAPTURE_KEYS,
  DESKTOP_SHELL_UNSUPPORTED_MESSAGE,
  desktopComposerPopupSurfaceStyle,
  desktopComposerShellAccentStyle,
  removeDesktopReferenceFromDocument,
  resolveDesktopMentionVisual,
  resolveDesktopSlashCommandVisual,
  type DesktopComposerCommandActions,
} from './desktop-composer-controller';

const { signal } = mockRuntime.nsh;

function makeScope(overrides: Partial<ReferenceScope> = {}): ReferenceScope {
  return {
    host: 'host-1',
    draft: 'session-1',
    directory: '/workspace/app',
    ...overrides,
  };
}

function createFixture(opts?: {
  nextPrompt?: { text: () => string };
  initialText?: string;
  references?: ScopedReferenceDocument['references'];
  commands?: Row[];
  loadCommands?: () => Promise<void>;
  request?: (path: string) => Promise<unknown>;
  context?: NativeCommandContext;
  actions?: DesktopComposerCommandActions;
  goalArm?: { available: () => boolean; arm: () => void };
  attachments?: Attachment[];
  editAttachmentCitations?: (next: string) => { text: string; caret: number } | null;
  sessionID?: string;
  enabled?: boolean;
}) {
  const scopeSig = signal<ReferenceScope>(makeScope());
  const docSig = signal<ScopedReferenceDocument>({
    text: opts?.initialText ?? '',
    references: opts?.references ?? [],
    scope: scopeSig(),
  });
  const revSig = signal(0);
  const commandsSig = signal<readonly Row[]>(
    opts?.commands ?? [
      { name: 'deploy', description: 'Deploy preview build', scope: 'project' },
      { name: 'lint', description: 'Run workspace linter', scope: 'user' },
      { name: 'review', description: 'Code review command', scope: 'project' },
      { name: 'skill-hidden', description: 'Skill should not be in slash', source: 'skill' },
    ],
  );
  const attachmentsSig = signal<readonly Attachment[]>(opts?.attachments ?? []);
  const enabledSig = signal(opts?.enabled ?? true);
  const contextSig = signal<NativeCommandContext>(
    opts?.context ?? { hasSession: true, hasMessages: true, hasNewDraft: false },
  );
  const ownerSig = signal<object | null>({});

  const toasts: Array<{ message: string; kind?: string }> = [];
  const sentCalls: Array<{ options?: SendOptions; compiled?: unknown }> = [];
  const beforeSend = vi.fn();
  const cycleAgent = vi.fn();
  const inputFocus = vi.fn();
  const inputSetSelection = vi.fn();
  const loadCommands = vi.fn(opts?.loadCommands ?? (async () => {}));

  const defaultRequest = async (path: string) => {
    if (path.startsWith('/api/agent')) {
      return {
        data: [
          { name: 'reviewer', description: 'Reviews code diffs carefully', mode: 'subagent' },
          { name: 'explorer', description: 'Searches codebase fast', mode: 'subagent' },
          { name: 'build', description: 'Primary agent', mode: 'primary' },
        ],
      };
    }
    if (path.startsWith('/api/skill')) {
      return {
        data: [
          { id: 'code-review', name: 'code-review', description: 'Two-axis code review skill' },
        ],
      };
    }
    if (path.startsWith('/api/session')) {
      return {
        data: {
          items: [
            { id: 'session-1', title: 'Current Session', directory: '/workspace/app' },
            { id: 'session-prev', title: 'Fix Auth Bug', directory: '/workspace/app' },
          ],
        },
      };
    }
    if (path.includes('type=file')) {
      return {
        data: [
          { type: 'file', path: 'src/auth.ts' },
          { type: 'file', path: 'README.md' },
        ],
      };
    }
    if (path.includes('type=directory')) {
      return {
        data: [
          { type: 'directory', path: 'src/auth-pages' },
          { type: 'directory', path: 'src/components' },
        ],
      };
    }
    if (path === '/api/magic-prompts') {
      return { version: 1, overrides: {} };
    }
    return { data: [] };
  };
  const request = vi.fn(opts?.request ?? defaultRequest);

  const actions: DesktopComposerCommandActions = {
    new: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    fork: vi.fn(),
    compact: vi.fn(),
    model: vi.fn(),
    timeline: vi.fn(),
    btw: vi.fn(),
    ...opts?.actions,
  };

  const send = vi.fn(async (sendOptions?: SendOptions) => {
    let compiled: unknown;
    if (sendOptions?.prepare) {
      const doc = docSig();
      const input: SendPreparationInput = {
        text: doc.text,
        files: [...attachmentsSig()],
        references: doc,
        scope: scopeSig(),
        isCurrentScope: () => true,
      };
      compiled = await sendOptions.prepare(input);
    }
    sentCalls.push({ options: sendOptions, compiled });
    return true;
  });

  const controller = createDesktopComposerController({
    enabled: enabledSig,
    sessionID: () => opts?.sessionID ?? 'session-1',
    scope: scopeSig,
    owner: ownerSig,
    draft: () => docSig().text,
    draftRevision: revSig,
    references: () => docSig().references,
    referenceDocument: docSig,
    attachments: attachmentsSig,
    commands: commandsSig,
    commandContext: contextSig,
    loadCommands,
    request,
    setDraftText: next => {
      const cur = docSig();
      docSig.set({ text: next, references: cur.references.length ? [] : cur.references, scope: cur.scope });
      revSig.set(revSig() + 1);
    },
    setReferenceDocument: (next, expected) => {
      const cur = docSig();
      if (expected && cur.text !== expected.text) return false;
      docSig.set(next);
      revSig.set(revSig() + 1);
      return true;
    },
    insertReference: (candidate: ReferenceCandidate, start?: number, end?: number) => {
      const cur = docSig();
      const inserted = insertNativeReference(cur, candidate, start, end);
      docSig.set({ ...inserted, scope: cur.scope });
      revSig.set(revSig() + 1);
      return true;
    },
    editAttachmentCitations: opts?.editAttachmentCitations,
    send,
    inputRef: () => ({ focus: inputFocus, setSelection: inputSetSelection }) as never,
    onBeforeSend: beforeSend,
    nextPrompt: opts?.nextPrompt,
    onCycleAgent: cycleAgent,
    actions,
    goalArm: opts?.goalArm,
    onToast: (message, kind) => toasts.push({ message, kind }),
    searchDelayMs: 0,
    translate: key => key,
  });

  return {
    controller,
    scopeSig,
    docSig,
    revSig,
    commandsSig,
    attachmentsSig,
    enabledSig,
    contextSig,
    ownerSig,
    actions,
    send,
    sentCalls,
    toasts,
    beforeSend,
    cycleAgent,
    loadCommands,
    request,
    inputFocus,
    inputSetSelection,
  };
}

beforeEach(() => {
  mockRuntime.resetAllCleanups();
  mockRuntime.appearance.scheme = 'dark';
  mockRuntime.appearance.os = 'macos';
});

describe('Desktop Composer `/` Slash Commands', () => {
  it('opens on leading `/`, merges built-in Yuri + server OpenCode commands, excludes skills, and supports `/clear` alias', () => {
    const fx = createFixture();
    expect(fx.controller.slashOpen()).toBe(false);

    fx.controller.handleChange('/');
    expect(fx.controller.slashOpen()).toBe(true);
    expect(fx.controller.activePopup()).toBe('slash');
    expect(fx.controller.captureKeys()).toEqual(DESKTOP_AUTOCOMPLETE_CAPTURE_KEYS);
    expect(fx.loadCommands).toHaveBeenCalledTimes(1);

    const names = fx.controller.slashRows().map(r => r.command.name);
    expect(names).toContain('fork');
    expect(names).toContain('new');
    expect(names).toContain('compact');
    expect(names).toContain('undo');
    expect(names).toContain('redo');
    expect(names).toContain('timeline');
    expect(names).toContain('model');
    expect(names).toContain('btw');
    expect(names).toContain('summary');
    expect(names).toContain('deploy');
    expect(names).toContain('lint');
    expect(names).not.toContain('skill-hidden');
    // `hasMessages: true` hides `/init`
    expect(names).not.toContain('init');

    // Typing `/cl` surfaces `/clear` alias
    fx.controller.handleChange('/cl');
    expect(fx.controller.slashRows().some(r => r.command.name === 'clear')).toBe(true);

    // Adding a space closes the slash popup
    fx.controller.handleChange('/summary ');
    expect(fx.controller.slashOpen()).toBe(false);
  });

  it('includes `/init` when session has no messages yet', () => {
    const fx = createFixture({
      context: { hasSession: true, hasMessages: false, hasNewDraft: false },
    });
    fx.controller.handleChange('/in');
    expect(fx.controller.slashRows().some(r => r.command.name === 'init')).toBe(true);
  });

  it('resolves colorful sRGB icons and WebView-aligned badge tones across dark and light modes', () => {
    const t = (k: string) => k;
    for (const dark of [true, false]) {
      const forkVisual = resolveDesktopSlashCommandVisual({ id: 'yuri:fork', name: 'fork', source: 'yuri', isBuiltIn: true }, dark, t as never);
      expect(forkVisual.iconName).toBe('git-branch');
      expect(forkVisual.iconColor).toMatch(/^#[0-9A-F]{6}$/i);
      expect(forkVisual.badgeTone).toBe('system');

      const compactVisual = resolveDesktopSlashCommandVisual({ id: 'yuri:compact', name: 'compact', source: 'yuri', isBuiltIn: true }, dark, t as never);
      expect(compactVisual.iconName).toBe('scissors');
      expect(compactVisual.iconColor).toMatch(/^#[0-9A-F]{6}$/i);

      const initVisual = resolveDesktopSlashCommandVisual({ id: 'yuri:init', name: 'init', source: 'yuri', isBuiltIn: true }, dark, t as never);
      expect(initVisual.iconColor).not.toBe(compactVisual.iconColor);

      const yuriMagic = resolveDesktopSlashCommandVisual({ id: 'yuri:summary', name: 'summary', source: 'yuri', isYuri: true }, dark, t as never);
      expect(yuriMagic.badgeTone).toBe('yuri');
      expect(yuriMagic.originBadge).toBe('Yuri');

      const projectCmd = resolveDesktopSlashCommandVisual({ id: 'opencode:project:deploy:0', name: 'deploy', source: 'opencode', scope: 'project' }, dark, t as never);
      expect(projectCmd.badgeTone).toBe('project');
      expect(projectCmd.originBadge).toBe('project');

      const userCmd = resolveDesktopSlashCommandVisual({ id: 'opencode:user:lint:1', name: 'lint', source: 'opencode', scope: 'user' }, dark, t as never);
      expect(userCmd.badgeTone).toBe('user');
      expect(userCmd.originBadge).toBe('user');
    }
  });

  it('navigates slash popup with ArrowDown/ArrowUp/Escape and executes `/fork` cleanly on Enter', () => {
    const fx = createFixture();
    fx.controller.handleChange('/');
    const total = fx.controller.slashRows().length;
    expect(total).toBeGreaterThan(3);
    expect(fx.controller.slashSelectedIndex()).toBe(0);

    expect(fx.controller.handleKeyDown({ key: 'ArrowDown' })).toBe(true);
    expect(fx.controller.slashSelectedIndex()).toBe(1);

    expect(fx.controller.handleKeyDown({ key: 'ArrowUp' })).toBe(true);
    expect(fx.controller.slashSelectedIndex()).toBe(0);

    expect(fx.controller.handleKeyDown({ key: 'ArrowUp' })).toBe(true);
    expect(fx.controller.slashSelectedIndex()).toBe(total - 1);

    expect(fx.controller.handleKeyDown({ key: 'Escape' })).toBe(true);
    expect(fx.controller.slashOpen()).toBe(false);

    // Filter to `/fork` and press Enter -> executes fork immediately and clears draft
    fx.controller.handleChange('/fork');
    expect(fx.controller.slashRows()[0]?.command.name).toBe('fork');
    expect(fx.controller.handleKeyDown({ key: 'Enter' })).toBe(true);
    expect(fx.actions.fork).toHaveBeenCalledTimes(1);
    expect(fx.docSig().text).toBe('');
  });

  it.each(['new', 'clear', 'undo', 'redo', 'fork', 'compact', 'model', 'timeline'] as const)(
    'executes immediate local command /%s on popup selection and manual submit',
    async name => {
      const fx = createFixture();
      fx.controller.handleChange(`/${name}`);
      const row = fx.controller.slashRows().find(r => r.command.name === name);
      expect(row).toBeDefined();

      // Popup Enter / click executes immediately
      expect(fx.controller.selectSlashCommand(row!, true)).toBe(true);
      const expectedAction = name === 'clear' ? 'new' : name;
      expect(fx.actions[expectedAction]).toHaveBeenCalledTimes(1);
      expect(fx.docSig().text).toBe('');

      // Tab inserts text cleanly without executing
      fx.controller.handleChange(`/${name.slice(0, 2)}`);
      const tabRow = fx.controller.slashRows().find(r => r.command.name === name);
      expect(tabRow).toBeDefined();
      expect(fx.controller.selectSlashCommand(tabRow!, false)).toBe(true);
      expect(fx.docSig().text).toBe(`/${name} `);
      expect(fx.actions[expectedAction]).toHaveBeenCalledTimes(1);

      // Manual submit executes the command
      expect(await fx.controller.submit()).toBe(true);
      expect(fx.actions[expectedAction]).toHaveBeenCalledTimes(2);
    },
  );

  it('arms Goal mode on `/goal` Enter selection instead of inserting text, Tab still inserts', () => {
    const arm = vi.fn();
    let available = true;
    const fx = createFixture({
      commands: [{ name: 'goal', description: 'Set a goal', scope: 'project' }],
      goalArm: { available: () => available, arm },
    });
    const pick = (submit: boolean) => {
      fx.controller.handleChange('/goal');
      return fx.controller.selectSlashCommand(fx.controller.slashRows().find(r => r.command.name === 'goal')!, submit);
    };

    expect(pick(true)).toBe(true);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(fx.docSig().text).toBe('');

    expect(pick(false)).toBe(true);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(fx.docSig().text).toBe('/goal ');

    available = false;
    expect(pick(true)).toBe(true);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(fx.docSig().text).toBe('/goal ');
  });

  it('inserts argument-taking commands (`/btw`, magic commands, host commands) on selection and routes manual submit cleanly', async () => {
    const fx = createFixture();

    // 1. `/btw` Enter opens the side conversation at once; Tab only inserts; `/btw why?` carries the question
    fx.controller.handleChange('/bt');
    const btwRow = fx.controller.slashRows().find(r => r.command.name === 'btw');
    expect(btwRow).toBeDefined();
    expect(fx.controller.selectSlashCommand(btwRow!, true)).toBe(true);
    expect(fx.docSig().text).toBe('');
    expect(fx.actions.btw).toHaveBeenCalledTimes(1);

    fx.controller.handleChange('/bt');
    expect(fx.controller.selectSlashCommand(fx.controller.slashRows().find(r => r.command.name === 'btw')!, false)).toBe(true);
    expect(fx.docSig().text).toBe('/btw ');
    expect(fx.actions.btw).toHaveBeenCalledTimes(1);
    expect(fx.inputFocus).toHaveBeenCalled();

    fx.controller.handleChange('/btw why did this fail?');
    expect(fx.controller.isBtwDraft()).toBe(true);
    expect(await fx.controller.submit()).toBe(true);
    expect(fx.actions.btw).toHaveBeenCalledTimes(2);
    expect((fx.actions.btw as ReturnType<typeof vi.fn>).mock.calls[1][0].argument).toBe('why did this fail?');

    // 2. Host command `/deploy` inserts `/deploy ` and manual submit passes to `send`
    fx.controller.handleChange('/dep');
    const deployRow = fx.controller.slashRows().find(r => r.command.name === 'deploy');
    expect(deployRow).toBeDefined();
    expect(fx.controller.selectSlashCommand(deployRow!, true)).toBe(true);
    expect(fx.docSig().text).toBe('/deploy ');
    expect(fx.send).not.toHaveBeenCalled();

    fx.controller.handleChange('/deploy prod');
    expect(await fx.controller.submit()).toBe(true);
    expect(fx.sentCalls.at(-1)?.options?.inputMode).toBe('normal');

    // 3. Magic command `/summary auth` compiles via `compileNativePrompt` on submit
    fx.controller.handleChange('/summary auth');
    expect(await fx.controller.submit()).toBe(true);
    expect(fx.sentCalls.at(-1)?.options?.prepare).toBeTypeOf('function');
    expect(fx.sentCalls.at(-1)?.compiled).toMatchObject({
      text: expect.stringContaining('auth'),
    });
  });

  it('surfaces retry state when loadCommands fails and recovers on retryCommands', async () => {
    let shouldFail = true;
    const fx = createFixture({
      loadCommands: async () => {
        if (shouldFail) throw new Error('network down');
      },
    });
    fx.controller.handleChange('/');
    await Promise.resolve();
    await Promise.resolve();
    expect(fx.controller.commandsFailed()).toBe(true);

    shouldFail = false;
    fx.controller.retryCommands();
    await Promise.resolve();
    await Promise.resolve();
    expect(fx.controller.commandsFailed()).toBe(false);
  });
});

describe('Desktop Composer `@` References / Mentions & Chips', () => {
  it('triggers `@` mixed search across files, directories, agents, skills, and sessions (excluding current session)', async () => {
    const fx = createFixture({ sessionID: 'session-1' });
    fx.controller.handleChange('Check @a');
    expect(fx.controller.mentionOpen()).toBe(true);
    expect(fx.controller.activePopup()).toBe('mention');
    expect(fx.controller.mentionTrigger()).toEqual({ start: 6, end: 8, query: 'a' });

    await new Promise(resolve => setTimeout(resolve, 25));

    const kinds = new Set(fx.controller.mentionRows().map(r => r.candidate.kind));
    expect(kinds.has('file')).toBe(true);
    expect(kinds.has('directory')).toBe(true);
    expect(kinds.has('session')).toBe(true);
    // Current session `session-1` is excluded
    expect(fx.controller.mentionRows().some(r => r.candidate.kind === 'session' && r.candidate.value === 'session-1')).toBe(false);

    // Empty `@` query surfaces skills, agents, and recent sessions
    fx.controller.handleChange('Check @');
    await new Promise(resolve => setTimeout(resolve, 25));
    const emptyKinds = new Set(fx.controller.mentionRows().map(r => r.candidate.kind));
    expect(emptyKinds.has('agent')).toBe(true);
    expect(emptyKinds.has('skill')).toBe(true);
    expect(emptyKinds.has('session')).toBe(true);

    // Colorful icons & avatars resolved cleanly
    const tsFile = resolveDesktopMentionVisual({ kind: 'file', value: 'src/auth.ts', label: 'src/auth.ts' }, true);
    expect(tsFile.iconName).toBe('code');
    expect(tsFile.iconColor).toBe('#60A5FA');

    const dirVisual = resolveDesktopMentionVisual({ kind: 'directory', value: 'src/components', label: 'src/components' }, true);
    expect(dirVisual.iconName).toBe('folder-3-fill');
    expect(dirVisual.iconColor).toBe('#FBBF24');

    const agentVisual = resolveDesktopMentionVisual({ kind: 'agent', value: 'reviewer', label: 'reviewer' }, true);
    expect(agentVisual.agentName).toBe('reviewer');

    const skillVisual = resolveDesktopMentionVisual({ kind: 'skill', value: 'code-review', label: 'code-review' }, true);
    expect(skillVisual.iconName).toBe('book-open');
    expect(skillVisual.iconColor).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('navigates `@` popup, inserts references, removes chips, syncs edits, and compiles submission via compileNativePrompt', async () => {
    const fx = createFixture();
    fx.controller.handleChange('Inspect @auth');
    await new Promise(resolve => setTimeout(resolve, 25));

    const rows = fx.controller.mentionRows();
    expect(rows.length).toBeGreaterThan(0);
    const fileIdx = rows.findIndex(r => r.candidate.kind === 'file' && r.candidate.value === 'src/auth.ts');
    expect(fileIdx).toBeGreaterThanOrEqual(0);

    // Navigate to the file row and press Enter
    fx.controller.setMentionSelectedIndex(fileIdx);
    expect(fx.controller.handleKeyDown({ key: 'Enter' })).toBe(true);

    expect(fx.docSig().text).toBe('Inspect @src/auth.ts ');
    expect(fx.docSig().references).toHaveLength(1);
    expect(fx.docSig().references[0]).toMatchObject({ kind: 'file', value: 'src/auth.ts', display: '@src/auth.ts' });
    expect(fx.controller.mentionOpen()).toBe(false);
    expect(fx.inputFocus).toHaveBeenCalled();

    // Insert a second mention (skill)
    fx.controller.handleChange('Inspect @src/auth.ts @code-review');
    await new Promise(resolve => setTimeout(resolve, 25));
    const skillRow = fx.controller.mentionRows().find(r => r.candidate.kind === 'skill');
    expect(skillRow).toBeDefined();
    expect(fx.controller.selectMention(skillRow!)).toBe(true);
    expect(fx.docSig().references).toHaveLength(2);
    expect(fx.docSig().text).toBe('Inspect @src/auth.ts @code-review ');

    // Editing trailing text preserves both references
    fx.controller.handleChange('Inspect @src/auth.ts @code-review please');
    expect(fx.docSig().references).toHaveLength(2);

    // Submitting compiles both file URI and skill metadata via `compileNativePrompt`
    expect(await fx.controller.submit()).toBe(true);
    const compiled = fx.sentCalls.at(-1)?.compiled as {
      text: string;
      files?: Array<{ uri: string; name?: string }>;
      skills?: Array<{ id: string }>;
    };
    expect(compiled.files).toEqual([{ uri: 'file:///workspace/app/src/auth.ts', name: 'auth.ts' }]);
    expect(compiled.skills).toEqual([{ id: 'code-review' }]);
    expect(compiled.text).toContain('[skill:code-review]');

    // Removing the first reference chip cleans the text and rebases the second reference accurately
    const firstRef = fx.docSig().references[0] as NativeReference;
    expect(fx.controller.removeReference(firstRef)).toBe(true);
    expect(fx.docSig().text).toBe('Inspect @code-review please');
    expect(fx.docSig().references).toHaveLength(1);
    expect(fx.docSig().references[0]).toMatchObject({ kind: 'skill', value: 'code-review', start: 8, end: 20 });

    // Backspacing a character inside the remaining `@code-review` chip expands deletion to the entire token
    fx.controller.handleChange('Inspect @code-revie please');
    expect(fx.docSig().text).toBe('Inspect  please');
    expect(fx.docSig().references).toHaveLength(0);
  });

  it('removeDesktopReferenceFromDocument cleanly removes leading/trailing/middle chips', () => {
    const scope = makeScope();
    let doc: ScopedReferenceDocument = { text: '', references: [], scope };
    doc = { ...insertNativeReference(doc, { kind: 'file', value: 'a.ts', label: 'a.ts', scope }), scope };
    doc = { ...insertNativeReference(doc, { kind: 'file', value: 'b.ts', label: 'b.ts', scope }), scope };
    expect(doc.text).toBe('@a.ts @b.ts ');

    const afterFirst = removeDesktopReferenceFromDocument(doc, doc.references[0]);
    expect(afterFirst.text).toBe('@b.ts ');
    expect(afterFirst.references).toHaveLength(1);
    expect(afterFirst.references[0].start).toBe(0);

    const afterSecond = removeDesktopReferenceFromDocument(afterFirst, afterFirst.references[0]);
    expect(afterSecond.text).toBe('');
    expect(afterSecond.references).toHaveLength(0);
  });
  it('supports mid-text `@` trigger via selection cursor, IME composition suppression, Tab agent cycling, and handleInputSubmit', async () => {
    const fx = createFixture();

    // Mid-text `@` trigger at cursor 10 of "Check @aut please"
    fx.controller.handleChange('Check @aut please');
    fx.controller.handleSelectionChange({ start: 10, end: 10 });
    expect(fx.controller.mentionOpen()).toBe(true);
    expect(fx.controller.mentionTrigger()).toEqual({ start: 6, end: 10, query: 'aut' });

    // IME composition suppresses popup and keyboard hijacking
    fx.controller.handleCompositionChange({ composing: true });
    expect(fx.controller.mentionOpen()).toBe(false);
    expect(fx.controller.handleKeyDown({ key: 'Enter' })).toBe(false);
    fx.controller.handleCompositionChange({ composing: false });
    expect(fx.controller.mentionOpen()).toBe(true);

    await new Promise(resolve => setTimeout(resolve, 25));
    const fileIdx = fx.controller.mentionRows().findIndex(r => r.candidate.value === 'src/auth.ts');
    expect(fileIdx).toBeGreaterThanOrEqual(0);
    fx.controller.setMentionSelectedIndex(fileIdx);
    fx.controller.handleInputSubmit();
    expect(fx.docSig().text).toBe('Check @src/auth.ts please');
    expect(fx.docSig().references).toHaveLength(1);

    // Tab / Shift+Tab cycles agent when no popup is open
    expect(fx.controller.handleKeyDown({ key: 'Tab' })).toBe(true);
    expect(fx.cycleAgent).toHaveBeenCalledWith(1);
    expect(fx.controller.handleKeyDown({ key: 'Tab', modifiers: { shift: true } })).toBe(true);
    expect(fx.cycleAgent).toHaveBeenCalledWith(-1);
  });
});

describe('Desktop Composer `!` Shell Mode', () => {
  it('enters shell mode on leading `!` in an empty draft, strips `!`, and disables slash/mention popups', () => {
    const fx = createFixture();
    fx.controller.handleChange('!');
    expect(fx.controller.inputMode()).toBe('shell');
    expect(fx.controller.isShellMode()).toBe(true);
    expect(fx.docSig().text).toBe('');
    expect(fx.controller.captureKeys()).toEqual(DESKTOP_SHELL_EMPTY_CAPTURE_KEYS);
    expect(fx.controller.placeholder()).toBe('chat.chatInput.placeholder.shell');

    // Typing `/` or `@` inside shell mode never opens popups
    fx.controller.handleChange('/bin/ls @foo');
    expect(fx.controller.slashOpen()).toBe(false);
    expect(fx.controller.mentionOpen()).toBe(false);
  });

  it('does not enter shell mode when typing `!` in a non-empty draft', () => {
    const fx = createFixture({ initialText: 'hello' });
    fx.controller.handleChange('!hello');
    expect(fx.controller.inputMode()).toBe('normal');
    expect(fx.docSig().text).toBe('!hello');
  });

  it('exits shell mode on Escape or Backspace on empty input, but not Backspace when non-empty', () => {
    const fx = createFixture();
    fx.controller.handleChange('!git status');
    expect(fx.controller.isShellMode()).toBe(true);
    expect(fx.docSig().text).toBe('git status');

    // Backspace when non-empty does NOT exit shell mode
    expect(fx.controller.handleKeyDown({ key: 'Backspace' })).toBe(false);
    expect(fx.controller.isShellMode()).toBe(true);

    // Escape exits shell mode even when non-empty
    expect(fx.controller.handleKeyDown({ key: 'Escape' })).toBe(true);
    expect(fx.controller.isShellMode()).toBe(false);

    // Re-enter with empty draft, Backspace exits shell mode
    fx.controller.enterShellMode('');
    expect(fx.controller.isShellMode()).toBe(true);
    expect(fx.controller.handleKeyDown({ key: 'Backspace' })).toBe(true);
    expect(fx.controller.isShellMode()).toBe(false);
  });

  it('submits shell commands with `{ inputMode: "shell" }`, exits shell mode on success, and guards against attachments/references', async () => {
    const fx = createFixture();
    fx.controller.handleChange('!git status');
    expect(await fx.controller.submit()).toBe(true);
    expect(fx.sentCalls).toHaveLength(1);
    expect(fx.sentCalls[0].options).toEqual({ inputMode: 'shell' });
    // Successful shell submission automatically returns to normal mode
    expect(fx.controller.isShellMode()).toBe(false);

    // Re-enter shell mode: attachments in shell mode are blocked with a clear toast without losing attachments
    fx.controller.enterShellMode('git status');
    fx.attachmentsSig.set([{ uri: 'file:///tmp/photo.png', name: 'photo.png' }]);
    expect(await fx.controller.submit()).toBe(false);
    expect(fx.sentCalls).toHaveLength(1);
    expect(fx.toasts.at(-1)).toEqual({ message: DESKTOP_SHELL_UNSUPPORTED_MESSAGE, kind: 'error' });
    expect(fx.controller.isShellMode()).toBe(true);
    expect(fx.attachmentsSig()).toHaveLength(1);

    // Switching sessions resets shell mode back to normal
    fx.scopeSig.set(makeScope({ draft: 'session-2' }));
    expect(fx.controller.isShellMode()).toBe(false);
  });

  it('supports `!` shell mode in new-session drafts (`hasSession: false, hasNewDraft: true`)', async () => {
    const fx = createFixture({ hasSession: false });
    fx.controller.handleChange('!pwd');
    expect(fx.controller.isShellMode()).toBe(true);
    expect(fx.docSig().text).toBe('pwd');
    expect(await fx.controller.submit()).toBe(true);
    expect(fx.sentCalls).toHaveLength(1);
    expect(fx.sentCalls[0].options).toEqual({ inputMode: 'shell' });
    expect(fx.controller.isShellMode()).toBe(false);
  });

  it('reconciles inline attachment citations atomically on handleChange and updates selectedRange', () => {
    let fx!: ReturnType<typeof createFixture>;
    const editAttachmentCitations = vi.fn((next: string) => {
      if (next === 'Look [image-1.pn') {
        fx.docSig.set({ text: 'Look ', references: [], scope: fx.scopeSig() });
        fx.attachmentsSig.set([]);
        return { text: 'Look ', caret: 5 };
      }
      return null;
    });
    fx = createFixture({
      initialText: 'Look [image-1.png]',
      attachments: [
        {
          kind: 'session',
          uri: 'local-attachment:11111111-1111-4111-8111-111111111111',
          name: 'image-1.png',
          mime: 'image/png',
        },
      ],
      editAttachmentCitations,
    });
    fx.controller.handleChange('Look [image-1.pn');
    expect(editAttachmentCitations).toHaveBeenCalledWith('Look [image-1.pn');
    expect(fx.docSig().text).toBe('Look ');
    expect(fx.attachmentsSig()).toEqual([]);
    expect(fx.controller.selectedRange()).toEqual({ start: 5 });
  });

  it('does not falsely snap the caret across a chip when AppKit delivers onSelectionChange before onChange during typing', () => {
    const fx = createFixture({
      initialText: '@src/auth.ts ',
      references: [
        {
          kind: 'file',
          value: 'src/auth.ts',
          label: 'src/auth.ts',
          display: '@src/auth.ts',
          start: 0,
          end: 12,
        },
      ],
    });
    fx.controller.handleFocus();
    fx.controller.handleSelectionChange({ start: 0, end: 0 });
    fx.inputSetSelection.mockClear();

    // macOS AppKit fires onKeyPress -> textViewDidChangeSelection: -> textDidChange:
    // Typing ' ' at index 0 moves native caret to 1 while JS draft still has chip at 0..12.
    fx.controller.handleKeyPress({ key: ' ' });
    fx.controller.handleSelectionChange({ start: 1, end: 1 });
    expect(fx.inputSetSelection).not.toHaveBeenCalled();

    fx.controller.handleChange(' @src/auth.ts ');
    expect(fx.inputSetSelection).not.toHaveBeenCalled();
    expect(fx.controller.selectedRange()).toBeUndefined();
    expect(fx.docSig().references[0]).toMatchObject({ start: 1, end: 13 });

    // Multi-char IME commit before an inline attachment citation (" [image-1.png] ")
    const attFx = createFixture({
      initialText: ' [image-1.png] ',
      attachments: [
        {
          kind: 'session',
          uri: 'local-attachment:22222222-2222-4222-8222-222222222222',
          name: 'image-1.png',
          mime: 'image/png',
        },
      ],
    });
    attFx.controller.handleFocus();
    attFx.controller.handleSelectionChange({ start: 0, end: 0 });
    attFx.inputSetSelection.mockClear();

    attFx.controller.handleKeyPress({ key: '你好' });
    attFx.controller.handleSelectionChange({ start: 2, end: 2 });
    expect(attFx.inputSetSelection).not.toHaveBeenCalled();

    attFx.controller.handleChange('你好 [image-1.png] ');
    expect(attFx.inputSetSelection).not.toHaveBeenCalled();

    // Pure caret navigation (click / arrow key with no edit key) still snaps cleanly across a chip.
    attFx.controller.handleSelectionChange({ start: 6, end: 6 });
    expect(attFx.inputSetSelection).toHaveBeenCalledWith(16, 16);
  });
});

describe('Desktop Composer Liquid Glass Styling', () => {
  it('uses the window-tinted macOS glass popup with a hairline border in light mode', () => {
    mockRuntime.appearance.os = 'macos';
    mockRuntime.appearance.scheme = 'dark';
    const darkGlass = desktopComposerPopupSurfaceStyle();
    expect(darkGlass.glassEffect).toBe('regular');
    expect(darkGlass.backgroundColor).toMatch(/, 0\.6\)$/);
    expect(darkGlass.borderWidth).toBe(0);
    expect(darkGlass.borderRadius).toBe(14);

    mockRuntime.appearance.scheme = 'light';
    const lightGlass = desktopComposerPopupSurfaceStyle();
    expect(lightGlass.glassEffect).toBe('regular');
    expect(lightGlass.backgroundColor).toBe('transparent');
    expect(lightGlass.borderWidth).toBe(0.5);

    // Shell mode composer accent style toggles cleanly
    expect(desktopComposerShellAccentStyle(false)).toEqual({});
    const shellStyle = desktopComposerShellAccentStyle(true);
    expect(shellStyle.borderWidth).toBe(1);
    expect(typeof shellStyle.borderColor).toBe('string');

    // Popup TSX source uses Liquid Glass helpers & DesktopFadeSlide, never opaque mobile surfaces
    const popupsSource = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-composer-popups.tsx'),
      'utf8',
    );
    expect(popupsSource).toContain('desktopComposerPopupSurfaceStyle()');
    expect(popupsSource).toContain('DesktopFadeSlide');
    expect(popupsSource).toContain('desktopGlassActiveFill()');
    expect(popupsSource).toContain('desktopGlassHoverFill()');
    expect(popupsSource).not.toContain('nativeAutocompleteSurface');
    expect(popupsSource).not.toContain('p().elevated');
    expect(popupsSource).not.toMatch(/<Input\s/);
    expect(popupsSource).toContain('keyboardShouldPersistTaps="always"');
    expect(popupsSource).toContain("reveal({ vertical: 'nearest', animated: false })");
  });
});

describe('Desktop Composer Native Keymap Navigation & Focus Preservation', () => {
  it('retains the placeholder across focus and Escape, only accepting Tab on an empty draft', () => {
    const text = signal('Run tests');
    const fx = createFixture({ nextPrompt: { text } });
    fx.controller.handleFocus();
    expect(mockRuntime.pressKeymap('escape')).toBe(false);
    fx.controller.handleBlur();
    fx.controller.handleFocus();
    fx.controller.handleChange('mine');
    expect(mockRuntime.pressKeymap('tab')).toBe(true);
    expect(fx.docSig().text).toBe('mine');
    expect(fx.cycleAgent).toHaveBeenCalledWith(1);
    fx.controller.handleChange('');
    expect(mockRuntime.pressKeymap('shift+tab')).toBe(true);
    expect(fx.cycleAgent).toHaveBeenCalledWith(-1);
    expect(mockRuntime.pressKeymap('tab')).toBe(true);
    expect(fx.docSig().text).toBe('Run tests');
    expect(fx.inputSetSelection).toHaveBeenCalledWith(9);
    expect(fx.cycleAgent).toHaveBeenCalledTimes(2);
    expect(fx.send).not.toHaveBeenCalled();
  });

  it('binds up/down/enter/tab/escape via keymap.bind without intercepting Backspace or typing keys', () => {
    const draftSig = mockRuntime.nsh.signal('');
    const revSig = mockRuntime.nsh.signal(0);
    const scopeSig = mockRuntime.nsh.signal<ReferenceScope>(makeScope());
    const cycleAgent = vi.fn();
    const onModEnter = vi.fn();

    const ctrl = createDesktopComposerController({
      trackFocus: true,
      scope: scopeSig,
      draft: draftSig,
      draftRevision: revSig,
      references: () => [],
      referenceDocument: () => ({ text: draftSig(), references: [], scope: scopeSig() }),
      commands: () => [],
      commandContext: () => ({ hasSession: true, hasMessages: true, hasNewDraft: false }),
      loadCommands: async () => {},
      request: async () => ({ data: [] }),
      setDraftText: next => {
        draftSig.set(next);
        revSig.update(n => n + 1);
      },
      setReferenceDocument: next => {
        draftSig.set(next.text);
        revSig.update(n => n + 1);
        return true;
      },
      insertReference: () => false,
      send: async () => true,
      onModEnter,
      onCycleAgent: cycleAgent,
      translate: key => key,
    });

    // Unfocused: typing `/` does not open popup or grab keymap bindings
    ctrl.handleChange('/');
    expect(ctrl.slashOpen()).toBe(false);

    // Focus `<Input>` -> popup opens and keymap binds navigation with `overFocused: true`
    ctrl.handleFocus();
    expect(ctrl.slashOpen()).toBe(true);
    expect(ctrl.slashRows().length).toBeGreaterThan(2);

    const activeKeys = mockRuntime.getBoundKeys().map(b => b.key);
    expect(activeKeys).toContain('up');
    expect(activeKeys).toContain('down');
    expect(activeKeys).toContain('enter');
    expect(activeKeys).toContain('tab');
    expect(activeKeys).toContain('escape');
    // Editing keys are NEVER captured by keymap so typing and Backspace stay 100% native
    expect(activeKeys).not.toContain('backspace');
    expect(activeKeys).not.toContain('delete');
    expect(activeKeys).not.toContain('left');
    expect(activeKeys).not.toContain('right');
    expect(activeKeys).not.toContain('space');

    const upBinding = mockRuntime.getBoundKeys().find(b => b.key === 'up');
    expect(upBinding?.options).toMatchObject({ when: 'always', repeat: true, overFocused: true });

    // Stepping up/down updates highlight without rebinding keymap mid-repeat
    const bindsBeforeStep = mockRuntime.getKeymapBindCount();
    expect(ctrl.slashSelectedIndex()).toBe(0);
    expect(mockRuntime.pressKeymap('down')).toBe(true);
    expect(ctrl.slashSelectedIndex()).toBe(1);
    expect(mockRuntime.pressKeymap('up')).toBe(true);
    expect(ctrl.slashSelectedIndex()).toBe(0);
    expect(mockRuntime.getKeymapBindCount()).toBe(bindsBeforeStep);

    // Typing more characters and Backspacing while popup is open works continuously
    ctrl.handleChange('/co');
    expect(ctrl.slashOpen()).toBe(true);
    expect(ctrl.slashTrigger()?.query).toBe('co');
    ctrl.handleChange('/c');
    expect(ctrl.slashOpen()).toBe(true);
    expect(ctrl.slashTrigger()?.query).toBe('c');
    ctrl.handleChange('');
    expect(ctrl.slashOpen()).toBe(false);

    // Re-open with `/`, press Escape via keymap -> dismisses popup while staying focused
    ctrl.handleChange('/');
    expect(ctrl.slashOpen()).toBe(true);
    expect(mockRuntime.pressKeymap('escape')).toBe(true);
    expect(ctrl.slashOpen()).toBe(false);
    expect(ctrl.inputFocused()).toBe(true);

    // Tab cycles agent when no popup is open; Mod+Enter triggers onModEnter
    expect(mockRuntime.pressKeymap('tab')).toBe(true);
    expect(cycleAgent).toHaveBeenCalledWith(1);
    expect(mockRuntime.pressKeymap('shift+tab')).toBe(true);
    expect(cycleAgent).toHaveBeenCalledWith(-1);
    expect(mockRuntime.pressKeymap('mod+enter')).toBe(true);
    expect(onModEnter).toHaveBeenCalledTimes(1);

    // Empty-draft Backspace in shell mode exits via handleKeyPress without binding `backspace` in keymap
    ctrl.handleChange('');
    ctrl.handleChange('!');
    expect(ctrl.isShellMode()).toBe(true);
    expect(mockRuntime.getBoundKeys().map(b => b.key)).not.toContain('backspace');
    expect(ctrl.handleKeyPress({ key: 'Backspace' })).toBe(true);
    expect(ctrl.isShellMode()).toBe(false);

    // Blurring closes popup and releases keymap bindings
    ctrl.handleChange('/');
    expect(ctrl.slashOpen()).toBe(true);
    ctrl.handleBlur();
    expect(ctrl.slashOpen()).toBe(false);
    expect(mockRuntime.getBoundKeys().filter(b => b.key === 'up' || b.key === 'down')).toHaveLength(0);
  });

  it('wires native keymap navigation instead of dead Input captureKeys in desktop-chat and desktop-new-session', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const chatSource = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');
    const newSessionSource = readFileSync(path.join(dir, 'desktop-new-session.tsx'), 'utf8');

    expect(chatSource).not.toContain('captureKeys={[...composer.captureKeys()]}');
    expect(chatSource).toContain('trackFocus: true');
    expect(chatSource).toMatch(/onFocus=\{\(\) => \{[\s\S]*?composer\.handleFocus\(\);\s*\}\}/);
    expect(chatSource).toMatch(/onBlur=\{\(\) => \{[\s\S]*?composer\.handleBlur\(\);\s*\}\}/);
    expect(chatSource).toContain('composer.handleKeyPress(e)');

    expect(newSessionSource).not.toContain("captureKeys={['arrowup'");
    expect(newSessionSource).not.toContain("captureKeys={['tab', 'shift+tab', 'mod+enter']}");
    expect(newSessionSource).toContain('keymap.bind(');
  });

  it('stacks the busy follow-up send button above the stop button instead of side-by-side in desktop-chat', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const chatSource = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');

    expect(chatSource).not.toContain('secondary={canSendNow() || chat.sending()}');
    expect(chatSource).toContain('testID="desktop-composer-floating-send"');
    expect(chatSource).toMatch(
      /testID="desktop-composer-floating-send"[\s\S]*?position:\s*'absolute'[\s\S]*?right:\s*16[\s\S]*?bottom:\s*42[\s\S]*?zIndex:\s*30/,
    );
    expect(chatSource).toMatch(
      /testID="desktop-composer-card"[\s\S]*?position:\s*'relative'/,
    );
  });

  it('cycles thinking variant on Cmd+T and Ctrl+T while the chat composer input is focused', () => {
    const onCycleThinkingVariant = vi.fn();
    const draftSig = mockRuntime.nsh.signal('');
    const revSig = mockRuntime.nsh.signal(0);
    const scopeSig = mockRuntime.nsh.signal<ReferenceScope>(makeScope());
    const ctrl = createDesktopComposerController({
      trackFocus: true,
      scope: scopeSig,
      draft: draftSig,
      draftRevision: revSig,
      references: () => [],
      referenceDocument: () => ({ text: draftSig(), references: [], scope: scopeSig() }),
      commands: () => [],
      commandContext: () => ({ hasSession: true, hasMessages: true, hasNewDraft: false }),
      loadCommands: async () => {},
      request: async () => ({ data: [] }),
      setDraftText: next => {
        draftSig.set(next);
        revSig.update(n => n + 1);
      },
      setReferenceDocument: next => {
        draftSig.set(next.text);
        revSig.update(n => n + 1);
        return true;
      },
      insertReference: () => false,
      send: async () => true,
      onCycleThinkingVariant,
      translate: key => key,
    });

    // Unfocused: mod+t / ctrl+t are not bound by the composer
    expect(mockRuntime.pressKeymap('mod+t')).toBe(false);
    expect(onCycleThinkingVariant).not.toHaveBeenCalled();

    // Focused: both mod+t and ctrl+t bind with overFocused: true
    ctrl.handleFocus();
    const modT = mockRuntime.getBoundKeys().find(b => b.key === 'mod+t');
    const ctrlT = mockRuntime.getBoundKeys().find(b => b.key === 'ctrl+t');
    expect(modT?.options).toMatchObject({ when: 'always', overFocused: true });
    expect(ctrlT?.options).toMatchObject({ when: 'always', overFocused: true });

    expect(mockRuntime.pressKeymap('mod+t')).toBe(true);
    expect(onCycleThinkingVariant).toHaveBeenCalledTimes(1);

    // Immediate duplicate keyPress within 50ms is deduped
    expect(ctrl.handleKeyPress({ key: 't', modifiers: { platform: true } })).toBe(true);
    expect(onCycleThinkingVariant).toHaveBeenCalledTimes(1);

    // IME composing suppresses cycling
    ctrl.handleCompositionChange({ composing: true });
    expect(mockRuntime.pressKeymap('mod+t')).toBe(false);
    ctrl.handleCompositionChange({ composing: false });

    // Blur releases the composer-scoped binding
    ctrl.handleBlur();
    expect(mockRuntime.getBoundKeys().some(b => b.key === 'mod+t')).toBe(false);
  });

  it('supports session-only mode for assistants: enables @ session search with empty directory and disables / commands and ! shell', async () => {
    const botScope: ReferenceScope = { host: 'host-1', draft: 'bot-1', directory: '' };
    const docSig = mockRuntime.nsh.signal<ScopedReferenceDocument>({ text: '', references: [], scope: botScope });
    const revSig = mockRuntime.nsh.signal(0);
    const requested: string[] = [];
    const send = vi.fn(async () => true);

    const ctrl = createDesktopComposerController({
      mode: 'session-only',
      trackFocus: true,
      scope: () => botScope,
      draft: () => docSig().text,
      draftRevision: revSig,
      references: () => docSig().references,
      referenceDocument: docSig,
      commands: () => [],
      commandContext: () => ({ hasSession: false, hasMessages: false, hasNewDraft: false }),
      loadCommands: async () => {},
      request: async path => {
        requested.push(path);
        return { data: [{ id: 'ses_prev', title: '修复支付', location: { directory: '/repo/pay' } }] };
      },
      localSessions: () => [{ kind: 'session', value: 'ses_prev', label: '修复支付', directory: '/repo/pay' }],
      setDraftText: next => {
        docSig.update(prev => ({ ...editNativeReferences(prev, next), scope: botScope }));
        revSig.update(n => n + 1);
      },
      setReferenceDocument: next => {
        docSig.set({ ...next, scope: botScope });
        revSig.update(n => n + 1);
        return true;
      },
      insertReference: (candidate, start, end) => {
        docSig.update(prev => ({ ...insertNativeReference(prev, candidate, start, end), scope: botScope }));
        revSig.update(n => n + 1);
        return true;
      },
      send,
      searchDelayMs: 0,
      translate: key => key,
    });

    ctrl.handleFocus();

    // Slash commands and `!` shell mode are disabled in session-only mode.
    ctrl.handleChange('/new');
    expect(ctrl.slashOpen()).toBe(false);
    ctrl.handleChange('');
    ctrl.handleChange('!ls');
    expect(ctrl.isShellMode()).toBe(false);

    // `@` opens session-only mention popup even when scope.directory is empty.
    ctrl.handleChange('看看 @支付');
    expect(ctrl.mentionOpen()).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(requested.every(p => p.startsWith('/api/session?'))).toBe(true);
    expect(ctrl.mentionRows().some(r => r.candidate.kind === 'session' && r.candidate.value === 'ses_prev')).toBe(true);

    const row = ctrl.mentionRows().find(r => r.candidate.value === 'ses_prev')!;
    expect(ctrl.selectMention(row)).toBe(true);
    expect(docSig().text).toBe('看看 @修复支付 ');
    expect(docSig().references).toHaveLength(1);

    // Submitting in session-only mode delegates without session prompt prepare compiler.
    expect(await ctrl.submit()).toBe(true);
    expect(send).toHaveBeenCalledWith({ inputMode: 'normal' });
  });

  it('restores image chips, @references, and attachments on delete -> Cmd+Z undo -> Cmd+Shift+Z redo', async () => {
    const { reconcileAttachmentCitations, insertAttachmentCitations, removeAttachmentCitation } = await import('./composer-attachments');
    const scope = makeScope();
    const docSig = signal<ScopedReferenceDocument>({ text: '', references: [], scope });
    const filesSig = signal<Attachment[]>([]);
    const revSig = signal(0);
    const readySig = signal(false);
    const inputFocus = vi.fn();
    const inputSetSelection = vi.fn();
    let clock = 1000;

    const image: Attachment = {
      uri: 'local-attachment:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: 'image-1.png',
      mime: 'image/png',
    };
    const agentRef: NativeReference = {
      kind: 'agent',
      value: 'reviewer',
      label: 'reviewer',
      display: '@reviewer',
      start: 0,
      end: 9,
    };

    const ctrl = createDesktopComposerController({
      trackFocus: true,
      scope: () => scope,
      draft: () => docSig().text,
      draftRevision: revSig,
      draftReady: readySig,
      references: () => docSig().references,
      referenceDocument: docSig,
      attachments: filesSig,
      commands: () => [],
      commandContext: () => ({ hasSession: true, hasMessages: false, hasNewDraft: false }),
      loadCommands: async () => {},
      request: async () => ({ data: [] }),
      setDraftText: next => {
        docSig.update(prev => ({ ...editNativeReferences(prev, next), scope }));
        revSig.update(n => n + 1);
      },
      setReferenceDocument: next => {
        docSig.set({ ...next, scope });
        revSig.update(n => n + 1);
        return true;
      },
      insertReference: (candidate, start, end) => {
        docSig.update(prev => ({ ...insertNativeReference(prev, candidate, start, end), scope }));
        revSig.update(n => n + 1);
        return true;
      },
      editAttachmentCitations: next => {
        const edited = reconcileAttachmentCitations(docSig(), next, filesSig());
        if (!edited) return null;
        docSig.update(prev => ({ ...editNativeReferences(prev, edited.text), scope }));
        filesSig.set(edited.files);
        revSig.update(n => n + 1);
        return edited;
      },
      applyDocumentSnapshot: next => {
        docSig.set({ text: next.text, references: next.references, scope });
        filesSig.set(next.files);
        revSig.update(n => n + 1);
        return true;
      },
      send: async () => true,
      inputRef: () => ({ focus: inputFocus, setSelection: inputSetSelection }) as unknown as import('nsh').InputRef,
      now: () => clock,
      translate: key => key,
    });

    ctrl.handleFocus();

    // Hydrating a saved draft (`draftReady: false -> true` with rev === 0) must NOT become an undo step.
    docSig.set({ text: '@reviewer ', references: [agentRef], scope });
    readySig.set(true);
    expect(ctrl.canUndo()).toBe(false);
    expect(mockRuntime.getBoundKeys().some(b => b.key === 'mod+z')).toBe(false);

    // 1. Paste image chip via addPickedAttachments.
    clock += 100;
    const inserted = insertAttachmentCitations(docSig(), filesSig(), [image], { start: 10, end: 10 }, { includeIconSlot: false });
    docSig.set({ ...inserted.document, scope });
    filesSig.set(inserted.files);
    revSig.update(n => n + 1);
    expect(docSig().text).toBe('@reviewer [image-1.png] ');
    expect(filesSig()).toEqual([image]);
    expect(ctrl.canUndo()).toBe(true);
    expect(mockRuntime.getBoundKeys().some(b => b.key === 'mod+z')).toBe(true);

    // 2. Delete trailing space, then atomic single-Backspace deletion on `[image-1.png]`.
    clock += 50;
    ctrl.handleChange('@reviewer [image-1.png]');
    clock += 50;
    ctrl.handleChange('@reviewer [image-1.png');
    expect(docSig().text).toBe('@reviewer');
    expect(filesSig()).toEqual([]);

    // 3. Cmd+Z via keymap restores `[image-1.png]` chip + attachment + caret!
    expect(mockRuntime.pressKeymap('mod+z')).toBe(true);
    expect(docSig().text).toBe('@reviewer [image-1.png]');
    expect(docSig().references).toEqual([agentRef]);
    expect(filesSig()).toEqual([image]);
    expect(inputSetSelection).toHaveBeenLastCalledWith(23);
    expect(ctrl.canRedo()).toBe(true);

    // 4. Cmd+Shift+Z redoes the chip deletion.
    expect(mockRuntime.pressKeymap('mod+shift+z')).toBe(true);
    expect(docSig().text).toBe('@reviewer');
    expect(filesSig()).toEqual([]);

    // 5. Cmd+Z restores again; now delete ALL (`Cmd+A` + `Backspace`) and undo via native context-menu `onChange` fallback!
    expect(mockRuntime.pressKeymap('mod+z')).toBe(true);
    expect(filesSig()).toEqual([image]);
    clock += 100;
    ctrl.handleChange('');
    expect(docSig().text).toBe('');
    expect(docSig().references).toEqual([]);
    expect(filesSig()).toEqual([]);

    // Native context-menu Undo replays the deleted plain text through `onChange`: Layer-2 safety net restores chips + attachment!
    ctrl.handleChange('@reviewer [image-1.png]');
    expect(docSig().text).toBe('@reviewer [image-1.png]');
    expect(docSig().references).toEqual([agentRef]);
    expect(filesSig()).toEqual([image]);

    // 6. Removing attachment via card `×` button (`removeAttachment`) is also undoable via Cmd+Z.
    clock += 100;
    docSig.set({ ...removeAttachmentCitation(docSig(), image.name), scope });
    filesSig.set([]);
    revSig.update(n => n + 1);
    expect(docSig().text).toBe('@reviewer');
    expect(filesSig()).toEqual([]);

    expect(mockRuntime.pressKeymap('mod+z')).toBe(true);
    expect(docSig().text).toBe('@reviewer [image-1.png]');
    expect(filesSig()).toEqual([image]);

    // 7. Windows `mod+y` redo binding also works when redo becomes available on Windows.
    mockRuntime.appearance.os = 'windows';
    clock += 100;
    ctrl.handleChange('@reviewer [image-1.png] 看看');
    expect(mockRuntime.pressKeymap('mod+z')).toBe(true);
    expect(docSig().text).toBe('@reviewer [image-1.png]');
    expect(mockRuntime.pressKeymap('mod+y')).toBe(true);
    expect(docSig().text).toBe('@reviewer [image-1.png] 看看');
    expect(filesSig()).toEqual([image]);
  });
});
