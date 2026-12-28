import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { GuiWorkStatusWireInput } from './gui-plugin-preview';

const root = path.dirname(fileURLToPath(import.meta.url));
const artifact = mkdtempSync(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'gui-raw-sdk-artifact-'));
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
let close: (() => void) | undefined;
beforeEach(() => { vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw Error('Direct network forbidden in artifact fixture'); }); });
afterEach(() => { close?.(); close = undefined; document.body.replaceChildren(); Reflect.deleteProperty(globalThis, '__guiArtifact'); vi.restoreAllMocks(); });
beforeAll(() => {
  const result = spawnSync('node', ['packages/nsh/scripts/build-gui-plugin-preview.mjs', '--out', artifact], { cwd: path.resolve(root, '../..'), encoding: 'utf8', timeout: 60_000 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const code = `const G=require('@opencode/plugin/gui'), S=require('solid-js'), E=require('effect');
module.exports.default=G.Plugin.define({setup(ctx){
 const counts=globalThis.__guiArtifact;
 counts.setup++;
 if(counts.exercise){
  counts.devicePromises.push(ctx.system.copy('literal 原文').then(()=>counts.copied=true));
  ctx.system.openExternal('https://example.invalid/help');
  const toast=ctx.toast.show({title:'Literal <b>toast</b>',persistent:true});toast.dismiss();
  counts.devicePromises.push(ctx.system.save({name:'report.html',content:'<p>literal 原文</p>'}).then(value=>counts.saved=value));
  for(const method of ['exportPDF','exportLongImage']){
   const live=ctx.use(G.Contract.define(method==='exportPDF'?'yuri.exportPDF':'yuri.exportLongImage'));
   S.createEffect(()=>{const current=live();if(current.status!=='active'||counts.started[method])return;counts.started[method]=true;
    counts.devicePromises.push(current.value[method]({filename:'report',snapshot:{html:'<p>static snapshot</p>',width:300,height:900}}).then(value=>counts.exported[method]=value.status,error=>counts.exported[method]=error.code));
   });
  }
 }
 const store=ctx.storage.store('count',{schema:E.Schema.Struct({count:E.Schema.Number}),initial:{count:0}});
 store.set({count:store.value.count+1}); counts.persisted=store.value.count;
 S.onCleanup(()=>counts.cleanup++);
 ctx.add(G.Registry.define('yuri.page'),{id:'overview',title:'Overview',icon:'window',render(){
  const pages=ctx.use(G.Contract.define('yuri.pages'))();
  if(pages.status!=='active'||pages.value.current()!=='overview')throw Error('Page scope unavailable');
  counts.pageRender++; const node=document.createElement('output'); node.textContent='Real page';
  node.onclick=()=>{ counts.pageOpen=pages.value.open('details'); }; return node;
 }});
 ctx.add(G.Registry.define('yuri.page'),{id:'secondary',title:'Secondary',render(){throw Error('Broken page');}});
 ctx.add(G.Registry.define('yuri.page'),{id:'details',title:'Details',render(){
  const node=document.createElement('output'); node.textContent='Details page'; return node;
 }});
 ctx.add(G.LinkHandler,{match:l=>l.href.endsWith('.report.json'),open(l){ctx.layout.open(ctx.id+':'+l.href,ctx.sessions.current())}});
  ctx.add(G.Panel,{id:'report',region:'side',mobile:{title:'Reports',kind:'menu'},list:i=>i.open.map(p=>({id:p,title:p,file:p})),render(props){
   counts.render++; counts.options=G.usePlugin().options.message==='synthetic-in-memory';
   const node=document.createElement('output');
   ctx.use(G.Contract.define('yuri.previewActions'))().value.register({element:node,capture:async()=>({}),render(){
     const button=document.createElement('button');button.textContent='Plugin action';return button;
   }});
  S.createEffect(()=>{const file=props.screen.file.get(props.tab.file); if(file?.loaded)node.textContent=file.content.content});
  void props.screen.file.sync(props.tab.file).catch(()=>{});
  void props.screen.file.search('report').then(rows=>counts.search=rows[0]);
  void ctx.client.rpc.call({rpcID:'synthetic.contract',method:'read',input:{exact:true}}).then(()=>counts.rpc++);
  S.onCleanup(()=>counts.unmount++); return node;
 }});
}});`;

async function launch(disabled: boolean, failStorage = false, delayed?: { wait: Promise<void>; waiting(): void; states: unknown[] }, deviceOutcome?: 'saved' | 'cancelled' | 'error', response: { inventory?: 'empty' | 'malformed' | 'throw'; bundle?: 'malformed' | 'throw'; locationEnvelope?: boolean; customCode?: string; bundleProvider?: () => { code: string; revision: string; options: Record<string, unknown> } } = {}, documentMode?: { intent?: Record<string, unknown>; network?: unknown; closeLabel?: string; workStatus?: GuiWorkStatusWireInput; nativePreviewControls?: boolean }) {
  const exports: unknown = new Function(readFileSync(path.join(artifact, 'assets/entry.js'), 'utf8') + ';return YuriGuiPluginPreview;')();
  if (!record(exports) || typeof exports.startGuiPluginPreview !== 'function') throw Error('Missing actual entry');
  const root = document.createElement('main'); root.id = 'gui-plugin-root'; document.body.append(root);
  const scope = { hostID: 'synthetic-device', lease: 'synthetic-lease' };
  const preferenceKey = 'yuri.inst.c3ludGhldGljLWRldmljZQ.gui-plugins.disabled';
  const storage = new Map<string, string>([[preferenceKey, JSON.stringify(disabled ? ['synthetic-plugin'] : [])]]);
  const calls: { method: string; route: string; body?: string }[] = [];
  const states: unknown[] = delayed?.states ?? [];
  const counts = { setup: 0, persisted: 0, cleanup: 0, render: 0, unmount: 0, pageRender: 0, pageOpen: false, shortcutRan: 0, options: false, rpc: 0, search: '', exercise: !!deviceOutcome,
    devicePromises: [] as Promise<unknown>[], deviceMethods: [] as string[], syncMethods: [] as string[], copied: false, saved: false,
    started: {} as Record<string, boolean>, exported: {} as Record<string, string>, actionClicks: [] as string[] };
  Reflect.set(globalThis, '__guiArtifact', counts);
  const catalog: unknown[] = [];
  const heights: unknown[] = [];
  const previewActions: unknown[] = [];
  const result: unknown = await exports.startGuiPluginPreview({ window,
    port: { async postMessage(input: Record<string, unknown>) {
      if (input.name === 'bootstrap') return { runtimeKey: 'synthetic-device', preferenceKey, locale: 'en', mode: 'dark', themeCSS: ':root { --foreground: rgb(222,222,222); }',
        labels: { loading: 'Synthetic loading', failed: 'Synthetic error', retry: 'Synthetic retry', source: 'Synthetic source', preview: 'Synthetic preview',
          ...(documentMode?.closeLabel ? { close: documentMode.closeLabel } : {}) },
        ...(documentMode && Object.hasOwn(documentMode, 'network') ? { network: documentMode.network } : {}),
        ...(documentMode?.workStatus ? { workStatus: documentMode.workStatus } : {}),
        ...(documentMode?.nativePreviewControls !== undefined ? { nativePreviewControls: documentMode.nativePreviewControls } : {}),
        intent: documentMode?.intent ? { expectedHost: scope, owner: 'synthetic-owner', ...documentMode.intent } : { expectedHost: scope, sessionId: 's', directory: '/work', path: '/work/a.report.json' } };
      expect(input.expectedHost).toEqual(scope);
      if (input.name === 'state') { states.push(input.phase); return true; }
      if (input.name === 'catalog') { catalog.push(input); return true; }
      if (input.name === 'resize') { heights.push(input.height); return true; }
      if (input.name === 'previewActions') { previewActions.push(input.actions); return true; }
      if (input.name === 'device') {
        if (typeof input.method !== 'string') throw Error('Invalid device method');
        counts.deviceMethods.push(input.method);
        if (input.method === 'capabilities') return { ok: true, value: { version: 1, exportPDF: true, exportLongImage: true, limits: { maxHTMLBytes: 100000, maxWidth: 2048, maxHeight: 32768, maxPixels: 8388608 } } };
        if (input.method === 'exportPDF' || input.method === 'exportLongImage') {
          expect(input.input).toMatchObject({ snapshot: { html: '<p>static snapshot</p>', width: 300, height: 900 } });
          return deviceOutcome === 'error' ? { ok: false, error: { code: 'EXPORT_SAVE_FAILED' } } : { ok: true, value: { status: deviceOutcome } };
        }
        return { ok: true, value: input.method === 'save' ? deviceOutcome !== 'cancelled' : true };
      }
      if (input.name === 'cancel') return true;
      if (input.name !== 'request' || !record(input.input) || typeof input.input.route !== 'string' || typeof input.input.method !== 'string') throw Error('Invalid native fixture request');
      const request = input.input; calls.push({ method: input.input.method, route: input.input.route, ...(typeof request.body === 'string' ? { body: request.body } : {}) });
      const url = new URL(input.input.route, 'https://synthetic.invalid');
      if (url.pathname === '/api/fs/stat' || url.pathname === '/api/fs/read') {
        if (!record(request.headers)) throw Error('Missing actual file scope headers');
        expect(request.headers['x-opencode-directory']).toBe('/work');
      }
      let data: unknown;
      let mime = 'application/json';
      if (url.pathname === '/api/plugin') {
        if (response.inventory === 'throw') throw Error('Synthetic actual inventory transport exception');
        data = response.inventory === 'empty' ? [] : response.inventory === 'malformed' ? { data: [] } : [...(delayed ? [{ id: 'failed-plugin', features: { gui: true }, state: { status: 'active' } }] : []), { id: 'synthetic-plugin', features: { gui: true }, state: { status: 'active' } }];
      }
      else if (url.pathname === '/api/plugin/gui') {
        if (response.bundle === 'throw') throw Error('Synthetic actual bundle transport exception');
        if (response.bundle === 'malformed') data = { data: { code, revision: 'one', options: {} } };
        else if (url.searchParams.get('id') === 'failed-plugin') data = { code: "throw Error('synthetic setup failure')", revision: 'failed', options: {} };
        else {
          if (delayed) { delayed.waiting(); await delayed.wait; }
          data = response.bundleProvider ? response.bundleProvider() : { code: response.customCode ?? code, revision: 'one', options: { message: 'synthetic-in-memory' } };
        }
      }
      else if (url.pathname === '/api/fs/stat') data = { isFile: true, size: 15, mtimeMs: 1 };
      else if (url.pathname === '/api/fs/read') { data = 'synthetic file'; mime = 'text/plain; charset=utf-8'; }
      else if (url.pathname === '/api/fs/find') data = { location: { directory: '/work' }, data: [{ path: 'a.report.json', type: 'file' }] };
      else if (url.pathname === '/api/rpc/synthetic.contract/read') data = { data: { output: true } };
      else throw Error('Unexpected fixture route ' + url.pathname);
      if (response.locationEnvelope && ['/api/plugin', '/api/plugin/gui'].includes(url.pathname)) data = { location: { directory: '/work' }, data };
      return { status: 200, mime, base64: btoa(Array.from(new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data)), byte => String.fromCharCode(byte)).join('')) };
    } },
    storagePrompt(name: string, text: string) {
      if (name === 'yuri.gui.device.v1') {
        const input = JSON.parse(text); expect(input.expectedHost).toEqual(scope); counts.syncMethods.push(input.method);
        return JSON.stringify({ ok: true, value: input.method === 'toast.show' ? 'native-toast' : true });
      }
      expect(name).toBe('yuri.gui.storage.v1');
      const input: unknown = JSON.parse(text);
      if (!record(input) || !record(input.operation)) throw Error('Bad storage request');
      expect(input.expectedHost).toEqual(scope);
      const op = input.operation;
      if (op.method === 'get' && typeof op.key === 'string') return JSON.stringify({ ok: true, value: storage.get(op.key) ?? null });
      if (op.method === 'set' && typeof op.key === 'string' && typeof op.value === 'string') {
        if (failStorage) return '{"ok":false}';
        storage.set(op.key, op.value); return '{"ok":true,"value":true}';
      }
      throw Error('Unexpected synthetic storage operation');
    },
  });
  if (!record(result) || typeof result.close !== 'function') throw Error('Missing production close');
  const stop = result.close; close = () => stop();
  await settle();
  return { root, storage, calls, counts, states, catalog, heights, previewActions };
}

describe('actual offline GUI browser artifact', () => {
  const workStatusCode = `const G=require('@opencode/plugin/gui'), S=require('solid-js');
module.exports.default=G.Plugin.define({setup(ctx){
  for(const [id,order] of [['usage',20],['record',10]]) ctx.add(G.Registry.define('yuri.work-status'),{id,order,render(props){
    const counts=globalThis.__guiArtifact, node=document.createElement('output'); counts.render++;
    S.createEffect(()=>node.textContent=id+': '+props.directory+' '+props.git.branch);
    S.onCleanup(()=>counts.unmount++); return node;
  }});
}});`;

  it('reports desktop work-status capabilities without mounting a contribution or changing the mobile catalog', async () => {
    const intent = { kind: 'catalog', inventoryOnly: false, directory: '/work' };
    const response = { customCode: workStatusCode };
    const mobile = await launch(false, false, undefined, undefined, response, { intent });
    expect(mobile.catalog[0]).not.toHaveProperty('hasWorkStatus');
    close?.(); mobile.root.remove();
    vi.stubGlobal('nsh', { postMessage() {} });
    try {
      const desktop = await launch(false, false, undefined, undefined, response, { intent });
      expect(desktop.catalog[0]).toMatchObject({ hasWorkStatus: true, workStatusPluginIds: ['synthetic-plugin'], apps: [] });
      expect(desktop.counts.render).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it('tolerates a single failing plugin during desktop catalog discovery and filters work-status bundle loading to discovered pluginIds', async () => {
    vi.stubGlobal('nsh', { postMessage() {} });
    try {
      // Catalog with a failing plugin still discovers the healthy work-status plugin.
      const wait = Promise.resolve();
      const catalogRun = await launch(
        false,
        false,
        { wait, waiting() {}, states: [] },
        undefined,
        { customCode: workStatusCode },
        { intent: { kind: 'catalog', inventoryOnly: false, directory: '/work' } },
      );
      expect(catalogRun.catalog[0]).toMatchObject({
        hasWorkStatus: true,
        workStatusPluginIds: ['synthetic-plugin'],
        enabledPluginCount: 2,
      });
      close?.(); catalogRun.root.remove();

      // Work-status mount with pluginIds skips loading unrelated plugins (failed-plugin never fetched or evaluated).
      const workStatus: GuiWorkStatusWireInput = {
        sessionId: 'session-one', directory: '/work', project: null, worktree: null, placement: 'inline',
        git: { state: 'ready', loading: false, branch: 'main', changedFiles: 0, additions: 0, deletions: 0 },
      };
      const filtered = await launch(
        false,
        false,
        { wait, waiting() {}, states: [] },
        undefined,
        { customCode: workStatusCode },
        { intent: { kind: 'work-status', directory: '/work', pluginIds: ['synthetic-plugin'] }, workStatus },
      );
      expect(filtered.calls.map(c => c.route)).toEqual(['/api/plugin', '/api/plugin/gui?id=synthetic-plugin']);
      expect(filtered.counts.render).toBe(2);
      expect(filtered.states).toEqual(['loading', 'mounted']);
    } finally { vi.unstubAllGlobals(); }
  });

  it('mounts one work-status document, retains contribution DOM and filters stale session updates', async () => {
    let measure: (height: number) => void = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('nsh', { postMessage() {} });
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: (entries: { contentRect: { height: number } }[]) => void) {
        measure = height => callback([{ contentRect: { height } }]);
      }
      observe() {}
      disconnect = disconnect;
    });
    try {
      const workStatus: GuiWorkStatusWireInput = {
        sessionId: 'session-one', directory: '/work', project: null, worktree: null, placement: 'inline',
        git: { state: 'ready', loading: false, branch: 'main', changedFiles: 0, additions: 0, deletions: 0 },
      };
      const f = await launch(false, false, undefined, undefined, { customCode: workStatusCode }, {
        intent: { kind: 'work-status', directory: '/work' }, workStatus,
      });
      const nodes = Array.from(f.root.querySelectorAll('output'));
      expect(nodes.map(node => node.textContent)).toEqual(['record: /work main', 'usage: /work main']);
      expect(f.counts.render).toBe(2);
      const send = (input: GuiWorkStatusWireInput) => window.dispatchEvent(new MessageEvent('message', { data: { __yuriGuiWorkStatus: 1, input } }));
      send({ ...workStatus, sessionId: 'old-session', git: { ...workStatus.git, branch: 'old' } });
      expect(nodes[0]?.textContent).toBe('record: /work main');
      send({ ...workStatus, git: { ...workStatus.git, branch: 'next' } });
      for (let i = 0; i < 50; i++) measure(41.25);
      await settle();
      expect(nodes[0]?.textContent).toBe('record: /work next');
      expect(f.root.querySelector('output')).toBe(nodes[0]);
      expect(f.counts.render).toBe(2);
      expect(f.states).toEqual(['loading', 'mounted']);
      expect(f.heights).toEqual([42]);
      expect(f.calls).toHaveLength(2);
      close?.();
      expect(f.counts.unmount).toBe(2);
      expect(disconnect).toHaveBeenCalledOnce();
      measure(60);
      expect(f.heights).toEqual([42]);
    } finally { vi.unstubAllGlobals(); }
  });

  it('starts in preview and keeps file operations in the same header across source switching', async () => {
    const { root, states } = await launch(false, false, undefined, undefined, {}, {
      intent: { directory: '/work', path: '/work/a.report.json', sessionId: 's' }, closeLabel: 'Close report',
    });
    const header = root.querySelector('header')!;
    expect(header.classList.contains('gui-toolbar-floating')).toBe(false);
    expect(header.textContent).toContain('a.report.json');
    expect(Array.from(header.querySelectorAll('button'), button => button.textContent)).toContain('Plugin action');
    const toggle = header.querySelector<HTMLButtonElement>('button[aria-label="Synthetic source"]')!;
    const close = header.querySelector<HTMLButtonElement>('button[aria-label="Close report"]')!;
    expect(toggle.textContent?.trim()).toBe('');
    const sourceIcon = toggle.querySelector('svg')!.innerHTML;
    expect(sourceIcon).toBeTruthy();
    expect(root.querySelector('section')?.hidden).toBe(false);
    expect(root.querySelector('pre')?.hidden).toBe(true);
    toggle.click(); await settle();
    expect(root.querySelector('section')?.hidden).toBe(true);
    expect(root.querySelector('pre')?.textContent).toBe('synthetic file');
    expect(toggle.getAttribute('aria-label')).toBe('Synthetic preview');
    expect(toggle.textContent?.trim()).toBe('');
    expect(toggle.querySelector('svg')!.innerHTML).not.toBe(sourceIcon);
    expect(header.textContent).not.toContain('Plugin action');
    toggle.click(); await settle();
    expect(root.querySelector('section')?.hidden).toBe(false);
    expect(toggle.getAttribute('aria-label')).toBe('Synthetic source');
    expect(header.textContent).toContain('Plugin action');
    close.click(); await settle();
    expect(states.at(-1)).toBe('closed');
  });
  it('counts, lists, and mounts plugins served in the Host location envelope', async () => {
    const response = { locationEnvelope: true };
    const inventory = await launch(false, false, undefined, undefined, response, { intent: { kind: 'catalog', inventoryOnly: true } });
    expect(inventory.catalog).toEqual([expect.objectContaining({ enabledPluginCount: 1, apps: [] })]);
    close?.();
    inventory.root.remove();
    const catalog = await launch(false, false, undefined, undefined, response, { intent: { kind: 'catalog', inventoryOnly: false } });
    const key = '["synthetic-plugin","overview"]';
    expect(catalog.catalog).toEqual([expect.objectContaining({ apps: expect.arrayContaining([expect.objectContaining({ key })]) })]);
    close?.();
    catalog.root.remove();
    const page = await launch(false, false, undefined, undefined, response, { intent: { kind: 'page', key }, network: { ready: true } });
    expect(page.states).toContain('mounted');
    expect(page.root.textContent).toBe('Real page');
  });
  it('probes registrations without rendering and returns only the catalog metadata', async () => {
    const f = await launch(false, false, undefined, undefined, {}, { intent: { kind: 'catalog', inventoryOnly: false } });
    expect(f.catalog).toEqual([{ name: 'catalog', expectedHost: { hostID: 'synthetic-device', lease: 'synthetic-lease' }, enabledPluginCount: 1,
      apps: [{ key: '["synthetic-plugin","overview"]', pluginId: 'synthetic-plugin', title: 'Overview', icon: 'window' },
        { key: '["synthetic-plugin","secondary"]', pluginId: 'synthetic-plugin', title: 'Secondary' },
        { key: '["synthetic-plugin","details"]', pluginId: 'synthetic-plugin', title: 'Details' }] }]);
    expect(f.root.children).toHaveLength(0);
    expect(f.counts).toMatchObject({ setup: 1, pageRender: 0, cleanup: 1 });
  });
  it('publishes only validated provider icons and decodes shared artwork once per catalog', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABAQUJD';
    const decode = vi.fn(async () => {});
    vi.stubGlobal('Image', class { naturalWidth = 64; naturalHeight = 64; decode = decode; });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(png);
    try {
      const customCode = `const G=require('@opencode/plugin/gui');module.exports.default=G.Plugin.define({setup(ctx){
        const registry=G.Registry.define('yuri.provider-icon');
        for (const providerID of ['custom-a','custom-b']) ctx.add(registry,{providerID,icon:'<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>'});
        ctx.add(registry,{providerID:'unsafe',icon:'<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'});
      }});`;
      const f = await launch(false, false, undefined, undefined, { customCode }, { intent: { kind: 'catalog', inventoryOnly: false } });
      expect(f.catalog[0]).toMatchObject({ providerIcons: ['custom-a', 'custom-b'].map(providerID => ({ providerID, dark: png, light: png })) });
      expect(decode).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('emits fileExtensions whitelist in catalog only for extensions with both yuri.file-icon and a matching LinkHandler', async () => {
    const pluginCode = `const G=require('@opencode/plugin/gui');
module.exports=G.Plugin.define({setup(ctx){
 ctx.add(G.Registry.define('yuri.file-icon'),{id:'eficy',extensions:['eficy','swift'],svg:'<svg xmlns="http://www.w3.org/2000/svg"/>'});
 ctx.add(G.LinkHandler,{match:l=>l.href.endsWith('.eficy'),open(){}});
}});`;
    const f = await launch(false, false, undefined, undefined, { customCode: pluginCode }, { intent: { kind: 'catalog', inventoryOnly: false } });
    expect(f.catalog).toEqual([{ name: 'catalog', expectedHost: { hostID: 'synthetic-device', lease: 'synthetic-lease' }, enabledPluginCount: 1,
      apps: [], fileExtensions: ['eficy'] }]);
  });
  it.each([true, false])('reads the enabled count for a disabled=%s plugin without downloading its code', async disabled => {
    const f = await launch(disabled, false, undefined, undefined, {}, { intent: { kind: 'catalog', inventoryOnly: true } });
    expect(f.catalog).toEqual([expect.objectContaining({ apps: [], enabledPluginCount: disabled ? 0 : 1 })]);
    expect(f.calls.map(call => call.route)).toEqual(['/api/plugin']);
    expect(f.counts.setup).toBe(0);
  });
  it('does not send a successful empty catalog when inventory is malformed', async () => {
    await expect(launch(false, false, undefined, undefined, { inventory: 'malformed' }, { intent: { kind: 'catalog', inventoryOnly: false } })).rejects.toThrow('GUI_PLUGIN_UNAVAILABLE');
    expect(document.getElementById('gui-plugin-root')?.childNodes).toHaveLength(0);
  });
  it.each([undefined, false, true])('mounts only the selected page with a ready lease (ready=%s)', async ready => {
    const f = await launch(false, false, undefined, undefined, {}, { intent: { kind: 'page', key: '["synthetic-plugin","overview"]' }, ...(ready === undefined ? {} : { network: { ready } }) });
    expect(f.states).toContain(ready ? 'mounted' : 'error');
    expect(f.states).not.toContain(ready ? 'error' : 'mounted');
    expect(f.counts.pageRender).toBe(ready ? 1 : 0);
    expect(f.root.textContent).toBe(ready ? 'Real page' : '');
    expect(f.root.querySelector('button')).toBeNull();
  });
  it('reports selected page render failures without a mounted acknowledgement', async () => {
    const f = await launch(false, false, undefined, undefined, {}, { intent: { kind: 'page', key: '["synthetic-plugin","secondary"]' }, network: { ready: true } });
    expect(f.states).toContain('error');
    expect(f.states).not.toContain('mounted');
  });
  it.each([{ ready: true }, { ready: true, mode: 'direct' }])('dispatches yuri.pages.open within the presented document for %j', async network => {
    const f = await launch(false, false, undefined, undefined, {}, { intent: { kind: 'page', key: '["synthetic-plugin","overview"]' }, network });
    const first = f.root.querySelector('output');
    first?.dispatchEvent(new MouseEvent('click'));
    await settle();
    expect(f.counts.pageOpen).toBe(true);
    expect(first?.isConnected).toBe(false);
    expect(f.root.querySelectorAll('output')).toHaveLength(1);
    expect(f.root.textContent).toBe('Details page');
  });
  it.each([null, { ready: 'true' }, { ready: true, extra: true }, {}, { ready: false, mode: 'direct' }, { ready: true, mode: 'unknown' }])('rejects malformed network bootstrap %j', async network => {
    await expect(launch(false, false, undefined, undefined, {}, { intent: { kind: 'catalog', inventoryOnly: true }, network })).rejects.toThrow('GUI_INVALID_BOOTSTRAP');
  });
  it('accepts a raw empty inventory as actual unmatched without downloading a bundle', async () => {
    const f = await launch(false, false, undefined, undefined, { inventory: 'empty' });
    expect(f.states).toContain('unmatched'); expect(f.states).not.toContain('error');
    expect(f.calls.map(call => call.route)).toEqual(['/api/plugin']);
    expect(f.counts.setup).toBe(0);
  });
  it.each(['malformed', 'throw'] as const)('keeps %s inventory failed instead of treating it as unmatched', async inventory => {
    const f = await launch(false, false, undefined, undefined, { inventory });
    expect(f.states).toContain('error'); expect(f.states).not.toContain('unmatched');
    expect(f.counts.setup).toBe(0);
  });
  it.each(['malformed', 'throw'] as const)('keeps %s raw bundle failed after a valid nonempty inventory', async bundle => {
    const f = await launch(false, false, undefined, undefined, { bundle });
    expect(f.states).toContain('error'); expect(f.states).not.toContain('unmatched');
    expect(f.calls.some(call => call.route === '/api/plugin/gui?id=synthetic-plugin')).toBe(true);
    expect(f.counts.setup).toBe(0);
  });
  it.each(['saved', 'cancelled', 'error'] as const)('real SDK system/toast/export Contracts reach the device bridge with %s result', async outcome => {
    const f = await launch(false, false, undefined, outcome);
    await settle(); await Promise.all(f.counts.devicePromises);
    expect(f.counts.copied).toBe(true); expect(f.counts.saved).toBe(outcome !== 'cancelled');
    expect(f.counts.syncMethods).toEqual(['openExternal', 'toast.show', 'toast.dismiss']);
    expect(f.counts.exported).toEqual({ exportPDF: outcome === 'error' ? 'EXPORT_SAVE_FAILED' : outcome, exportLongImage: outcome === 'error' ? 'EXPORT_SAVE_FAILED' : outcome });
    expect(f.counts.deviceMethods).toContain('exportPDF'); expect(f.counts.deviceMethods).toContain('exportLongImage');
    expect(f.calls.every(call => !call.route.includes('export') && !call.route.includes('save'))).toBe(true);
  });
  it('reports desktop global command shortcuts (declarative and legacy) without changing mobile catalog, and dispatches live page commands', async () => {
    const shortcutCode = `const G=require('@opencode/plugin/gui');
module.exports.default=G.Plugin.define({setup(ctx){
  const counts=globalThis.__guiArtifact;
  ctx.add(G.Registry.define('yuri.page'),{id:'board',title:'Multica',bind:'mod+shift+m',render(){
    const node=document.createElement('output'); node.textContent='Multica board'; return node;
  }});
  ctx.add(G.Command,{id:'open',title:'Open Multica',bind:'mod+m',run(){ counts.shortcutRan=(counts.shortcutRan||0)+1; }});
  ctx.add(G.Command,{id:'scoped',title:'Local Only',bind:'n',scope:'.board',run(){}});
}});`;
    const intent = { kind: 'catalog', inventoryOnly: false, directory: '/work' };
    const mobile = await launch(false, false, undefined, undefined, { customCode: shortcutCode }, { intent });
    expect(mobile.catalog[0]).not.toHaveProperty('commandShortcuts');
    close?.(); mobile.root.remove();

    vi.stubGlobal('nsh', { postMessage() {} });
    try {
      const desktop = await launch(false, false, undefined, undefined, { customCode: shortcutCode }, { intent });
      expect(desktop.catalog[0]).toMatchObject({
        apps: [{ key: '["synthetic-plugin","board"]', pluginId: 'synthetic-plugin', title: 'Multica' }],
        commandShortcuts: [
          {
            id: 'gui-plugin:["synthetic-plugin","open"]',
            pluginId: 'synthetic-plugin',
            commandId: 'open',
            label: 'Open Multica',
            defaultCombo: 'mod+m',
            pageKey: '["synthetic-plugin","board"]',
          },
          {
            id: 'gui-plugin-page:["synthetic-plugin","board"]',
            pluginId: 'synthetic-plugin',
            commandId: 'board',
            label: 'Multica',
            defaultCombo: 'mod+shift+m',
            pageKey: '["synthetic-plugin","board"]',
            declarative: true,
          },
        ],
      });
      close?.(); desktop.root.remove();

      const pageRun = await launch(
        false,
        false,
        undefined,
        undefined,
        { customCode: shortcutCode },
        { intent: { kind: 'page', key: '["synthetic-plugin","board"]' }, network: { ready: true } },
      );
      expect(pageRun.states).toContain('mounted');
      window.dispatchEvent(new MessageEvent('message', {
        source: window,
        data: JSON.stringify({ __yuriGuiRunCommand: 1, pluginId: 'synthetic-plugin', commandId: 'open' }),
      }));
      expect(pageRun.counts.shortcutRan).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('does not terminate native preparation when one plugin fails before another matches', async () => {
    let release!: () => void, waiting = false;
    const states: unknown[] = [], wait = new Promise<void>(resolve => { release = resolve; });
    const started = launch(false, false, { wait, states, waiting() { waiting = true; } });
    await vi.waitFor(() => expect(waiting).toBe(true)); await settle();
    const intermediate = [...states];
    release(); const f = await started;
    expect(intermediate).not.toContain('error'); expect(intermediate).not.toContain('unmatched');
    expect(f.states).toContain('mounted'); expect(f.counts.render).toBe(1);
  });
  it('ships real SDK/host and a checked index/assets manifest, without the main Web app', () => {
    const manifest: unknown = JSON.parse(readFileSync(path.join(artifact, 'manifest.json'), 'utf8'));
    if (!record(manifest) || !record(manifest.assets)) throw Error('Bad generated manifest');
    expect(manifest.entry).toBe('/index.html');
    for (const [file, value] of Object.entries(manifest.assets)) {
      if (!record(value)) throw Error('Bad asset entry');
      const bytes = readFileSync(path.join(artifact, file.slice(1)));
      expect(value.bytes).toBe(bytes.length); expect(value.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
    const html = readFileSync(path.join(artifact, 'index.html'), 'utf8');
    expect(html).toContain('startGuiPluginPreview');
    expect(html).not.toContain('eficy');
    // iOS/Android GuiPluginPreviewScope.asset strictly rejects query strings on /assets/* URLs.
    expect(html).toMatch(/src="\/assets\/entry-[0-9a-f]{10}\.js"/);
    expect(html).toMatch(/href="\/assets\/surface-[0-9a-f]{10}\.css"/);
    for (const [, assetRef] of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
      expect(assetRef).not.toContain('?');
      expect(assetRef).not.toContain('#');
      expect(Object.hasOwn(manifest.assets, assetRef!)).toBe(true);
    }
    expect(readFileSync(path.join(artifact, 'assets/surface.css'), 'utf8')).toContain('@font-face{font-family:"JetBrains Mono"');
    expect(readFileSync(path.join(artifact, 'assets/fonts/JetBrainsMono-Regular.ttf'))).toEqual(readFileSync(path.join(root, 'assets/fonts/jetbrains-mono/JetBrainsMono-Regular.ttf')));
    expect(readFileSync(path.join(artifact, 'assets/file-types.svg'))).toEqual(readFileSync(path.join(root, '../ui/src/assets/icons/file-types/sprite.svg')));
  });
  it('floats preview actions in liquid glass with menu styling when close is omitted and delegates desktop source toggle', async () => {
    const css = readFileSync(path.join(artifact, 'assets/surface.css'), 'utf8');
    expect(css).toContain('.gui-toolbar.gui-toolbar-floating{position:absolute;top:12px;right:24px;z-index:30;min-height:0;padding:3px;gap:2px;border-radius:999px}');
    expect(css).toContain('.gui-toolbar.gui-toolbar-native-hosted{position:fixed!important;top:-9999px!important;left:-9999px!important;opacity:0!important;pointer-events:none!important;visibility:hidden!important}');
    expect(css).toContain('.gui-toolbar.gui-toolbar-floating::before{');
    expect(css).toContain('backdrop-filter:var(--gui-glass-blur)');
    expect(css).toContain('#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions details>summary');
    expect(css).toContain('#gui-plugin-root>.gui-toolbar.gui-toolbar-floating>.gui-actions button:not([role="menuitem"]):not(details :not(summary) button)');
    expect(css).toContain(':is([role="menu"],[data-slot="dropdown-menu-content"],details>:not(summary))');
    expect(readFileSync(path.join(artifact, 'index.html'), 'utf8')).toMatch(/\/assets\/surface-[0-9a-f]{10}\.css/);
    Reflect.set(window, 'nsh', { postMessage() {} });
    try {
      const f = await launch(false);
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      const header = f.root.querySelector('header')!;
      expect(header.classList.contains('gui-toolbar-floating')).toBe(true);
      expect(header.classList.contains('gui-toolbar-native-hosted')).toBe(false);
      expect(header.hasAttribute('data-gui-preview-controls')).toBe(true);
      expect(header.querySelector('.gui-title')).toBeNull();
      expect(Array.from(header.querySelectorAll('button'), button => button.textContent)).toContain('Plugin action');
      const toggle = header.querySelector<HTMLButtonElement>('button[aria-label="Synthetic source"]')!;
      toggle.click(); await settle();
      expect(f.counts.deviceMethods).toContain('viewSource');
      expect(f.counts.unmount).toBe(0);
      expect(f.root.querySelector('section')?.hidden).toBe(false);
      expect(f.root.querySelector('pre')?.hidden).toBe(true);
    } finally {
      Reflect.deleteProperty(window, 'nsh');
    }
  });
  it('bridges details/summary export menus to native desktop Liquid Glass controls and forwards export progress', async () => {
    const detailsPluginCode = `const G=require('@opencode/plugin/gui');
module.exports.default=G.Plugin.define({setup(ctx){
  const actionsContract=G.Contract.define('yuri.previewActions');
  ctx.add(G.LinkHandler,{match:l=>l.href.endsWith('.report.json'),open(l){ctx.layout.open(ctx.id+':'+l.href,ctx.sessions.current())}});
  ctx.add(G.Panel,{id:'report',region:'side',mobile:{title:'Reports',kind:'menu'},list:({open})=>open.map(f=>({id:f,title:f,file:f})),render(){
    const el=document.createElement('output'); el.textContent='report';
    const act=ctx.use(actionsContract)();
    if(act.status==='active'){
      act.value.register({element:el,capture:async()=>({html:'<p>ok</p>',width:100,height:100}),render(){
        const wrap=document.createElement('div');
        const details=document.createElement('details'); details.open=true;
        const summary=document.createElement('summary'); summary.setAttribute('aria-label','Export');
        summary.innerHTML='<svg viewBox="0 0 24 24"><path d="M12 3v12"/></svg>';
        const choices=document.createElement('div');
        for(const label of ['Export PDF','Export PNG','Export HTML']){
          const b=document.createElement('button'); b.type='button'; b.textContent=label;
          b.onclick=()=>globalThis.__guiArtifact.actionClicks.push(label);
          choices.append(b);
        }
        details.append(summary,choices); wrap.append(details); return wrap;
      }});
    }
    return el;
  }});
}});`;
    Reflect.set(window, 'nsh', { postMessage() {} });
    const progressEvents: unknown[] = [];
    const onProgress = (event: Event) => progressEvents.push((event as CustomEvent).detail);
    window.addEventListener('yuri.gui.device.progress', onProgress);
    try {
      const f = await launch(false, false, undefined, undefined, { customCode: detailsPluginCode }, { nativePreviewControls: true });
      const header = f.root.querySelector('header')!;
      expect(header.classList.contains('gui-toolbar-native-hosted')).toBe(true);
      await vi.waitFor(() => expect(f.previewActions.length).toBeGreaterThan(0));
      const latest = f.previewActions.at(-1) as Array<{ id: string; kind: string; label: string; iconSvg?: string; items?: Array<{ id: string; label: string }> }>;
      expect(latest).toHaveLength(1);
      expect(latest[0]).toMatchObject({ kind: 'menu', label: 'Export' });
      expect(latest[0].iconSvg).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(latest[0].items?.map(item => item.label)).toEqual(['Export PDF', 'Export PNG', 'Export HTML']);

      const pdfItem = latest[0].items![0];
      window.dispatchEvent(new MessageEvent('message', { data: { __yuriGuiActionInvoke: 1, actionId: pdfItem.id } }));
      expect(f.counts.actionClicks).toEqual(['Export PDF']);
      expect(header.querySelector('details')?.open).toBe(false);

      window.dispatchEvent(new MessageEvent('message', {
        data: { __yuriGuiDeviceProgress: 1, event: { taskId: 'task-1', stage: 'rendering', completed: 1, total: 2 } },
      }));
      expect(progressEvents).toEqual([{ taskId: 'task-1', stage: 'rendering', completed: 1, total: 2 }]);
    } finally {
      window.removeEventListener('yuri.gui.device.progress', onProgress);
      Reflect.deleteProperty(window, 'nsh');
    }
  });
  it('runs the emitted host with SDK/file/RPC/native storage and preserves source transitions', async () => {
    const f = await launch(false);
    expect(f.counts).toMatchObject({ setup: 1, persisted: 1, render: 1, options: true, rpc: 1, search: 'a.report.json' });
    expect(f.root.querySelector('output')?.textContent).toBe('synthetic file');
    expect([...f.storage.values()].join(' ')).not.toContain('synthetic-in-memory');
    expect(f.calls.some(call => call.route === '/api/plugin/gui?id=synthetic-plugin')).toBe(true);
    expect(f.calls.find(call => call.route === '/api/rpc/synthetic.contract/read')?.body).toBe('{"input":{"exact":true}}');
    const toggle = f.root.querySelector<HTMLButtonElement>('button[aria-label="Synthetic source"]');
    toggle?.click(); await settle(); expect(f.counts.unmount).toBe(1);
    expect(f.root.querySelector('pre')?.textContent).toBe('synthetic file');
    toggle?.click(); await settle(); expect(f.counts.render).toBe(2);
    close?.(); expect(f.counts.cleanup).toBe(1); expect(f.counts.unmount).toBe(2);
  });
  it('uses real disabled preferences before downloading code and does not adopt failed persistent writes', async () => {
    const disabled = await launch(true);
    expect(disabled.counts.setup).toBe(0); expect(disabled.calls.some(call => call.route.startsWith('/api/plugin/gui'))).toBe(false);
    close?.(); close = undefined;
    const failed = await launch(false, true);
    expect(failed.counts.render).toBe(0); expect(failed.states).toContain('error');
    expect([...failed.storage.keys()].some(key => key.startsWith('yuri.gui-plugin.'))).toBe(false);
  });
  it('reapplies updated GUI plugin bundles in place on __yuriGuiRefresh while preserving unchanged DOM and failing safely', async () => {
    const makeVersionedPlugin = (label: string) => `
const G = require('@opencode/plugin/gui');
const S = require('solid-js');
const counts = globalThis.__guiArtifact;
module.exports.default = G.Plugin.define({ setup(ctx) {
  counts.setup++;
  S.onCleanup(() => { counts.cleanup++; });
  ctx.add(G.LinkHandler, { match: l => l.href.endsWith('.report.json'), open(l) { ctx.layout.open(ctx.id + ':' + l.href, ctx.sessions.current()); } });
  ctx.add(G.Panel, { id: 'versioned', region: 'side', mobile: { title: 'Versioned', kind: 'menu' }, list: i => i.open.map(p => ({ id: p, title: p, file: p })), render() {
    counts.render++;
    const el = document.createElement('output');
    el.dataset.version = ${JSON.stringify(label)};
    el.textContent = ${JSON.stringify(label)};
    S.onCleanup(() => { counts.unmount++; });
    return el;
  } });
} });`;
    let currentBundle: { code: string; revision: string; options: Record<string, unknown> } | 'throw' = {
      code: makeVersionedPlugin('version-1'),
      revision: 'rev-1',
      options: {},
    };
    const f = await launch(false, false, undefined, undefined, {
      bundleProvider: () => {
        if (currentBundle === 'throw') throw new Error('Transient bundle fetch error');
        return currentBundle;
      },
    });
    const firstNode = f.root.querySelector('output');
    expect(firstNode?.textContent).toBe('version-1');
    expect(f.counts).toMatchObject({ setup: 1, cleanup: 0, render: 1 });

    // Same revision refresh must keep the existing DOM node intact without remounting.
    window.dispatchEvent(new MessageEvent('message', { data: { __yuriGuiRefresh: 1 } }));
    await settle();
    expect(f.root.querySelector('output')).toBe(firstNode);
    expect(f.counts).toMatchObject({ setup: 1, cleanup: 0, render: 1 });

    // Updated revision must clean up v1 and reapply v2 in place.
    currentBundle = { code: makeVersionedPlugin('version-2'), revision: 'rev-2', options: {} };
    window.dispatchEvent(new MessageEvent('message', { data: { __yuriGuiRefresh: 1 } }));
    await vi.waitFor(() => expect(f.root.querySelector('output')?.textContent).toBe('version-2'));
    expect(f.counts).toMatchObject({ setup: 2, cleanup: 1, render: 2 });

    // Transient refresh failure must leave the live v2 DOM mounted instead of blanking out.
    const v2Node = f.root.querySelector('output');
    currentBundle = 'throw';
    window.dispatchEvent(new MessageEvent('message', { data: { __yuriGuiRefresh: 1 } }));
    await settle();
    expect(f.root.querySelector('output')).toBe(v2Node);
    expect(f.root.querySelector('output')?.textContent).toBe('version-2');
  });
});
