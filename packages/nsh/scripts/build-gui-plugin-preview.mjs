#!/usr/bin/env node
import { build } from 'vite';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.length > 2 || (args.length && (args[0] !== '--out' || !args[1]))) throw new Error('Usage: node packages/nsh/scripts/build-gui-plugin-preview.mjs [--out directory]');
const output = path.resolve(args[1] ?? path.join(packageRoot, '.nsh/gui-plugin-preview'));
await mkdir(output, { recursive: true });
// Existing local dependencies only; never invokes npm, package install or NSH.
await build({
  configFile: false,
  root: packageRoot,
  resolve: { alias: { '@': path.resolve(packageRoot, '../ui/src') }, conditions: ['browser'], dedupe: ['solid-js', 'react', 'react-dom'] },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  plugins: [{
    name: 'nsh-gui-content-only',
    generateBundle() {
      const forbidden = [
        '../ui/src/App.tsx', '../ui/src/main.tsx', '../ui/src/components/MobileApp.tsx',
        '../web/src/main.tsx', 'App.tsx', 'application.tsx', 'runtime.ts', 'state.ts',
        'gui-apps.ts', 'gui-apps-sheet.tsx', 'gui-plugin-native-context-factory.ts',
      ].map(file => path.resolve(packageRoot, file));
      for (const id of this.getModuleIds()) if (forbidden.includes(id.split('?', 1)[0])) throw new Error('Main application entered GUI content bundle');
    },
  }],
  build: {
    outDir: output, emptyOutDir: false, minify: true, sourcemap: false,
    lib: { entry: path.join(packageRoot, 'gui-plugin-entry.ts'), name: 'YuriGuiPluginPreview', formats: ['iife'], fileName: () => 'assets/entry.js' },
    rollupOptions: { output: { assetFileNames: 'assets/[name][extname]' } },
  },
});
const css = `
html,body{height:100%;margin:0;min-width:0;overscroll-behavior-x:contain}
body{background:var(--background);color:var(--foreground);font-family:var(--font-sans,system-ui)}
#gui-plugin-root{height:100%;margin:0;min-width:0;display:flex;flex-direction:column}
.gui-toolbar,.gui-actions,.gui-actions>div{display:flex;align-items:center;gap:.25rem}
.gui-toolbar{position:relative;z-index:30;flex:none;min-height:3.5rem;box-sizing:border-box;padding:.25rem .75rem;white-space:nowrap}
.gui-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.gui-actions{position:relative;z-index:30}
.gui-actions:empty{display:none}
#gui-plugin-root>.gui-toolbar>.gui-mode-toggle,#gui-plugin-root>.gui-toolbar>.gui-close,.gui-actions>button,.gui-actions>*>button:not([role=menuitem]){flex:none;display:grid;place-items:center;box-sizing:border-box;width:36px;height:36px;min-width:36px;min-height:36px;padding:0;border:0!important;border-radius:var(--radius);background:transparent!important;box-shadow:none!important;color:var(--foreground)!important}
#gui-plugin-root>.gui-toolbar>.gui-mode-toggle:active,#gui-plugin-root>.gui-toolbar>.gui-close:active,.gui-actions>button:active,.gui-actions>*>button:not([role=menuitem]):active{background:var(--accent)!important}
#gui-plugin-root>.gui-toolbar>button>svg,.gui-actions>button svg,.gui-actions>*>button:not([role=menuitem]) svg{width:18px;height:18px;stroke-width:1.8}
.gui-content{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;overflow:auto;overscroll-behavior-x:contain}
.gui-content>*{min-height:0}
.gui-source{flex:1;min-height:0;overflow:auto;overscroll-behavior-x:contain}
.gui-source{margin:0;padding:.75rem;white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--font-mono,monospace)}
#gui-plugin-root>.gui-content[hidden],#gui-plugin-root>.gui-source[hidden],#gui-plugin-root>.gui-toolbar>button[hidden]{display:none!important}
#gui-plugin-root>.gui-toolbar>button{flex:none;font:inherit;color:var(--foreground);background:var(--surface-muted);border:0;border-radius:var(--radius);padding:.5rem;min-height:36px;min-width:36px}
#gui-plugin-root>.gui-status:empty{display:none}
`;
// Use already-vendored, licensed font bytes; never fetch a font/CDN at build or
// let WebKit silently reach the network. The source manifest owns provenance.
const fontRoot = path.join(packageRoot, 'assets/fonts/jetbrains-mono');
const fontManifest = JSON.parse(await readFile(path.join(fontRoot, 'manifest.json'), 'utf8'));
const fonts = { 'JetBrainsMono-Regular.ttf': [400, 'normal'], 'JetBrainsMono-Medium.ttf': [500, 'normal'], 'JetBrainsMono-SemiBold.ttf': [600, 'normal'], 'JetBrainsMono-Bold.ttf': [700, 'normal'], 'JetBrainsMono-Italic.ttf': [400, 'italic'], 'JetBrainsMono-BoldItalic.ttf': [700, 'italic'] };
await mkdir(path.join(output, 'assets/fonts'), { recursive: true });
let fontCSS = '';
for (const [name, [weight, style]] of Object.entries(fonts)) {
  const bytes = await readFile(path.join(fontRoot, name));
  if (createHash('sha256').update(bytes).digest('hex') !== fontManifest.sha256[name]) throw new Error('Font provenance mismatch: ' + name);
  await writeFile(path.join(output, 'assets/fonts', name), bytes);
  fontCSS += `@font-face{font-family:"JetBrains Mono";font-weight:${weight};font-style:${style};font-display:swap;src:url("/assets/fonts/${name}") format("truetype")}\n`;
}
const license = await readFile(path.join(fontRoot, 'OFL.txt'));
if (createHash('sha256').update(license).digest('hex') !== fontManifest.sha256['OFL.txt']) throw new Error('Font license mismatch');
await writeFile(path.join(output, 'assets/fonts/OFL.txt'), license);
await writeFile(path.join(output, 'assets/surface.css'), fontCSS + css);
await writeFile(path.join(output, 'assets/file-types.svg'), await readFile(path.resolve(packageRoot, '../ui/src/assets/icons/file-types/sprite.svg')));
// A real application entry invokes the actual host factory; no report/plugin data.
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/surface.css"></head><body><main id="gui-plugin-root"></main><script src="/assets/entry.js"></script><script>(function(){var port=YuriGuiPluginPreview.nativeGuiPluginPort(window);var storagePrompt=YuriGuiPluginPreview.nshWebViewStoragePrompt(window);YuriGuiPluginPreview.startGuiPluginPreview({window:window,port:port,storagePrompt:storagePrompt}).catch(function(){port.postMessage({name:'intent'}).then(function(intent){return intent&&intent.expectedHost?port.postMessage({name:'state',expectedHost:intent.expectedHost,phase:'error'}):undefined}).catch(function(){})})})()</script></body></html>`;
await writeFile(path.join(output, 'index.html'), html);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8' };
const assets = {};
async function enumerate(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) { await enumerate(file); continue; }
    const name = '/' + path.relative(output, file).split(path.sep).join('/');
    if (name === '/manifest.json') continue;
    if (!entry.isFile() || !(name === '/index.html' || name.startsWith('/assets/'))) throw new Error('Unexpected staged asset: ' + name);
    const contentType = mime[path.extname(name)];
    if (!contentType) throw new Error('Missing asset MIME: ' + name);
    const bytes = await readFile(file), info = await stat(file);
    if (info.size > 8 * 1024 * 1024) throw new Error('Asset exceeds native limit: ' + name);
    assets[name] = { mime: contentType, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
}
await enumerate(output);
if (Object.values(assets).reduce((sum, asset) => sum + asset.bytes, 0) > 32 * 1024 * 1024) throw new Error('Assets exceed native total limit');
await writeFile(path.join(output, 'manifest.json'), JSON.stringify({ version: 1, entry: '/index.html', assets }, null, 2) + '\n');
console.log('GUI preview staged: ' + output);
