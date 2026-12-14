import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { fileNonPreviewableArtwork, filePreviewUnavailableArtwork } from '../ui/src/lib/filePreviewUnavailableArtwork';
import { tasksAllDoneArtwork } from '../ui/src/lib/tasksAllDoneArtwork';

const root = path.dirname(fileURLToPath(import.meta.url));

type TestNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function jsx(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): TestNode {
  return { type, props: props ?? {}, children: children.flat(Infinity) };
}

function collectNodes(value: unknown): TestNode[] {
  if (Array.isArray(value)) return value.flatMap(collectNodes);
  if (!value || typeof value !== 'object' || !('type' in value)) return [];
  const node = value as TestNode;
  if (node.type === 'If') {
    if (node.props.when) return node.children.flatMap(collectNodes);
    const fallback = node.props.else;
    return typeof fallback === 'function' ? collectNodes(fallback()) : collectNodes(fallback);
  }
  return [node, ...node.children.flatMap(collectNodes)];
}

function loadDesktopIllustrations(options?: { dark?: boolean; reduceMotion?: boolean }) {
  const dark = options?.dark ?? true;
  const reduced = options?.reduceMotion ?? false;
  const motions: unknown[] = [];
  const keyframesCalls: Array<{ frames: number[]; opts: Record<string, unknown> }> = [];
  const palette = dark
    ? {
        dark: true,
        background: '#141414',
        foreground: '#F0F0F0',
        sidebar: '#1B1B1D',
        card: '#202020',
        muted: '#252525',
        mutedForeground: '#848484',
        border: 'rgba(255, 255, 255, 0.08)',
        error: '#BF616A',
        primary: '#2E7CF6',
      }
    : {
        dark: false,
        background: '#FFFFFF',
        foreground: '#1A1A1A',
        sidebar: '#F4F4F6',
        card: '#F4F4F7',
        muted: '#EBEBF0',
        mutedForeground: '#868585',
        border: 'rgba(0, 0, 0, 0.08)',
        error: '#DA1E28',
        primary: '#2E7CF6',
      };

  const modules: Record<string, unknown> = {
    nsh: {
      createMotion: () => ({ style: {}, play: (frames: unknown) => motions.push(frames), stop: () => {} }),
      createAnimatedValue: (initial: number) => ({
        value: initial,
        set(next: number) {
          this.value = next;
        },
        keyframes(frames: number[], opts: Record<string, unknown>) {
          keyframesCalls.push({ frames, opts });
          return Promise.resolve();
        },
        stop: () => Promise.resolve(),
      }),
      effect: (fn: () => void) => fn(),
      Image: 'Image',
      lifecycle: () => 'active',
      reduceMotion: () => reduced,
      Scroll: 'Scroll',
      signal: <T,>(initial: T) => {
        let value = initial;
        const fn = (() => value) as (() => T) & { set: (next: T) => void };
        fn.set = (next: T) => { value = next; };
        return fn;
      },
      Text: 'Text',
      View: 'View',
    },
    'nsh/base': { Button: 'Button' },
    '../ui/src/lib/filePreviewUnavailableArtwork': { fileNonPreviewableArtwork, filePreviewUnavailableArtwork },
    '../ui/src/lib/tasksAllDoneArtwork': { tasksAllDoneArtwork },
    './branding': { YuriMark: 'YuriMark' },
    './desktop-theme': {
      DESKTOP_BUTTON_ACTIVE_STYLE: {},
      desktopButtonHoverStyle: () => ({}),
      desktopButtonStyle: () => ({}),
      desktopPalette: () => palette,
    },
    './i18n': { t: (key: string) => key },
  };

  const source = readFileSync(path.join(root, 'desktop-illustrations.tsx'), 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: 'desktop-illustrations.tsx',
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
    },
  }).outputText;

  const exports: Record<string, unknown> = {};
  vm.runInNewContext(transpiled, {
    exports,
    jsx,
    If: 'If',
    require: (id: string) => {
      if (!(id in modules)) throw new Error(`Unexpected import in desktop-illustrations.tsx: ${id}`);
      return modules[id];
    },
  });

  return {
    mod: exports as typeof import('./desktop-illustrations'),
    motions,
    palette,
    keyframesCalls,
  };
}

