import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, test } from 'vitest';
import { getModelBrandLogoCandidates, resolveModelBrand } from '../ui/src/lib/modelBrand';
import { getProviderLogoCandidates } from '../ui/src/lib/providerBrand';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const waferSvg = 'packages/ui/src/assets/provider-logos/wafer.ai.svg';
const waferPng = 'packages/nsh/assets/provider-logos/wafer.ai.png';

test('native provider logo graph bundles the Web artwork catalog with the original Wafer PNG', () => {
  // The shared Web asset intentionally keeps the original embedded artwork.
  expect(readFileSync(path.join(root, waferSvg), 'utf8')).toMatch(/<image\s[^>]*xlink:href="data:image\/png;base64,/);
  const directory = mkdtempSync(path.join(tmpdir(), 'opencode/nsh-provider-logo-'));
  try {
    const metafile = path.join(directory, 'graph.json');
    const result = spawnSync('bun', ['build', 'packages/nsh/chat-header-provider-logo.tsx', 'packages/nsh/provider-logo.tsx', '--target=browser', '--tree-shaking=false', '--external=nsh', '--external=nsh/*', `--outdir=${directory}`, `--metafile=${metafile}`], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const inputs = Object.keys(JSON.parse(readFileSync(metafile, 'utf8')).inputs);
    expect(inputs, 'NSH cannot draw the <image> embedded in this SVG').not.toContain(waferSvg);
    expect(inputs).toContain(waferPng);
    const webDirectory = 'packages/ui/src/assets/provider-logos';
    for (const file of readdirSync(path.join(root, webDirectory))) {
      if (!file.endsWith('.svg') || file === 'wafer.ai.svg') continue;
      const native = `packages/nsh/assets/provider-logos/${file}`;
      expect(inputs).toContain(native);
      expect(readFileSync(path.join(root, native)).equals(readFileSync(path.join(root, webDirectory, file))), file).toBe(true);
    }
    expect(inputs.some(file => file.includes('generate-provider-raster'))).toBe(false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('native Wafer raster is byte-identical to the original embedded PNG, with reproducible provenance', () => {
  const svg = readFileSync(path.join(root, waferSvg));
  const embedded = Buffer.from(svg.toString('utf8').match(/base64,([A-Za-z0-9+/=]+)"/)![1], 'base64');
  const png = readFileSync(path.join(root, waferPng));
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  expect(png.equals(embedded)).toBe(true);
  expect(digest(png)).toBe('0ea3f1cc96d0771be732e822a5844a0972c3f29eb68db96e54ee5d2238659050');
  expect(JSON.parse(readFileSync(path.join(root, 'packages/nsh/assets/provider-logos/wafer.ai.generated.json'), 'utf8'))).toEqual({
    schemaVersion: 1, generator: 'packages/nsh/scripts/generate-provider-raster.mjs',
    source: waferSvg, sourceSha256: digest(svg), output: waferPng, outputSha256: digest(png),
    bytes: 2004, pixelWidth: 93, pixelHeight: 92, svgViewport: [24, 24],
  });
  const check = spawnSync(process.execPath, ['packages/nsh/scripts/generate-provider-raster.mjs', '--check'], { cwd: root, encoding: 'utf8', timeout: 10_000 });
  expect(check.status, check.stdout + check.stderr).toBe(0);
});

type JsxNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function renderImageProps(tree: unknown): Record<string, unknown> {
  if (!tree || typeof tree !== 'object' || !('type' in tree)) throw new Error('Expected JSX node');
  const node = tree as JsxNode;
  if (node.type === 'If') {
    const when = typeof node.props.when === 'function' ? (node.props.when as () => unknown)() : node.props.when;
    return renderImageProps(when ? node.children[0] : node.props.else);
  }
  if (node.type === 'Image') return node.props;
  throw new Error(`Unexpected node type: ${String(node.type)}`);
}

function renderImageStyle(tree: unknown): Record<string, unknown> {
  return (renderImageProps(tree).style ?? {}) as Record<string, unknown>;
}

function loadNshLogoModule<T>(file: string, mocks: Record<string, unknown>): T {
  const source = ts.transpileModule(readFileSync(path.join(root, 'packages/nsh', file), 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' },
  }).outputText;
  const module = { exports: {} as T };
  const signal = <V,>(initial: V) => {
    let value = initial;
    return Object.assign(() => value, { set: (next: V) => { value = next; } });
  };
  const nsh = {
    Image: 'Image', Text: 'Text', View: 'View',
    computed: (fn: () => unknown) => fn,
    effect: () => {},
    platform: { desktop: true },
    reduceMotion: () => false,
    signal,
    token: (name: string) => `token:${name}`,
    untracked: <V,>(fn: () => V) => fn(),
  };
  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): JsxNode => ({ type, props: props ?? {}, children });
  const requireFn = (id: string) => {
    if (id === 'nsh') return nsh;
    if (id in mocks) return mocks[id];
    if (id.startsWith('./assets/')) return { default: id };
    throw new Error(`Unexpected import ${id} in ${file}`);
  };
  vm.runInNewContext(source, { exports: module.exports, module, require: requireFn, jsx, Fragment: 'Fragment', If: 'If' });
  return module.exports;
}

test('Gemini model and provider logos use monochrome foreground tint like peer brands', () => {
  const { NativeModelLogo } = loadNshLogoModule<typeof import('./chat-identity')>('chat-identity.tsx', {
    '../ui/src/lib/modelBrand': { getModelBrandLogoCandidates, resolveModelBrand },
    './Icon': { Icon: 'Icon' },
    './appearance': { nativeAgentPaletteTokens: () => undefined, nativeToolPaletteTokens: () => ({ foreground: '#111111' }) },
    './chat-identity-core': { nativeAgentPalette: () => ({ background: '#000' }) },
    './agent-avatar': { NativeAgentAvatar: 'NativeAgentAvatar', NativeAgentAvatarStack: 'NativeAgentAvatarStack' },
  });

  const geminiProps = renderImageProps(NativeModelLogo({ modelID: 'gemini-4-carbon', providerID: 'magpie-us/agy-tui', size: 16 }));
  const geminiStyle = (geminiProps.style ?? {}) as Record<string, unknown>;
  const claudeStyle = renderImageStyle(NativeModelLogo({ modelID: 'claude-sonnet-4-5', providerID: 'anthropic', size: 16 }));
  expect(geminiProps.src).toBe('./assets/model-icons/gemini.svg');
  expect(geminiStyle.tintColor).toBe('#111111');
  expect(geminiStyle.tintColor).toBe(claudeStyle.tintColor);

  const { NativeProviderLogo } = loadNshLogoModule<typeof import('./provider-logo')>('provider-logo.tsx', {
    './appearance-colors': { token: (name: string) => `token:${name}` },
    '../ui/src/lib/providerBrand': { getProviderLogoCandidates },
    './native-density': { nativeControlScale: 1 },
    './Icon': { Icon: 'Icon' },
    './provider-icon-catalog': { customProviderIcon: () => undefined },
  });

  const googleProviderProps = renderImageProps(NativeProviderLogo({ providerID: 'google', size: 16 }));
  expect(googleProviderProps.src).toBe('./assets/model-icons/gemini.svg');
  expect((googleProviderProps.style as Record<string, unknown>).tintColor).toBe('token:foreground');
  expect(renderImageStyle(NativeProviderLogo({ providerID: 'gemini', size: 16, color: '#222222' })).tintColor).toBe('#222222');
  expect(renderImageStyle(NativeProviderLogo({ providerID: 'openai', size: 16 })).tintColor).toBe('token:foreground');
  expect(renderImageStyle(NativeProviderLogo({ providerID: 'wafer.ai', size: 16 })).tintColor).toBe('token:foreground');
  for (const providerID of ['antigravity', 'agy', 'magpie-us/agy-tui', 'magpie-us%2Fagy-tui']) {
    const logo = NativeProviderLogo({ providerID, size: 16 });
    expect(renderImageProps(logo).src).toBe('./assets/provider-logos/antigravity.svg');
    expect(renderImageStyle(logo).tintColor).toBe('token:foreground');
  }
});
