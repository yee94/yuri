import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { resolveContextPanelSessionExecution } from '../ui/src/components/layout/contextPanelSessionExecution';
import { nativeLayoutDensity } from './native-density';

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

const root = path.dirname(fileURLToPath(import.meta.url));

function loadBannerModule(os: 'ios' | 'android') {
  const exports: Record<string, (...args: never[]) => Node> = {};
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({
    type,
    props: props ?? {},
    children,
  });
  const source = readFileSync(path.join(root, 'chat-chrome-surfaces.tsx'), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
    },
  }).outputText;

  const iosSurface = {
    glassEffect: 'regular',
    borderRadius: 24,
    backgroundColor: 'transparent',
    backdropFilter: 'blur(20px)',
  };
  const androidSurface = {
    borderRadius: 24,
    backgroundColor: '#1a1a1a',
    borderWidth: 0.5,
    glassEffect: 'none',
    backdropFilter: 'none',
  };

  vm.runInNewContext(transpiled, {
    exports,
    jsx,
    If: 'If',
    Each: 'Each',
    require(id: string) {
      if (id === 'nsh') {
        return {
          View: 'View',
          Text: 'Text',
          token: (name: string) => (name === 'background' ? '#121212' : '#9ca3af'),
          platform: { os, desktop: false },
          reduceMotion: () => false,
          safeArea: () => ({ top: 0, bottom: 16, left: 0, right: 0 }),
          computed: <T>(read: () => T) => read,
          effect: () => {},
          untracked: <T>(read: () => T) => read(),
          cleanup: () => {},
          batch: <T>(work: () => T) => work(),
          signal: <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } }),
        };
      }
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './glass-surface') return { androidGlass: () => false };
      if (id === './android-composer-glass') return { AndroidComposerGlass: 'AndroidComposerGlass' };
      if (id === './desktop-chrome-slot') return { DesktopChromeSlot: 'DesktopChromeSlot' };
      if (id === './desktop-theme') return { mobileComposerFrostBorderStyle: () => ({}) };
      if (id === './composer-surface') {
        return {
          nativeComposerSurface: iosSurface,
          androidChatComposerSurface: () => androidSurface,
        };
      }
      if (id === './appearance') return { nativeDensity: () => nativeLayoutDensity(100, os) };
      if (id === '../ui/src/components/layout/contextPanelSessionExecution') {
        return { resolveContextPanelSessionExecution };
      }
      if (id === '../ui/src/components/ui/heightSnapPhysics') return {};
      if (id === './chat-identity') return { NativeAgentAvatar: 'NativeAgentAvatar', NativeModelLogo: 'NativeModelLogo' };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') {
        return {
          t: (key: string) => {
            if (key === 'chat.leaderKey.action.agent') return 'Agent';
            if (key === 'chat.leaderKey.action.model') return 'Model';
            return key;
          },
        };
      }
      throw new Error(`Unexpected dependency: ${id}`);
    },
  });

  return {
    NativeReadOnlyPromptBanner: exports.NativeReadOnlyPromptBanner as unknown as typeof import('./chat-chrome-surfaces').NativeReadOnlyPromptBanner,
    iosSurface,
    androidSurface,
  };
}

function collectNodes(node: unknown, out: Node[] = []): Node[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  const n = node as Node;
  if ('type' in n && 'props' in n && Array.isArray(n.children)) {
    out.push(n);
    if (n.type === 'If') {
      if (n.props.when) {
        for (const child of n.children) collectNodes(child, out);
      } else if (n.props.else) {
        const fallback = typeof n.props.else === 'function' ? (n.props.else as () => unknown)() : n.props.else;
        collectNodes(fallback, out);
      }
      return out;
    }
    for (const child of n.children) collectNodes(child, out);
  }
  return out;
}