function decodeSvgDataUri(uri: unknown): string {
  expect(typeof uri).toBe('string');
  const raw = uri as string;
  expect(raw.startsWith('data:image/svg+xml,')).toBe(true);
  return decodeURIComponent(raw.slice('data:image/svg+xml,'.length));
}

describe('desktop-illustrations artwork rendering', () => {
  it('seasonal ornament stays static when hidden or reduced motion is enabled', () => {
    for (const reduceMotion of [false, true]) {
      const { mod, palette, motions, keyframesCalls } = loadDesktopIllustrations({ reduceMotion });
      const render = (active: boolean) => collectNodes(mod.DesktopComposerHolly({ active: () => active }));
      expect(render(true)).toHaveLength(0);
      Object.assign(palette, { composerHolly: true });
      expect(render(false).length).toBeGreaterThan(0);
      expect(motions).toHaveLength(0);
      const nodes = render(true);
      expect(nodes.some(n => String(n.props.src).startsWith('data:image/png'))).toBe(true);
      expect(motions.length > 0).toBe(!reduceMotion);

      const garland = collectNodes(mod.DesktopSidebarFairyGarland({ active: () => true }));
      const garlandRoot = garland.find(n => n.props.testID === 'desktop-sidebar-garland');
      expect(garlandRoot).toBeDefined();
      const diorama = collectNodes(mod.DesktopSidebarFooterDiorama({ active: () => true }));
      const dioramaRoot = diorama.find(n => n.props.testID === 'desktop-sidebar-footer-diorama');
      expect(dioramaRoot).toBeDefined();
      expect(diorama.some(n => String(n.props.src).startsWith('data:image/png'))).toBe(true);
      expect(keyframesCalls.length > 0).toBe(!reduceMotion);

      const cottageNodes = collectNodes(mod.ChristmasCottage({ active: () => true }));
      const cottageRoot = cottageNodes.find(n => n.props.testID === 'desktop-christmas-cottage');
      const snowTrigger = nodes.find(n => n.props.testID === 'desktop-holly-snow-trigger');
      const bellTrigger = nodes.find(n => n.props.testID === 'desktop-holly-bell-trigger');
      const beforeClicks = motions.length;
      (snowTrigger?.props.onPress as (() => void) | undefined)?.();
      (bellTrigger?.props.onPress as (() => void) | undefined)?.();
      (garlandRoot?.props.onPress as (() => void) | undefined)?.();
      (dioramaRoot?.props.onPress as (() => void) | undefined)?.();
      (cottageRoot?.props.onPress as (() => void) | undefined)?.();
      expect(motions.length > beforeClicks).toBe(!reduceMotion);
    }
  });

  it('substitutes all theme tokens in DesktopFilePreviewError artwork for dark and light themes', () => {
    const darkCtx = loadDesktopIllustrations({ dark: true });
    const onRetry = vi.fn();
    const onSecondary = vi.fn();
    const darkNodes = collectNodes(
      darkCtx.mod.DesktopFilePreviewError({
        testID: 'err-root',
        message: 'boom',
        onRetry,
        retryTestID: 'err-retry',
        secondaryLabel: 'Open',
        secondaryTestID: 'err-open',
        onSecondary,
      }),
    );
    const darkImage = darkNodes.find(n => n.props.testID === 'file-preview-unavailable-artwork');
    expect(darkImage?.type).toBe('Image');
    expect(darkImage?.props.style).toMatchObject({ width: 120, height: 80 });
    expect(darkNodes.find(n => n.props.testID === 'err-retry')?.type).toBe('Button');
    expect(darkNodes.find(n => n.props.testID === 'err-open')?.type).toBe('Button');

    const darkSvg = decodeSvgDataUri(darkImage?.props.src);
    expect(darkSvg).toContain('viewBox="0 0 240 160"');
    expect(darkSvg).toContain(`fill="${darkCtx.palette.muted}"`);
    expect(darkSvg).toContain(`fill="${darkCtx.palette.card}"`);
    expect(darkSvg).toContain(`stroke="${darkCtx.palette.error}"`);
    expect(darkSvg).toContain(`stroke="${darkCtx.palette.mutedForeground}"`);
    expect(darkSvg).not.toContain('var(--');
    expect(darkSvg).not.toContain('currentColor');

    const lightCtx = loadDesktopIllustrations({ dark: false });
    const lightNodes = collectNodes(lightCtx.mod.DesktopFilePreviewError({ message: 'boom' }));
    const lightImage = lightNodes.find(n => n.props.testID === 'file-preview-unavailable-artwork');
    const lightSvg = decodeSvgDataUri(lightImage?.props.src);
    expect(lightSvg).toContain(`stroke="${lightCtx.palette.error}"`);
    expect(lightSvg).not.toBe(darkSvg);
  });

  it('serializes tasksAllDoneArtwork in DesktopTasksAllDoneEmpty with sidebar cutout color', () => {
    const { mod, palette } = loadDesktopIllustrations({ dark: true });
    const nodes = collectNodes(mod.DesktopTasksAllDoneEmpty({}));
    const artwork = nodes.find(n => n.props.testID === 'desktop-tasks-all-done-artwork');
    expect(artwork?.type).toBe('Image');
    expect(artwork?.props.style).toMatchObject({ width: 80, height: 80 });
    const svg = decodeSvgDataUri(artwork?.props.src);
    expect(svg).toContain('viewBox="0 0 120 120"');
    expect(svg).toContain(`stroke="${palette.mutedForeground}"`);
    expect(svg).toContain(`stroke="${palette.sidebar}"`);
    expect(svg).not.toContain('currentColor');

    const overrideNodes = collectNodes(mod.DesktopTasksAllDoneEmpty({ surfaceColor: '#FFFFFF' }));
    const overrideSvg = decodeSvgDataUri(
      overrideNodes.find(n => n.props.testID === 'desktop-tasks-all-done-artwork')?.props.src,
    );
    expect(overrideSvg).toContain('stroke="#FFFFFF"');
  });

  it('renders DesktopGuiPreviewLoading folded-document SVG, staggered line pulses, and View Source action', () => {
    const { mod, palette, keyframesCalls } = loadDesktopIllustrations({ dark: true, reduceMotion: false });
    const onViewSource = vi.fn();
    const nodes = collectNodes(mod.DesktopGuiPreviewLoading({ onViewSource }));
    const artworkBox = nodes.find(n => n.props.testID === 'desktop-gui-preview-loading-artwork');
    expect(artworkBox).toBeDefined();
    const img = nodes.find(n => n.type === 'Image');
    const docSvg = decodeSvgDataUri(img?.props.src);
    expect(docSvg).toContain('viewBox="0 0 80 80"');
    expect(docSvg).toContain('M23 9h23l13 13v43');
    expect(docSvg).toContain(`stroke="${palette.mutedForeground}"`);
    expect(nodes.find(n => n.props.testID === 'desktop-gui-preview-view-source')?.type).toBe('Button');
    expect(keyframesCalls.map(c => c.opts.delay)).toEqual([0, 200, 400]);

    const reducedCtx = loadDesktopIllustrations({ dark: false, reduceMotion: true });
    collectNodes(reducedCtx.mod.DesktopGuiPreviewLoading({}));
    expect(reducedCtx.keyframesCalls).toHaveLength(0);
  });

  it('renders DesktopChatEmptyState 140x140 YuriMark watermark and switches dictation ring accent on recording', () => {
    const { mod } = loadDesktopIllustrations({ dark: true });
    const chatEmptyNodes = collectNodes(mod.DesktopChatEmptyState({ bottomInset: 80 }));
    const logo = chatEmptyNodes.find(n => n.props.testID === 'desktop-chat-empty-logo');
    expect(logo?.type).toBe('YuriMark');
    expect(logo?.props.pixelSize).toBe(140);
    expect(logo?.props.opacity).toBe(0.2);
    expect(logo?.props.dark).toBe(true);

    const idleSvg = decodeSvgDataUri(
      mod.buildDesktopDictationRingArtworkUri({ stroke: '#F0F0F0', accent: '#2E7CF6', recording: false }),
    );
    expect(idleSvg).toContain('viewBox="0 0 144 144"');
    expect(idleSvg).toContain('stroke="#F0F0F0" stroke-width="0.75" stroke-dasharray="24 161.35"');
    expect(idleSvg).toContain('opacity="0.18"');

    const recordingSvg = decodeSvgDataUri(
      mod.buildDesktopDictationRingArtworkUri({ stroke: '#F0F0F0', accent: '#2E7CF6', recording: true }),
    );
    expect(recordingSvg).toContain('stroke="#2E7CF6" stroke-width="0.75" stroke-dasharray="24 161.35"');
    expect(recordingSvg).toContain('opacity="0.5"');
  });

  it('renders DesktopConnectingState SVG artwork, staggered pulse beads, reduced-motion fallback, and startup connecting ring', () => {
    const darkCtx = loadDesktopIllustrations({ dark: true });
    const nodes = collectNodes(
      darkCtx.mod.DesktopConnectingState({
        title: 'Connecting to DevBox…',
        description: '构建机 C++',
        overlay: true,
        bottomInset: 64,
        rightReserve: 240,
      }),
    );
    const img = nodes.find(n => n.type === 'Image');
    const svg = decodeSvgDataUri(img?.props.src);
    expect(svg).toContain('viewBox="0 0 240 160"');
    expect(svg).toContain(darkCtx.palette.muted);
    expect(svg).toContain(darkCtx.palette.card);
    expect(svg).toContain(darkCtx.palette.primary);
    expect(darkCtx.keyframesCalls).toHaveLength(3);
    expect(darkCtx.keyframesCalls.map(c => c.opts.delay)).toEqual([0, 220, 440]);

    const reducedCtx = loadDesktopIllustrations({ dark: false, reduceMotion: true });
    const compactNodes = collectNodes(
      reducedCtx.mod.DesktopConnectingState({ size: 'compact' }),
    );
    const compactImg = compactNodes.find(n => n.type === 'Image');
    expect(compactImg?.props.style).toEqual({ width: 114, height: 76 });
    expect(reducedCtx.keyframesCalls).toHaveLength(0);

    const ringSvg = decodeSvgDataUri(
      darkCtx.mod.buildDesktopStartupConnectingRingUri(darkCtx.palette),
    );
    expect(ringSvg).toContain('viewBox="0 0 188 188"');
    expect(ringSvg).toContain(darkCtx.palette.primary);
  });

  it('serializes DesktopGitCleanEmpty SVG artwork with theme palette and renders title + description', () => {
    const darkCtx = loadDesktopIllustrations({ dark: true });
    const nodes = collectNodes(darkCtx.mod.DesktopGitCleanEmpty({ compact: true }));
    const artwork = nodes.find(n => n.props.testID === 'git-clean-empty-artwork');
    expect(artwork?.type).toBe('Image');
    expect(artwork?.props.style).toEqual({ width: 92, height: 92 });
    const darkSvg = decodeSvgDataUri(artwork?.props.src);
    expect(darkSvg).toContain('viewBox="0 0 120 120"');
    expect(darkSvg).toContain(`fill="${darkCtx.palette.card}"`);
    expect(darkSvg).toContain(`stroke="${darkCtx.palette.success}"`);
    expect(darkSvg).not.toContain('currentColor');
    expect(darkSvg).not.toContain('var(--');
    const texts = nodes.filter(n => n.type === 'Text').map(n => n.children.join(''));
    expect(texts).toEqual(['gitView.empty.cleanTitle', 'gitView.empty.cleanDescription']);

    const lightCtx = loadDesktopIllustrations({ dark: false });
    const lightNodes = collectNodes(lightCtx.mod.DesktopGitCleanEmpty({}));
    const lightArtwork = lightNodes.find(n => n.props.testID === 'git-clean-empty-artwork');
    expect(lightArtwork?.props.style).toEqual({ width: 108, height: 108 });
    const lightSvg = decodeSvgDataUri(lightArtwork?.props.src);
    expect(lightSvg).toContain(`stroke="${lightCtx.palette.success}"`);
    expect(lightSvg).not.toBe(darkSvg);
  });

  it('serializes DesktopFileNonPreviewable SVG artwork with external/download badges and desktop actions', () => {
    const darkCtx = loadDesktopIllustrations({ dark: true });
    const onPrimary = vi.fn();
    const onSecondary = vi.fn();
    const onTertiary = vi.fn();
    const nodes = collectNodes(
      darkCtx.mod.DesktopFileNonPreviewable({
        testID: 'desktop-file-system-open-fallback',
        badge: 'external',
        title: 'YuriNative.apk',
        description: 'filesView.binary.desktopDescription',
        primaryLabel: 'filesView.binary.openSystemApp',
        primaryTestID: 'desktop-file-open-system-app',
        onPrimary,
        secondaryLabel: 'common.revealPath.finder',
        secondaryTestID: 'desktop-file-reveal-in-folder',
        onSecondary,
        tertiaryLabel: 'sidebarFilesTree.menu.copyPath',
        tertiaryTestID: 'desktop-file-copy-path',
        onTertiary,
      }),
    );
    const artwork = nodes.find(n => n.props.testID === 'file-non-previewable-artwork');
    expect(artwork?.type).toBe('Image');
    expect(artwork?.props.style).toEqual({ width: 128, height: 106 });
    const externalSvg = decodeSvgDataUri(artwork?.props.src);
    expect(externalSvg).toContain('viewBox="0 0 160 132"');
    expect(externalSvg).toContain(`fill="${darkCtx.palette.card}"`);
    expect(externalSvg).toContain(`stroke="${darkCtx.palette.foreground}"`);
    expect(externalSvg).not.toContain('currentColor');
    expect(externalSvg).not.toContain('var(--');

    const downloadSvg = decodeSvgDataUri(
      darkCtx.mod.buildDesktopFileNonPreviewableArtworkUri(darkCtx.palette, 'download'),
    );
    expect(downloadSvg).not.toBe(externalSvg);

    const lightCtx = loadDesktopIllustrations({ dark: false });
    const lightSvg = decodeSvgDataUri(
      lightCtx.mod.buildDesktopFileNonPreviewableArtworkUri(lightCtx.palette, 'external'),
    );
    expect(lightSvg).not.toBe(externalSvg);

    (nodes.find(n => n.props.testID === 'desktop-file-open-system-app')?.props.onPress as () => void)();
    (nodes.find(n => n.props.testID === 'desktop-file-reveal-in-folder')?.props.onPress as () => void)();
    (nodes.find(n => n.props.testID === 'desktop-file-copy-path')?.props.onPress as () => void)();
    expect(onPrimary).toHaveBeenCalledTimes(1);
    expect(onSecondary).toHaveBeenCalledTimes(1);
    expect(onTertiary).toHaveBeenCalledTimes(1);
  });
});

