#!/usr/bin/env node
import { build } from 'vite';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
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
:root{--gui-glass-fill:rgb(255 255 255/.78);--gui-glass-menu-fill:rgb(255 255 255/.84);--gui-glass-highlight:rgb(255 255 255/.82);--gui-glass-sheen:linear-gradient(135deg,rgb(255 255 255/.52),transparent 44%,transparent 72%,rgb(255 255 255/.2));--gui-glass-menu-sheen:linear-gradient(155deg,rgb(255 255 255/.4),transparent 48%,rgb(255 255 255/.14));--gui-glass-blur:blur(22px) saturate(1.45);--gui-glass-shadow:0 0 0 .5px rgb(0 0 0/.1),0 4px 18px -2px rgb(0 0 0/.16),0 1px 3px rgb(0 0 0/.08),inset 0 1px 0 var(--gui-glass-highlight),inset 0 0 0 .5px rgb(255 255 255/.65);--gui-glass-menu-shadow:0 0 0 .5px rgb(0 0 0/.1),0 12px 32px -6px rgb(0 0 0/.18),0 2px 6px -1px rgb(0 0 0/.08),inset 0 1px 0 var(--gui-glass-highlight);--gui-glass-hover:rgb(0 0 0/.07);--gui-glass-active:rgb(0 0 0/.12);--gui-glass-divider:rgb(0 0 0/.08)}
@supports (color:light-dark(white,black)){:root{--gui-glass-fill:light-dark(rgb(255 255 255/.78),rgb(36 36 42/.72));--gui-glass-menu-fill:light-dark(rgb(255 255 255/.84),rgb(30 30 36/.82));--gui-glass-highlight:light-dark(rgb(255 255 255/.82),rgb(255 255 255/.18));--gui-glass-hover:light-dark(rgb(0 0 0/.07),rgb(255 255 255/.11));--gui-glass-active:light-dark(rgb(0 0 0/.12),rgb(255 255 255/.17));--gui-glass-divider:light-dark(rgb(0 0 0/.08),rgb(255 255 255/.1))}}
:root.dark,:root[data-theme="dark"]{--gui-glass-fill:rgb(36 36 42/.72);--gui-glass-menu-fill:rgb(30 30 36/.82);--gui-glass-highlight:rgb(255 255 255/.18);--gui-glass-sheen:linear-gradient(135deg,rgb(255 255 255/.14),transparent 44%,transparent 72%,rgb(255 255 255/.05));--gui-glass-menu-sheen:linear-gradient(155deg,rgb(255 255 255/.1),transparent 48%,rgb(255 255 255/.04));--gui-glass-blur:blur(22px) saturate(1.35);--gui-glass-shadow:0 0 0 .5px rgb(255 255 255/.14),0 8px 24px -4px rgb(0 0 0/.42),0 2px 6px rgb(0 0 0/.24),inset 0 1px 0 var(--gui-glass-highlight),inset 0 0 0 .5px rgb(255 255 255/.08);--gui-glass-menu-shadow:0 0 0 .5px rgb(255 255 255/.14),0 16px 40px -6px rgb(0 0 0/.52),0 2px 8px -1px rgb(0 0 0/.28),inset 0 1px 0 var(--gui-glass-highlight);--gui-glass-hover:rgb(255 255 255/.11);--gui-glass-active:rgb(255 255 255/.17);--gui-glass-divider:rgb(255 255 255/.1)}
@media (prefers-reduced-transparency:reduce){:root,:root.dark,:root[data-theme="dark"]{--gui-glass-fill:var(--surface-elevated,var(--background));--gui-glass-menu-fill:var(--surface-elevated,var(--background));--gui-glass-sheen:none;--gui-glass-menu-sheen:none;--gui-glass-blur:none}}
@media (prefers-reduced-motion:reduce){.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"]),body>:is([role="menu"],[data-slot="dropdown-menu-content"]){animation:none}}
@keyframes guiGlassMenuIn{from{opacity:0;transform:translateY(-4px) scale(.96)}to{opacity:1;transform:translateY(0) scale(1)}}
html,body{height:100%;margin:0;min-width:0;overscroll-behavior-x:contain}
body{background:var(--background);color:var(--foreground);font-family:var(--font-sans,system-ui)}
#gui-plugin-root{position:relative;height:100%;margin:0;min-width:0;display:flex;flex-direction:column}
.gui-toolbar,.gui-actions,.gui-actions>div{display:flex;align-items:center;gap:.25rem}
.gui-actions>div{position:relative}
.gui-toolbar{position:relative;z-index:30;flex:none;min-height:3.5rem;box-sizing:border-box;padding:.25rem .75rem;white-space:nowrap}
.gui-toolbar.gui-toolbar-floating{position:absolute;top:12px;right:24px;z-index:30;min-height:0;padding:3px;gap:2px;border-radius:999px}
.gui-toolbar.gui-toolbar-floating:empty{display:none}
.gui-toolbar.gui-toolbar-native-hosted{position:fixed!important;top:-9999px!important;left:-9999px!important;opacity:0!important;pointer-events:none!important;visibility:hidden!important}
.gui-toolbar.gui-toolbar-floating::before{content:"";position:absolute;inset:0;z-index:0;border-radius:999px;pointer-events:none;background-color:var(--gui-glass-fill);background-image:var(--gui-glass-sheen);box-shadow:var(--gui-glass-shadow);-webkit-backdrop-filter:var(--gui-glass-blur);backdrop-filter:var(--gui-glass-blur)}
.gui-toolbar.gui-toolbar-floating>*{position:relative;z-index:1}
.gui-toolbar.gui-toolbar-floating .gui-actions,.gui-toolbar.gui-toolbar-floating .gui-actions>div{gap:2px;margin:0;padding:0}
.gui-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.gui-actions{position:relative;z-index:30}
.gui-actions:empty{display:none}
#gui-plugin-root>.gui-toolbar>.gui-mode-toggle,#gui-plugin-root>.gui-toolbar>.gui-close,#gui-plugin-root>.gui-toolbar>.gui-actions details>summary,#gui-plugin-root>.gui-toolbar>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button){flex:none;display:grid;place-items:center;box-sizing:border-box;width:36px;height:36px;min-width:36px;min-height:36px;padding:0;border:0!important;border-radius:var(--radius);background:transparent!important;box-shadow:none!important;color:var(--foreground)!important}
#gui-plugin-root>.gui-toolbar>.gui-mode-toggle:active,#gui-plugin-root>.gui-toolbar>.gui-close:active,#gui-plugin-root>.gui-toolbar>.gui-actions details>summary:active,#gui-plugin-root>.gui-toolbar>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button):active{background:var(--accent)!important}
#gui-plugin-root>.gui-toolbar>button>svg,#gui-plugin-root>.gui-toolbar>.gui-actions details>summary svg,#gui-plugin-root>.gui-toolbar>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button) svg{width:18px;height:18px;stroke-width:1.8}
#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-mode-toggle,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions details>summary,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button){width:30px;height:30px;min-width:30px;min-height:30px;padding:0!important;border-radius:999px!important;border:0!important;background:transparent!important;box-shadow:none!important;color:var(--foreground)!important;cursor:pointer;transition:background-color .14s ease,transform .12s ease}
#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-retry{height:30px;min-height:30px;min-width:0;padding:0 10px;border-radius:999px;border:0!important;background:transparent!important;color:var(--foreground)!important;font-size:12px;cursor:pointer;transition:background-color .14s ease,transform .12s ease}
#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-mode-toggle:hover,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-retry:hover,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions details>summary:hover,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button):hover{background:var(--gui-glass-hover)!important}
#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-mode-toggle:active,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-retry:active,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions details>summary:active,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button):active{background:var(--gui-glass-active)!important;transform:scale(.93)}
#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions details[open]>summary,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button)[aria-expanded="true"]{background:var(--gui-glass-active)!important}
#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-mode-toggle:focus-visible,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-retry:focus-visible,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions details>summary:focus-visible,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button):focus-visible{outline:2px solid var(--interactive-focus-ring,var(--ring,var(--foreground)))!important;outline-offset:1px}
#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>button>svg,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions details>summary svg,#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button) svg{width:16px;height:16px;stroke-width:1.8}
#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)),.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)),body>:is([role="menu"],[data-slot="dropdown-menu-content"]){z-index:50;margin-top:6px;min-width:152px;max-width:calc(100vw - 32px);padding:4px!important;border:0!important;border-radius:14px!important;background-color:var(--gui-glass-menu-fill)!important;background-image:var(--gui-glass-menu-sheen)!important;box-shadow:var(--gui-glass-menu-shadow)!important;-webkit-backdrop-filter:var(--gui-glass-blur)!important;backdrop-filter:var(--gui-glass-blur)!important;color:var(--foreground)!important;transform-origin:top right;animation:guiGlassMenuIn .16s cubic-bezier(.16,1,.3,1)}
#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary))[hidden],.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary))[hidden],body>:is([role="menu"],[data-slot="dropdown-menu-content"])[hidden]{display:none!important}
#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"]),#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"]),body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is(button,[role="menuitem"]){display:flex;align-items:center;gap:8px;width:100%!important;height:auto!important;min-width:0!important;min-height:32px!important;box-sizing:border-box;padding:7px 10px!important;border:0!important;border-radius:9px!important;background:transparent!important;box-shadow:none!important;color:var(--foreground)!important;font:inherit;font-size:13px;line-height:1.35;text-align:left;white-space:nowrap;cursor:pointer;transform:none!important;transition:background-color .12s ease}
#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"]):hover,#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"]):focus-visible,#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"])[data-highlighted],body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is(button,[role="menuitem"]):hover,body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is(button,[role="menuitem"]):focus-visible,body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is(button,[role="menuitem"])[data-highlighted]{background:var(--gui-glass-hover)!important;outline:none!important}
#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"]):active,body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is(button,[role="menuitem"]):active{background:var(--gui-glass-active)!important}
#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"])[disabled],#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"])[aria-disabled="true"],body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is(button,[role="menuitem"])[disabled],body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is(button,[role="menuitem"])[aria-disabled="true"]{opacity:.45!important;cursor:default}
#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is(button,[role="menuitem"]) svg,body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is(button,[role="menuitem"]) svg{width:15px!important;height:15px!important;flex:none}
#gui-plugin-root>.gui-toolbar>.gui-actions :is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary)) :is([role="separator"],hr),body>:is([role="menu"],[data-slot="dropdown-menu-content"]) :is([role="separator"],hr){height:.5px!important;border:0!important;margin:4px 6px!important;background:var(--gui-glass-divider)!important}
.gui-content{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;overflow:auto;overscroll-behavior-x:contain}
.gui-content>*{min-height:0}
.gui-source{flex:1;min-height:0;overflow:auto;overscroll-behavior-x:contain}
.gui-source{margin:0;padding:.75rem;white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--font-mono,monospace)}
#gui-plugin-root>.gui-content[hidden],#gui-plugin-root>.gui-source[hidden],#gui-plugin-root>.gui-toolbar>button[hidden]{display:none!important}
#gui-plugin-root>.gui-toolbar>button{flex:none;font:inherit;color:var(--foreground);background:var(--surface-muted);border:0;border-radius:var(--radius);padding:.5rem;min-height:36px;min-width:36px}
#gui-plugin-root>.gui-status:empty{display:none}
html.gui-mode-work-status,html.gui-mode-work-status body,body.gui-mode-work-status{height:auto!important;min-height:0!important;overflow:hidden!important;background:transparent!important;font-size:13px;-webkit-font-smoothing:antialiased}
#gui-plugin-root.gui-mode-work-status{height:auto!important;min-height:0!important;overflow:hidden!important;background:transparent!important;--radius-sm:6px}
#gui-plugin-root.gui-mode-work-status[data-placement="popover"]{--interactive-hover:var(--gui-glass-hover)}
#gui-plugin-root.gui-mode-work-status>.gui-content{flex:0 0 auto!important;height:auto!important;min-height:0!important;max-height:600px;overflow:auto;gap:2px;background:transparent!important}
.gui-work-status-entry{min-width:0}
.gui-work-status-entry:empty{display:none}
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
const rawLicense = await readFile(path.join(fontRoot, 'OFL.txt'));
const license = Buffer.from(rawLicense.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
if (createHash('sha256').update(license).digest('hex') !== fontManifest.sha256['OFL.txt']) throw new Error('Font license mismatch');
await writeFile(path.join(output, 'assets/fonts/OFL.txt'), license);
const fullSurfaceCSS = fontCSS + css;
const cssHash = createHash('sha256').update(fullSurfaceCSS).digest('hex').slice(0, 10);
const hashedSurfaceName = `surface-${cssHash}.css`;
for (const entry of await readdir(path.join(output, 'assets'))) {
  if (/^surface-[0-9a-f]{10}\.css$/.test(entry) && entry !== hashedSurfaceName) {
    await rm(path.join(output, 'assets', entry), { force: true });
  }
}
await writeFile(path.join(output, 'assets/surface.css'), fullSurfaceCSS);
await writeFile(path.join(output, 'assets', hashedSurfaceName), fullSurfaceCSS);
await writeFile(path.join(output, 'assets/file-types.svg'), await readFile(path.resolve(packageRoot, '../ui/src/assets/icons/file-types/sprite.svg')));
const entryBytes = await readFile(path.join(output, 'assets/entry.js'));
const entryHash = createHash('sha256').update(entryBytes).digest('hex').slice(0, 10);
const hashedEntryName = `entry-${entryHash}.js`;
for (const entry of await readdir(path.join(output, 'assets'))) {
  if (/^entry-[0-9a-f]{10}\.js$/.test(entry) && entry !== hashedEntryName) {
    await rm(path.join(output, 'assets', entry), { force: true });
  }
}
await writeFile(path.join(output, 'assets', hashedEntryName), entryBytes);
// A real application entry invokes the actual host factory; no report/plugin data.
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script>if(location.search.indexOf('mode=work-status')!==-1)document.documentElement.classList.add('gui-mode-work-status')</script><link rel="stylesheet" href="/assets/${hashedSurfaceName}"></head><body><main id="gui-plugin-root"></main><script src="/assets/${hashedEntryName}"></script><script>(function(){var port=YuriGuiPluginPreview.nativeGuiPluginPort(window);var storagePrompt=YuriGuiPluginPreview.nshWebViewStoragePrompt(window);YuriGuiPluginPreview.startGuiPluginPreview({window:window,port:port,storagePrompt:storagePrompt}).catch(function(){port.postMessage({name:'intent'}).then(function(intent){return intent&&intent.expectedHost?port.postMessage({name:'state',expectedHost:intent.expectedHost,phase:'error'}):undefined}).catch(function(){})})})()</script></body></html>`;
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