describe('NativeReadOnlyPromptBanner floating liquid-glass layout and capabilities', () => {
  it('renders floating liquid glass on iOS without opaque background bar or wireframe border, and wires stop/settings/accessories', () => {
    const { NativeReadOnlyPromptBanner, iosSurface } = loadBannerModule('ios');
    const onHeight = vi.fn();
    const onStop = vi.fn();
    const onOpenSettings = vi.fn();
    const tree = NativeReadOnlyPromptBanner({
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          text: '',
          reasoning: '',
          tools: [],
          cards: [],
          files: [],
          error: '',
          agent: 'explore',
          providerID: 'openai',
          modelID: 'gpt-5',
        },
      ],
      modelName: () => 'GPT-5',
      onHeight,
      busy: true,
      onStop,
      onOpenSettings,
      accessories: { type: 'AccessoryStub', props: { testID: 'bg-work-stub' }, children: [] } as never,
    }) as unknown as Node;

    expect(tree.props.testID).toBe('read-only-prompt-banner');
    expect(tree.props.class).toBeUndefined();
    (tree.props.onLayout as (e: { bounds: { size: { height: number } } }) => void)({
      bounds: { size: { height: 104 } },
    });
    expect(onHeight).toHaveBeenCalledWith(104);

    const nodes = collectNodes(tree);
    const scrim = nodes.find(n => n.props.testID === 'read-only-prompt-scrim');
    expect(scrim?.props.style).toMatchObject({ top: -16, bottom: 0, pointerEvents: 'none' });

    const card = nodes.find(n => n.props.testID === 'read-only-prompt-card');
    expect(card?.props.style).toMatchObject(iosSurface);

    expect(nodes.some(n => n.props.testID === 'bg-work-stub')).toBe(true);
    expect(nodes.some(n => n.props.accessibilityLabel === 'Agent: Explore')).toBe(true);
    expect(nodes.some(n => n.props.accessibilityLabel === 'Model: GPT-5')).toBe(true);

    const stopBtn = nodes.find(n => n.props.testID === 'read-only-prompt-stop');
    expect(stopBtn).toBeDefined();
    (stopBtn?.props.onPress as () => void)();
    expect(onStop).toHaveBeenCalledTimes(1);

    const settingsBtn = nodes.find(n => n.props.testID === 'read-only-prompt-open-settings');
    expect(settingsBtn).toBeDefined();
    (settingsBtn?.props.onPress as () => void)();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('uses the Android flat composer surface without blur or glassEffect on Android', () => {
    const { NativeReadOnlyPromptBanner, androidSurface } = loadBannerModule('android');
    const tree = NativeReadOnlyPromptBanner({
      messages: [],
      modelName: () => '',
      onHeight: () => {},
      busy: false,
    }) as unknown as Node;

    const nodes = collectNodes(tree);
    const card = nodes.find(n => n.props.testID === 'read-only-prompt-card');
    expect(card?.props.style).toMatchObject(androidSurface);
    expect(nodes.some(n => n.props.testID === 'read-only-prompt-stop')).toBe(false);
    expect(nodes.some(n => n.props.testID === 'read-only-prompt-open-settings')).toBe(false);
  });

  it('renders only concise localized offline status without subagent copy or settings action when offline is true', () => {
    const { NativeReadOnlyPromptBanner } = loadBannerModule('ios');
    const onOpenSettings = vi.fn();
    const onStop = vi.fn();
    const tree = NativeReadOnlyPromptBanner({
      messages: [
        { id: 'u1', role: 'user', text: 'hi', agent: 'explore', modelID: 'gpt-5', providerID: 'openai' } as never,
      ],
      modelName: () => 'GPT-5',
      onHeight: () => {},
      busy: true,
      offline: true,
      onStop,
      onOpenSettings,
    }) as unknown as Node;

    const nodes = collectNodes(tree);
    expect(nodes.some(n => n.props.testID === 'read-only-prompt-open-settings')).toBe(false);
    expect(nodes.some(n => n.props.testID === 'read-only-prompt-stop')).toBe(false);
    expect(nodes.some(n => n.type === 'Icon' && n.props.name === 'cloud-off')).toBe(true);
    expect(nodes.some(n => n.type === 'Icon' && n.props.name === 'lock')).toBe(false);
    expect(nodes.some(n => n.type === 'Text' && n.children.includes('remoteProjects.state.offline'))).toBe(true);
    expect(nodes.some(n => n.type === 'Text' && n.children.includes('chat.container.readOnlySubagentPromptBanner'))).toBe(false);
  });
});

describe('DesktopChat read-only subagent composer column', () => {
  it('mounts read-only subagent banner inside the shared centered Liquid Glass composer column with adaptive scrim, stop action, settings link, and background work', () => {
    const chatSource = readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8');

    // No separate old opaque NativeReadOnlyPromptBanner mount outside the floating composer column.
    expect(chatSource).not.toContain('<NativeReadOnlyPromptBanner');

    // Applies read-only glass banner consistently across both workbench and primary session views.
    expect(chatSource).toContain('const showReadOnlySubagentBanner = () => session && !assistantSurface() && readOnlyPrompt();');

    // Adaptive scrim matches workbench elevated pane background vs main stage background.
    expect(chatSource).toMatch(
      /const bg = contextPanel\(\)\s*\?\s*\(p\(\)\.dark \? p\(\)\.card : p\(\)\.workspaceSurface\)\s*:\s*desktopStageOpaqueColor\(\);/,
    );

    // Read-only card reuses the exact desktop Liquid Glass composer surface, stop button, and chat settings deep-link.
    expect(chatSource).toMatch(
      /testID="read-only-prompt-banner"[\s\S]*?\.\.\.desktopGlassComposerStyle\(DESKTOP_GEOMETRY\.composerRadius\)/,
    );
    expect(chatSource).toMatch(
      /testID="read-only-prompt-open-settings"[\s\S]*?desktopOpenSettings\(\{\s*page:\s*'chat',\s*target:\s*'chat\.subagent-read-only-banner'\s*\}\)/,
    );
    expect(chatSource).toMatch(
      /testID="read-only-prompt-banner"[\s\S]*?<If when=\{chat\.busy\(\)\}>[\s\S]*?<DesktopComposerStopButton size=\{28\} \/>/,
    );

    // Shared floating column retains background work and history indicators for read-only subagent sessions.
    const columnStart = chatSource.indexOf('testID="desktop-composer-scrim"');
    const bannerIdx = chatSource.indexOf('testID="read-only-prompt-banner"');
    const bgWorkIdx = chatSource.indexOf('<NativeChatBackgroundWork', columnStart);
    expect(columnStart).toBeGreaterThan(-1);
    expect(bgWorkIdx).toBeGreaterThan(columnStart);
    expect(bannerIdx).toBeGreaterThan(bgWorkIdx);
  });
});