describe('desktop illustration adoption wiring', () => {
  it('wires Electron empty/error/loading artworks across desktop surfaces', () => {
    const sidebar = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');
    const guiPlugins = readFileSync(path.join(root, 'desktop-gui-plugins.tsx'), 'utf8');
    const workbench = readFileSync(path.join(root, 'desktop-workbench.tsx'), 'utf8');
    const changesWorkspace = readFileSync(path.join(root, 'chat-changes-workspace.tsx'), 'utf8');
    const chat = readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8');
    const onboarding = readFileSync(path.join(root, 'desktop-onboarding.tsx'), 'utf8');
    const chatModels = readFileSync(path.join(root, 'chat-models.tsx'), 'utf8');
    const voiceTest = readFileSync(path.join(root, 'settings-voice-test.tsx'), 'utf8');

    expect(sidebar).toContain('<DesktopTasksAllDoneEmpty');
    expect(sidebar).toContain('<DesktopConnectingState');
    expect(guiPlugins).toContain('<DesktopGuiPreviewLoading');
    expect(guiPlugins).toContain('<DesktopFilePreviewError');
    expect(workbench).toContain('testID="desktop-file-preview-error"');
    expect(workbench).toContain('testID="desktop-image-preview-error"');
    expect(workbench).toContain('testID="desktop-diff-preview-error"');
    expect(workbench).toContain('testID="desktop-browser-preview-error"');
    expect(workbench).toContain('<DesktopFileNonPreviewable');
    expect(workbench).toContain('<DesktopGitCleanEmpty');
    expect(changesWorkspace).toContain('<DesktopGitCleanEmpty');
    expect(workbench).toContain('onViewSource={() =>');
    expect(chat).toContain('<DesktopChatEmptyState');
    expect(chat).toContain('<DesktopConnectingState');
    expect(chat).toContain('<DesktopFileNonPreviewable');
    expect(onboarding).toContain('buildDesktopStartupConnectingRingUri');
    expect(chatModels).toContain("kind: 'connecting' as const");
    expect(voiceTest).toContain('testID="settings-voice-asr-ring-artwork"');
  });
});
