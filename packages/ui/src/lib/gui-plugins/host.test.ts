import { afterEach, describe, expect, it, vi } from 'vitest';
import { readGuiChromeDecorations } from './chrome-decorations';
import { QueryClient } from '@tanstack/react-query';
import type { OpenCodeClient } from '@yuriai/opencode-gui-client';
import type { FilesAPI } from '@/lib/api/types';
import { GuiPluginHost, type PluginGuiBundle } from './host';
import { NativeGuiSession } from './native';
import type { NativeGuiBridge } from './native-types';

const hosts: GuiPluginHost[] = [];
function host(focusFile?: (path: string, directory: string) => Promise<void>, openPage?: (key: string) => boolean, mobileNetworkRequired = false) {
    const files: FilesAPI = { listDirectory: vi.fn(async () => ({ directory: '/work', entries: [] })), search: vi.fn(async () => []), createDirectory: vi.fn(), readFile: vi.fn(async (path) => ({ path, content: path })) };
    const rpc = vi.fn();
    const result = new GuiPluginHost({ client: { rpc } as unknown as OpenCodeClient, files, queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }), storage: localStorage, transport: 'test-runtime', locale: 'en', mode: 'dark', narrow: false, focusFile, openPage, mobileNetworkRequired });
    hosts.push(result);
    return result;
}
const bundle = (setup: string, revision = '1', declarations = ''): PluginGuiBundle => ({ code: `const G = require('@opencode/plugin/gui'); const S = require('solid-js'); module.exports.default = G.Plugin.define({ ${declarations} setup(ctx) { ${setup} } });`, revision, options: {} });
afterEach(() => { for (const item of hosts.splice(0)) item.dispose(); localStorage.clear(); document.body.replaceChildren(); });

describe('GUI plugin host with the actual official Solid SDK', () => {
    it('loads a standalone shader overlay, updates options and removes it without replacing the theme', () => {
        const value = host();
        const pluginId = 'test-shader-overlay';
        const shaderOverlay = bundle(`
            const { speed = 0.27, height = 33 } = ctx.options;
            ctx.add(G.Registry.define('yuri.chrome-decorations'), {
                id: 'glow', title: 'Test glow',
                slots: {
                    'window.backdrop': {
                        overlay: true,
                        layers: [{
                            id: 'sky', height: height + '%',
                            shader: {
                                wgsl: 'fn shade(uv: vec2f) -> vec4f { return vec4f(uv, 1.0, 1.0); }',
                                uniforms: { speed },
                                timeUniform: speed === 0 ? undefined : 'time',
                            },
                        }],
                    },
                },
            });
        `);
        const slot = () => readGuiChromeDecorations(value.chromeDecorations.getSnapshot())[0]?.slots['window.backdrop'];
        value.install(pluginId, shaderOverlay);
        expect(slot()?.overlay).toBe(true);
        expect(slot()?.layers[0].shader?.uniforms?.speed).toBe(0.27);
        expect(value.appearanceCatalog.getSnapshot().themes).toHaveLength(0);
        value.install(pluginId, { ...shaderOverlay, revision: '2', options: { speed: 0, height: 42 } });
        expect(slot()?.layers[0].height).toBe('42%');
        expect(slot()?.layers[0].shader?.timeUniform).toBeUndefined();
        value.uninstall(pluginId);
        expect(slot()).toBeUndefined();
    });
    it('applies provider icons by exact logo label and releases the style on uninstall', () => {
        const value = host();
        const before = document.head.querySelectorAll('style').length;
        value.install('brand', bundle(`ctx.add(G.Registry.define('yuri.provider-icon'),{providerID:'custom-a',icon:'<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>'});`));
        expect(document.head.textContent).toContain('[aria-label="custom-a logo"]');
        value.uninstall('brand');
        expect(document.head.querySelectorAll('style')).toHaveLength(before);
    });
    it('publishes hidden and unbound shortcut commands, with responsive scope, priority and enabled state', () => {
        const value = host();
        const calls = { count: 0 };
        Reflect.set(globalThis, '__shortcutCalls', calls);
        try {
            value.install('keys', bundle(`
                const enabled = S.createSignal(true);
                const priority = S.createSignal(5);
                ctx.add(G.Command, () => ({ id:'board', title:'Board', bind:'mod+m', hidden:true,
                    enabled:enabled[0](), priority:priority[0](), scope:'.board', editable:true,
                    run(){ globalThis.__shortcutCalls.count++; } }));
                ctx.add(G.Command, { id:'unbound', title:'Unbound', run(){} });
                ctx.add(G.Command, { id:'disable', title:'Disable', run(){enabled[1](false)} });
                ctx.add(G.Command, { id:'priority', title:'Priority', run(){priority[1](10)} });
            `));
            expect(value.getSnapshot().commands.some((command) => command.key === 'keys.board')).toBe(false);
            expect(value.getCommandShortcuts().find((command) => command.commandId === 'board')).toMatchObject({
                pluginId: 'keys', defaultCombo: 'mod+m', priority: 5, scope: '.board', editable: true,
            });
            expect(value.getCommandShortcuts().find((command) => command.commandId === 'unbound')?.defaultCombo).toBe('');
            expect(value.runShortcutCommand('keys', 'board')).toBe(true);
            expect(calls.count).toBe(1);
            value.runCommand('keys.priority');
            expect(value.getCommandShortcuts().find((command) => command.commandId === 'board')?.priority).toBe(10);
            value.runCommand('keys.disable');
            expect(value.getCommandShortcuts().some((command) => command.commandId === 'board')).toBe(false);
            expect(value.runShortcutCommand('keys', 'board')).toBe(false);
            expect(calls.count).toBe(1);
        } finally { Reflect.deleteProperty(globalThis, '__shortcutCalls'); }
    });
    it('keeps command metadata stable across 50 unrelated session changes and invokes the latest command', () => {
        const value = host();
        value.install('stable', bundle(`ctx.add(G.Command, {id:'run',title:'Run',bind:'mod+m',run(){return false}});`));
        const commands = value.getCommandShortcuts();
        for (let index = 0; index < 50; index++) value.setSession({ id: String(index), directory: '/work' });
        expect(value.getCommandShortcuts()).toBe(commands);
        expect(value.runShortcutCommand('stable', 'run')).toBe(false);
        expect(value.runCommand('stable.run')).toBeUndefined();
        value.install('stable', bundle(`ctx.add(G.Command, {id:'run',title:'Run',bind:'mod+x',run(){}});`, '2'));
        expect(value.getCommandShortcuts()[0].defaultCombo).toBe('mod+x');
        value.uninstall('stable');
        expect(value.getCommandShortcuts()).toEqual([]);
        expect(value.runShortcutCommand('stable', 'run')).toBe(false);
    });
    it('isolates invalid priority/scope and removes failed shortcuts without blocking other plugins', () => {
        const value = host();
        value.install('healthy', bundle(`ctx.add(G.Command,{id:'run',title:'Run',bind:'mod+m',run(){}})`));
        for (const [id, fields] of [['priority', 'priority:Infinity'], ['scope', "scope:'['"], ['binding', 'bind:42'], ['scope-type', 'scope:42']]) {
            value.install(id, bundle(`ctx.add(G.Command,{id:'run',title:'Run',bind:'mod+m',${fields},run(){}})`));
            expect(value.getSnapshot().plugins.find((plugin) => plugin.id === id)?.status).toBe('failed');
        }
        value.install('throws', bundle(`ctx.add(G.Command,{id:'run',title:'Run',bind:'mod+x',run(){throw new Error('failed command')}})`));
        value.runShortcutCommand('throws', 'run');
        expect(value.getCommandShortcuts().map((command) => command.pluginId)).toEqual(['healthy']);
    });
    it('uses tuple identities and owner-local lookup for dotted command/plugin IDs', () => {
        const value = host();
        value.install('one.two', bundle(`ctx.add(G.Command,{id:'run',title:'First',run(){return false}})`));
        value.install('one', bundle(`ctx.add(G.Command,{id:'two.run',title:'Second',run(){}})`));
        const commands = value.getCommandShortcuts();
        expect(commands[0].id).not.toBe(commands[1].id);
        expect(value.runShortcutCommand('one.two', 'run')).toBe(false);
        expect(value.runShortcutCommand('one', 'two.run')).toBe(true);
    });
    it('supports declarative yuri.page.bind, Command.page targets, and legacy single-page command inference', () => {
        const value = host();
        // 1. Declarative yuri.page.bind
        value.install('declarative', bundle(`
            ctx.add(G.Registry.define('yuri.page'), { id:'board', title:'Board', bind:'mod+m', render:()=>document.createElement('div') });
        `));
        // 2. Explicit Command.page target
        value.install('explicit', bundle(`
            ctx.add(G.Registry.define('yuri.page'), { id:'a', title:'A', render:()=>document.createElement('div') });
            ctx.add(G.Registry.define('yuri.page'), { id:'b', title:'B', render:()=>document.createElement('div') });
            ctx.add(G.Command, { id:'open-b', title:'Open B', bind:'mod+shift+b', page:'b', run(){} });
        `));
        // 3. Legacy single-page plugin (like zmultica): Command.bind without page field infers the sole pageKey; scoped command does not.
        value.install('zmultica', bundle(`
            ctx.add(G.Registry.define('yuri.page'), { id:'kanban', title:'Multica', render:()=>document.createElement('div') });
            ctx.add(G.Command, { id:'toggle-board', title:'Multica Board', bind:'mod+m', run(){} });
            ctx.add(G.Command, { id:'local-new', title:'New Card', bind:'n', scope:'.board', run(){} });
        `));
        // 4. Invalid page bind / command page isolated without breaking healthy plugins
        value.install('bad-page-bind', bundle(`
            ctx.add(G.Registry.define('yuri.page'), { id:'main', title:'Bad', bind:'   ', render:()=>document.createElement('div') });
        `));
        value.install('bad-cmd-page', bundle(`
            ctx.add(G.Command, { id:'run', title:'Bad', page:42, run(){} });
        `));

        const shortcuts = value.getCommandShortcuts();
        expect(shortcuts.find((s) => s.pluginId === 'declarative')).toMatchObject({
            id: 'gui-plugin-page:["declarative","board"]',
            defaultCombo: 'mod+m',
            pageKey: JSON.stringify(['declarative', 'board']),
            declarative: true,
        });
        expect(shortcuts.find((s) => s.pluginId === 'explicit' && s.commandId === 'open-b')).toMatchObject({
            id: 'gui-plugin:["explicit","open-b"]',
            defaultCombo: 'mod+shift+b',
            pageKey: JSON.stringify(['explicit', 'b']),
            declarative: true,
        });
        expect(shortcuts.find((s) => s.pluginId === 'zmultica' && s.commandId === 'toggle-board')).toMatchObject({
            id: 'gui-plugin:["zmultica","toggle-board"]',
            defaultCombo: 'mod+m',
            pageKey: JSON.stringify(['zmultica', 'kanban']),
        });
        expect(shortcuts.find((s) => s.pluginId === 'zmultica' && s.commandId === 'toggle-board')?.declarative).toBeUndefined();
        expect(shortcuts.find((s) => s.pluginId === 'zmultica' && s.commandId === 'local-new')?.pageKey).toBeUndefined();
        expect(value.getSnapshot().plugins.find((p) => p.id === 'bad-page-bind')?.status).toBe('failed');
        expect(value.getSnapshot().plugins.find((p) => p.id === 'bad-cmd-page')?.status).toBe('failed');
    });
    it('blocks even CJS evaluation until the required mobile network is ready', () => {
        const value = host(undefined, undefined, true);
        const input = bundle(`document.body.dataset.guiSetup = 'yes'`);
        input.code = `document.body.dataset.guiEvaluated = 'yes'; ${input.code}`;
        expect(() => value.install('mobile', input)).toThrow('Mobile plugin Relay is not ready');
        expect(document.body.dataset.guiEvaluated).toBeUndefined();
        expect(document.body.dataset.guiSetup).toBeUndefined();
        value.setMobilePageNetworkReady(true);
        value.install('mobile', input);
        expect(document.body.dataset.guiEvaluated).toBe('yes');
        expect(document.body.dataset.guiSetup).toBe('yes');
        delete document.body.dataset.guiEvaluated;
        delete document.body.dataset.guiSetup;
    });
    it('allows React development prop inspection without touching private capability proxies', () => {
        const value = host();
        value.install('inspection', bundle(''));
        // React's development performance metadata probes object props, then enumerates three levels.
        const inspect = (object: unknown, depth = 0): void => {
            if (!object || typeof object !== 'object') return;
            Reflect.get(object, '$$typeof');
            Object.prototype.toString.call(object);
            if (depth >= 3) return;
            for (const key in object) {
                if (Object.hasOwn(object, key) && !key.startsWith('_')) inspect(Reflect.get(object, key), depth + 1);
            }
        };
        expect(() => inspect(value)).not.toThrow();
        value.setSession({ id: 'a', directory: '/a' });
        expect(() => inspect(value)).not.toThrow();
        expect(value.getSnapshot().plugins[0].status).toBe('active');
        value.install('unsupported-screen', bundle('ctx.screen.current().missingCapability'));
        expect(value.getSnapshot().plugins.find((plugin) => plugin.id === 'unsupported-screen')).toMatchObject({
            status: 'failed', errorCode: 'GUI_PLUGIN_UNSUPPORTED', error: expect.stringContaining('screen.missingCapability'),
        });
    });

    it('registers appearance through the real SDK, ignores unrelated session updates and cleans failed providers', () => {
        const value = host();
        value.install('skin', bundle(`
            const Theme = G.Registry.define('yuri.theme');
            ctx.add(Theme,{id:'ink',title:'Ink',variant:'dark',colors:{primary:{base:'#123456'}}});
            ctx.add(G.Registry.define('yuri.branding'),{id:'logo',title:'Logo',logo:{svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>'}});
        `));
        expect(value.getSnapshot().plugins[0].status).toBe('active');
        const appearance = value.appearanceCatalog.getSnapshot();
        expect(appearance.themes).toHaveLength(1); expect(appearance.branding).toHaveLength(1);
        const notify = vi.fn(); value.appearanceCatalog.subscribe(notify);
        for (let i = 0; i < 50; i++) value.setSession({ id: `s${i}`, directory: '/work' });
        expect(value.appearanceCatalog.getSnapshot()).toBe(appearance); expect(notify).not.toHaveBeenCalled();
        value.install('bad-skin', bundle(`ctx.add(G.Registry.define('yuri.theme'),{id:'bad',title:'Bad',variant:'wrong'});`));
        expect(value.getSnapshot().plugins.find((entry) => entry.id === 'bad-skin')?.status).toBe('failed');
        expect(value.appearanceCatalog.getSnapshot()).toBe(appearance);
        value.uninstall('skin'); expect(value.appearanceCatalog.getSnapshot().themes).toEqual([]);
    });
    it('mounts global pages through the shared Solid owner with own options, independent of sessions', () => {
        const open = vi.fn(() => true);
        const value = host(undefined, open);
        const counts = { renders: 0, cleanups: 0, ownConfig: false };
        Reflect.set(globalThis, '__guiPageCounts', counts);
        try {
            const code = bundle(`
                const pages = ctx.use(G.Contract.define('yuri.pages'));
                ctx.add(G.Registry.define('yuri.page'), { id:'main',title:'Usage',render(){
                    globalThis.__guiPageCounts.renders++;
                    const own = G.usePlugin();
                    globalThis.__guiPageCounts.ownConfig = own === ctx && own.options.apiKey === 'fixture-only-key';
                    S.onCleanup(()=>globalThis.__guiPageCounts.cleanups++);
                    const node=document.createElement('input'); node.value='local state'; return node;
                }});
                ctx.add(G.TitlebarItem,()=>({id:'open',label:'Usage',icon:'window-analytics',pressed:pages().value.current()==='main',run(){pages().value.open('main')}}));
                ctx.add(G.Command,{id:'foreign',title:'Foreign',run(){pages().value.open('other:main')}});
            `);
            value.install('one', { ...code, options: { apiKey: 'fixture-only-key' } });
            const key = JSON.stringify(['one', 'main']);
            expect(value.getSnapshot().pages).toEqual([{ key, pluginId: 'one', title: 'Usage', icon: undefined }]);
            expect(JSON.stringify(value.getSnapshot())).not.toContain('fixture-only-key');
            value.runTitlebarItem(value.getSnapshot().titlebarItems[0].key);
            expect(open).toHaveBeenCalledExactlyOnceWith(key);
            value.runCommand('one.foreign');
            expect(open).toHaveBeenCalledTimes(1);
            value.setPage(key);
            expect(value.getSnapshot().titlebarItems[0].pressed).toBe(true);
            const node = document.createElement('div'); document.body.append(node);
            const stop = value.mountPage(key, node);
            const input = node.querySelector('input');
            expect(counts.ownConfig).toBe(true);
            for (let i = 0; i < 50; i++) value.setSession({ id: `s${i}`, directory: '/work' });
            value.setSession(undefined);
            expect(node.querySelector('input')).toBe(input);
            expect(counts).toEqual({ renders: 1, cleanups: 0, ownConfig: true });
            value.setPage(undefined);
            expect(value.getSnapshot().titlebarItems[0].pressed).toBe(false);
            stop(); stop();
            expect(counts.cleanups).toBe(1);
            expect(node.children).toHaveLength(0);
            value.mountPage(key, node);
            value.uninstall('one');
            expect(counts.cleanups).toBe(2);
            expect(node.children).toHaveLength(0);
            expect(value.getSnapshot().pages).toEqual([]);
        } finally { Reflect.deleteProperty(globalThis, '__guiPageCounts'); }
    });

    it('isolates page ids, replaces mounts, rejects reserved contracts and gates mobile mounts on the network', () => {
        const open = vi.fn(() => true);
        const value = host(undefined, open);
        const code = bundle(`
            const api=ctx.use(G.Contract.define('yuri.pages'));
            ctx.add(G.Registry.define('yuri.page'),{id:'main',title:ctx.id,render:()=>document.createElement('input')});
            ctx.add(G.Command,{id:'open',title:'Open',run(){if(api().status==='active')api().value.open('main')}});
        `);
        value.install('one:two', code); value.install('one', code);
        const [first, second] = value.getSnapshot().pages;
        expect(first.key).not.toBe(second.key);
        const node = document.createElement('div');
        value.mountPage(first.key, node);
        expect(node.children).toHaveLength(1);
        value.install('one:two', { ...code, revision: '2' });
        expect(node.children).toHaveLength(0);
        value.setAppearance({ locale: 'en', mode: 'dark', narrow: true });
        value.runCommand('one.open');
        expect(() => value.mountPage(second.key, node)).toThrow('Mobile page Relay is not ready');
        expect(node.children).toHaveLength(0);
        expect(open).not.toHaveBeenCalled();
        value.setMobilePageNetworkReady(true);
        value.runCommand('one.open');
        expect(open).toHaveBeenCalledExactlyOnceWith(second.key);
        const stopMobile = value.mountPage(second.key, node);
        expect(node.children).toHaveLength(1);
        stopMobile();
        value.setMobilePageNetworkReady(false);
        expect(() => value.mountPage(second.key, node)).toThrow('Mobile page Relay is not ready');
        value.setAppearance({ locale: 'en', mode: 'dark', narrow: false });
        value.runCommand('one.open');
        expect(open).toHaveBeenCalledTimes(2);
        value.install('invalid', bundle(`ctx.add(G.Registry.define('yuri.page'),{id:'bad',title:'Bad'})`));
        expect(value.getSnapshot().plugins.find((p)=>p.id==='invalid')?.status).toBe('failed');
        value.install('reserved', bundle(`ctx.provide(G.Contract.define('yuri.pages'),{})`));
        expect(value.getSnapshot().plugins.find((p)=>p.id==='reserved')?.status).toBe('failed');
        value.install('wrong-token', bundle(`ctx.use(G.Registry.define('yuri.pages'))`));
        expect(value.getSnapshot().plugins.find((p)=>p.id==='wrong-token')?.status).toBe('failed');
        expect(value.getSnapshot().pages).toHaveLength(2);
        value.dispose();
        expect(value.getSnapshot().pages).toEqual([]);
    });

    it('attributes page render failures without clearing unrelated pages', async () => {
        const value = host(undefined, () => true);
        value.install('broken', bundle(`ctx.add(G.Registry.define('yuri.page'),{id:'main',title:'Bad',render(){throw new Error('render failed')}})`));
        value.install('healthy', bundle(`ctx.add(G.Registry.define('yuri.page'),{id:'main',title:'Good',render:()=>null})`));
        value.mountPage(JSON.stringify(['broken','main']), document.createElement('div'));
        await Promise.resolve();
        expect(value.getSnapshot().plugins.find((p)=>p.id==='broken')?.status).toBe('failed');
        expect(value.getSnapshot().pages.map((p)=>p.pluginId)).toEqual(['healthy']);
    });

    it('supports global titlebar actions, reactive fields, busy guards and lifecycle without a session', async () => {
        const value = host();
        const counts = { reads: 0, runs: 0 };
        Reflect.set(globalThis, '__guiTitlebarCounts', counts);
        try {
            value.install('toolbar', bundle(`
                const [busy,setBusy]=S.createSignal(false);
                const [shown,setShown]=S.createSignal(true);
                ctx.add(G.TitlebarItem,()=>{
                    globalThis.__guiTitlebarCounts.reads++;
                    return shown() ? {id:'open',label:ctx.t('label'),title:'Open dashboard',icon:'globe',busy:busy(),pressed:busy(),run(){globalThis.__guiTitlebarCounts.runs++}} : undefined;
                });
                ctx.add(G.Command,{id:'busy',title:'Busy',run(){setBusy(v=>!v)}});
                ctx.add(G.Command,{id:'show',title:'Show',run(){setShown(v=>!v)}});
            `, '1', `i18n:{en:{label:'Dashboard'},zh:{label:'仪表盘'}},`));
            expect(value.getSnapshot().plugins[0].status).toBe('active');
            const item = value.getSnapshot().titlebarItems[0];
            expect(item).toMatchObject({pluginId:'toolbar',label:'Dashboard',title:'Open dashboard',icon:'globe',busy:false,pressed:false,actionable:true});
            await value.runTitlebarItem(item.key);
            expect(counts.runs).toBe(1);
            const reads = counts.reads;
            for (let i = 0; i < 50; i++) value.setSession({id:`s${i}`,directory:'/work'});
            value.setSession(undefined);
            expect(counts.reads).toBe(reads);
            value.runCommand('toolbar.busy');
            expect(value.getSnapshot().titlebarItems[0]).toMatchObject({busy:true,pressed:true});
            value.runTitlebarItem(item.key);
            expect(counts.runs).toBe(1);
            value.setAppearance({locale:'zh',mode:'dark',narrow:true});
            expect(value.getSnapshot().titlebarItems[0]).toMatchObject({key:item.key,label:'仪表盘'});
            value.runCommand('toolbar.show');
            expect(value.getSnapshot().titlebarItems).toEqual([]);
            value.runTitlebarItem(item.key);
            expect(counts.runs).toBe(1);
            value.runCommand('toolbar.show');
            value.uninstall('toolbar');
            expect(value.getSnapshot().titlebarItems).toEqual([]);
            value.runTitlebarItem(item.key);
            expect(counts.runs).toBe(1);
        } finally { Reflect.deleteProperty(globalThis, '__guiTitlebarCounts'); }
    });

    it('publishes self-contained titlebar images, reacts to icon changes and isolates invalid artwork', () => {
        const value = host();
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></svg>';
        const png = 'data:image/png;base64,iVBORw0KGgo=';
        value.install('images', bundle(`
            const [icon,setIcon]=S.createSignal(${JSON.stringify(svg)});
            ctx.add(G.TitlebarItem,()=>({id:'image',label:'Image',icon:icon(),run(){}}));
            ctx.add(G.TitlebarItem,{id:'invalid',label:'Invalid',icon:'data:text/html;base64,PHNjcmlwdC8+'});
            ctx.add(G.TitlebarItem,{id:'named',label:'Named',icon:'globe'});
            ctx.add(G.Command,{id:'change',title:'Change',run(){setIcon(${JSON.stringify(png)})}});
        `));
        expect(value.getSnapshot().plugins[0].status).toBe('active');
        expect(value.getSnapshot().titlebarItems.map((item) => item.icon)).toEqual([
            `data:image/svg+xml,${encodeURIComponent(svg)}`, undefined, 'globe',
        ]);
        value.runCommand('images.change');
        expect(value.getSnapshot().titlebarItems[0].icon).toBe(png);
        value.uninstall('images');
        expect(value.getSnapshot().titlebarItems).toEqual([]);
    });

    it('isolates titlebar IDs and action failures, and replaces stale actions on reload', async () => {
        const value = host();
        value.install('demo', bundle(`ctx.add(G.TitlebarItem,{id:'tools:open',label:'First',run(){throw new Error('old')}})`));
        value.install('demo:tools', bundle(`ctx.add(G.TitlebarItem,{id:'open',label:'Second'})`));
        const [first, second] = value.getSnapshot().titlebarItems;
        expect(first.key).not.toBe(second.key);
        expect(second.actionable).toBe(false);
        value.install('demo', bundle(`ctx.add(G.TitlebarItem,{id:'tools:open',label:'Replacement',async run(){throw new Error('new')}})`,'2'));
        await value.runTitlebarItem(first.key);
        expect(value.getSnapshot().plugins.find(item=>item.id==='demo')).toMatchObject({status:'failed',error:'new'});
        expect(value.getSnapshot().titlebarItems).toEqual([second]);
        value.dispose();
        expect(value.getSnapshot().titlebarItems).toEqual([]);
    });

    it('routes a titlebar dashboard action through the existing native IPC lease', async () => {
        const value = host();
        const request = vi.fn<NativeGuiBridge['request']>(async () => ({ok:true,value:undefined}));
        const code = bundle(`
            const dashboard=ctx.main(G.Ipc.define({id:'dashboard.open',methods:{open:{}}}));
            ctx.add(G.TitlebarItem,{id:'dashboard',label:'Dashboard',run:()=>dashboard.open()});
            ctx.add(G.Command,{id:'open',title:'Open dashboard',run:()=>dashboard.open()});
        `);
        const native = new NativeGuiSession({request,subscribe:()=>()=>{}},{lease:'local-lease',os:'macos',app:{version:'1',packaged:false},bundle:code});
        value.install('dashboard', code, native);
        await value.runTitlebarItem(value.getSnapshot().titlebarItems[0].key);
        await value.runCommand('dashboard.open');
        expect(request.mock.calls.filter(([action])=>action==='call')).toHaveLength(2);
        expect(request).toHaveBeenCalledWith('call',expect.objectContaining({lease:'local-lease',ipc:'dashboard.open',method:'open'}));
        value.uninstall('dashboard');
        expect(native.active).toBe(false);
        expect(request).toHaveBeenCalledWith('release',{lease:'local-lease'});
    });

    it('binds action slots to each mounted instance and captures fresh content only on invocation', async () => {
        const value = host();
        value.setSession({ id: 'one', directory: '/work' });
        const surfaces: import('./preview-actions').PreviewActionSurface[] = [];
        Reflect.set(globalThis, '__previewSurfaces', surfaces);
        try {
            value.install('actions', bundle(`
                const api = ctx.use(G.Contract.define('yuri.previewActions'));
                ctx.add(G.Panel, {id:'p',region:'side',list:()=>[{id:'a',title:'A'}],render(){
                    const content = document.createElement('input'); content.value = 'initial';
                    api().value.register({element:content,capture:async()=>{await globalThis.__previewCaptureDelay; return {html:content.value,width:600,height:800}},render(surface){
                        globalThis.__previewSurfaces.push(surface);
                        const button = document.createElement('button'); button.textContent='Export'; return button;
                    }});
                    return content;
                }});
            `));
            const first = document.createElement('div'), second = document.createElement('div');
            const firstActions = document.createElement('div'), secondActions = document.createElement('div');
            const stopFirst = value.mountPanel('actions:a', first, firstActions);
            value.mountPanel('actions:a', second, secondActions);
            expect(firstActions.querySelectorAll('button')).toHaveLength(1);
            expect(secondActions.querySelectorAll('button')).toHaveLength(1);
            expect(first.querySelector('button')).toBeNull();
            first.querySelector('input')!.value = 'changed first';
            second.querySelector('input')!.value = 'changed second';
            expect(await surfaces[0].snapshot()).toMatchObject({ html: 'changed first' });
            expect(await surfaces[1].snapshot()).toMatchObject({ html: 'changed second' });
            const region = first.querySelector('input')!;
            second.append(region);
            await expect(surfaces[0].snapshot()).rejects.toThrow('owning panel');
            first.append(region);
            stopFirst();
            expect(firstActions.children).toHaveLength(0);
            expect(surfaces[0].signal.aborted).toBe(true);
            await expect(surfaces[0].snapshot()).rejects.toMatchObject({ name: 'AbortError' });
            expect(surfaces[1].signal.aborted).toBe(false);
            expect(await surfaces[1].snapshot()).toMatchObject({ html: 'changed second' });
            let finishCapture!: () => void;
            Reflect.set(globalThis, '__previewCaptureDelay', new Promise<void>(resolve => { finishCapture = resolve; }));
            const pending = surfaces[1].snapshot();
            value.uninstall('actions');
            finishCapture();
            await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
            expect(secondActions.children).toHaveLength(0);
            expect(surfaces[1].signal.aborted).toBe(true);
        } finally { Reflect.deleteProperty(globalThis, '__previewSurfaces'); Reflect.deleteProperty(globalThis, '__previewCaptureDelay'); }
    });

    it('rejects preview action registration outside a mounted panel and protects the host token', () => {
        const value = host();
        value.install('outside', bundle(`ctx.use(G.Contract.define('yuri.previewActions'))().value.register({capture:async()=>({}),render:()=>document.createElement('button')})`));
        expect(value.getSnapshot().plugins[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('owning mounted panel') });
        value.install('override', bundle(`ctx.provide(G.Contract.define('yuri.previewActions'), {})`));
        expect(value.getSnapshot().plugins[1]).toMatchObject({ status: 'failed', error: expect.stringContaining('Yuri host') });
    });

    it('keeps mounted tab consumers quiet across unrelated derivations without freezing changed fields or accessors', () => {
        const value = host();
        value.setSession({ id: 'one', directory: '/work' });
        const counts = { plain: 0, accessor: 0, mutable: 0 };
        Reflect.set(globalThis, '__guiTabCounts', counts);
        try {
            value.install('tabs', bundle(`
                const [title, setTitle] = S.createSignal('before');
                const mutable = {id:'mutable', title:'before'};
                ctx.add(G.Command, {id:'rename', title:'Rename', run(){setTitle('after')}});
                ctx.add(G.Panel, {id:'p', region:'side', list(){
                    const captured = title();
                    mutable.title = captured;
                    return [{id:'plain', title:captured}, {id:'accessor', get title(){return captured}}, mutable];
                }, render(props){
                    const node = document.createElement('span');
                    S.createRenderEffect(() => {globalThis.__guiTabCounts[props.tab.id]++; node.textContent = props.tab.title});
                    return node;
                }});
            `));
            const plain = document.createElement('div'), accessor = document.createElement('div'), mutable = document.createElement('div');
            const stopPlain = value.mountPanel('tabs:plain', plain), stopAccessor = value.mountPanel('tabs:accessor', accessor);
            const stopMutable = value.mountPanel('tabs:mutable', mutable);
            const original = plain.firstChild;
            for (let n = 0; n < 50; n++) value.install('unrelated', bundle('', String(n)));
            expect(counts.plain).toBe(1);
            expect(counts.mutable).toBe(1);
            expect(plain.firstChild).toBe(original);
            value.runCommand('tabs.rename');
            expect(counts.plain).toBe(2);
            expect(plain.textContent).toBe('after');
            expect(accessor.textContent).toBe('after');
            expect(mutable.textContent).toBe('after');
            expect(counts.mutable).toBe(2);
            expect(plain.firstChild).toBe(original);
            stopPlain(); stopAccessor(); stopMutable();
            const stopped = { ...counts };
            value.setAppearance({locale:'en',mode:'light',narrow:false});
            value.uninstall('tabs');
            expect(counts).toEqual(stopped);
        } finally { Reflect.deleteProperty(globalThis, '__guiTabCounts'); }
    });

    it('publishes synchronous empty and failed session snapshots and ignores released or late actions', async () => {
        const value = host();
        const snapshots: ReturnType<GuiPluginHost['getSnapshot']>[] = [];
        value.subscribe(() => snapshots.push(value.getSnapshot()));
        value.setSession({id:'empty',directory:'/work'});
        expect(snapshots.at(-1)?.sessionKey).toBe('test-runtime\nempty');
        value.install('failure', bundle(`throw new Error('setup failed')`));
        expect(value.getSnapshot().plugins[0].status).toBe('failed');
        value.setSession({id:'failed',directory:'/work'});
        expect(snapshots.at(-1)?.sessionKey).toBe('test-runtime\nfailed');
        value.uninstall('failure');
        expect(snapshots.at(-1)?.plugins).toEqual([]);
        value.install('late', bundle(`
            globalThis.__guiLateAction = () => ctx.layout.open('late:tab', ctx.sessions.current());
            ctx.add(G.Command, {id:'fail',title:'Fail',async run(){await Promise.resolve(); throw new Error('late failure')}});
        `));
        const pending = value.runCommand('late.fail');
        value.uninstall('late');
        const empty = value.getSnapshot();
        (Reflect.get(globalThis, '__guiLateAction') as () => void)();
        await pending;
        expect(value.getSnapshot()).toBe(empty);
        value.setSession(undefined);
        expect(snapshots.at(-1)?.sessionKey).toBeUndefined();
        const ended = snapshots.length;
        value.dispose();
        value.setSession({id:'ignored',directory:'/work'});
        expect(snapshots).toHaveLength(ended);
        Reflect.deleteProperty(globalThis, '__guiLateAction');
    });

    it('owns custom file icon registration through reload, failure, disable and disposal', () => {
        const value = host();
        const icon = (color: string) => `ctx.add(G.Registry.define('yuri.file-icon'),{id:'icon',extensions:['eficy'],svg:'<svg xmlns="http://www.w3.org/2000/svg"><path fill="${color}" d="M0 0h16v16z"/></svg>'});`;
        value.install('first', bundle(icon('red')));
        const original = value.fileIcons.get('card.eficy');
        expect(original).toContain('data:image/svg+xml,');
        value.install('second', bundle(icon('blue')));
        expect(value.fileIcons.get('card.eficy')).not.toBe(original);
        value.uninstall('second');
        expect(value.fileIcons.get('card.eficy')).toBe(original);
        value.install('first', bundle(icon('green'), '2'));
        expect(decodeURIComponent(value.fileIcons.get('card.eficy')!)).toContain('green');
        value.install('first', bundle(icon('blue') + `ctx.add(G.Command,{id:'fail',title:'Fail',run(){throw new Error('broken')}});`, '3'));
        value.runCommand('first.fail');
        expect(value.fileIcons.get('card.eficy')).toBeUndefined();
        expect(value.getSnapshot().plugins[0].status).toBe('failed');
        value.install('first', bundle(icon('red'), '3'));
        expect(value.fileIcons.get('card.eficy')).toBe(original);
        value.uninstall('first');
        expect(value.fileIcons.get('card.eficy')).toBeUndefined();
        value.install('first', bundle(icon('red')));
        value.dispose();
        expect(value.fileIcons.get('card.eficy')).toBeUndefined();
    });

    it('keeps file previews active when optional icon validation fails', () => {
        const value = host();
        value.install('valid', bundle(`ctx.add(G.Registry.define('yuri.file-icon'),{id:'icon',extensions:['eficy'],svg:'<svg xmlns="http://www.w3.org/2000/svg"/>'});`));
        const current = value.fileIcons.get('a.eficy');
        value.setSession({ id: 'one', directory: '/work' });
        value.install('invalid', bundle(`
            ctx.add(G.Registry.define('yuri.file-icon'),{id:'icon',extensions:['eficy'],svg:'https://example.com/icon.svg'});
            ctx.add(G.LinkHandler,{match:link=>link.href.endsWith('.eficy'),open:link=>ctx.layout.open('invalid:'+link.href,link.session)});
            ctx.add(G.Panel,{id:'files',region:'side',list:({open})=>open.map(id=>({id,title:id,file:id})),render:()=>null});
        `));
        expect(value.getSnapshot().plugins.find((plugin) => plugin.id === 'invalid')?.status).toBe('active');
        expect(value.getSnapshot().plugins.find((plugin) => plugin.id === 'invalid')?.error).toBeTruthy();
        expect(value.fileIcons.get('a.eficy')).toBe(current);
        value.registerFileView('/work/report.eficy');
        expect(value.openLink({ href: '/work/report.eficy' })).toBe(true);
        expect(value.filePanel('/work/report.eficy')?.pluginId).toBe('invalid');
    });

    it('does zero icon parsing, encoding or notification for unrelated session/layout updates', () => {
        const value = host(), counts = { reads: 0 };
        Reflect.set(globalThis, '__guiIconCounts', counts);
        value.install('icons', bundle(`
            ctx.add(G.Registry.define('yuri.file-icon'),()=>{ globalThis.__guiIconCounts.reads++; return {id:'icon',extensions:['eficy'],svg:'<svg xmlns="http://www.w3.org/2000/svg"/>'} });
            ctx.add(G.Panel,{id:'p',region:'side',list:({open})=>open.map(id=>({id,title:id})),render:()=>null});
        `));
        const notify = vi.fn(), reads = counts.reads;
        value.fileIcons.subscribe(notify);
        const encode = vi.spyOn(globalThis, 'encodeURIComponent');
        const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
        try {
            for (let i = 0; i < 50; i++) {
                value.setSession({ id: `s${i}`, directory: '/work' });
                value.selectPanel('icons:tab'); value.hidePanel(); value.closePanel('icons:tab');
                value.setAppearance({ locale: 'en', mode: i % 2 ? 'light' : 'dark', narrow: false });
                value.install('unrelated', bundle('', String(i)));
            }
            expect(counts.reads).toBe(reads);
            expect(notify).not.toHaveBeenCalled();
            expect(encode).not.toHaveBeenCalled();
            expect(parse).not.toHaveBeenCalled();
        } finally { encode.mockRestore(); parse.mockRestore(); Reflect.deleteProperty(globalThis, '__guiIconCounts'); }
    });

    it('retracts stale icons on invalid reactive replacement without disabling commands', () => {
        const value = host();
        value.install('icons', bundle(`
            const [invalid,setInvalid]=S.createSignal(false);
            ctx.add(G.Registry.define('yuri.file-icon'),()=>({id:'icon',extensions:['eficy'],svg:invalid()?'invalid':'<svg xmlns="http://www.w3.org/2000/svg"/>'}));
            ctx.add(G.Command,{id:'toggle',title:'Toggle',run(){setInvalid(v=>!v)}});
        `));
        expect(value.fileIcons.get('a.eficy')).toBeDefined();
        value.runCommand('icons.toggle');
        expect(value.fileIcons.get('a.eficy')).toBeUndefined();
        expect(value.getSnapshot().plugins[0]).toMatchObject({ status: 'active', error: expect.any(String) });
        expect(value.getSnapshot().commands).toHaveLength(1);
        value.runCommand('icons.toggle');
        expect(value.fileIcons.get('a.eficy')).toBeDefined();
        expect(value.getSnapshot().plugins[0].error).toBeUndefined();
    });

    it('isolates throwing icon accessors during setup and reactive updates, then clears their recovered diagnostic', () => {
        const value = host();
        value.install('icons', bundle(`
            const [broken,setBroken]=S.createSignal(true);
            ctx.add(G.Registry.define('yuri.file-icon'),()=>{
                if(broken()) throw new Error('icon accessor failed');
                return {id:'icon',extensions:['eficy'],svg:'<svg xmlns="http://www.w3.org/2000/svg"/>'};
            });
            ctx.add(G.Command,{id:'toggle',title:'Toggle',run(){setBroken(v=>!v)}});
        `));
        expect(value.getSnapshot().plugins[0]).toMatchObject({ status: 'active', error: 'icon accessor failed' });
        expect(value.getSnapshot().commands).toHaveLength(1);
        expect(value.fileIcons.get('a.eficy')).toBeUndefined();
        value.runCommand('icons.toggle');
        expect(value.getSnapshot().plugins[0].error).toBeUndefined();
        expect(value.fileIcons.get('a.eficy')).toBeDefined();
        value.runCommand('icons.toggle');
        expect(value.getSnapshot().plugins[0]).toMatchObject({ status: 'active', error: 'icon accessor failed' });
        expect(value.fileIcons.get('a.eficy')).toBeUndefined();
    });

    it('preserves non-icon diagnostics when an icon recovers and still fails non-icon setup accessors', () => {
        const value = host();
        value.install('icons', bundle(`
            const [broken,setBroken]=S.createSignal(true);
            const stop=ctx.add(G.Style,()=>{ S.onCleanup(()=>{throw new Error('style cleanup failed')}); return ''; });
            ctx.add(G.Registry.define('yuri.file-icon'),()=>({id:'icon',extensions:['eficy'],svg:broken()?'invalid':'<svg xmlns="http://www.w3.org/2000/svg"/>'}));
            ctx.add(G.Command,{id:'recover',title:'Recover',run(){stop();setBroken(false)}});
        `));
        value.runCommand('icons.recover');
        expect(value.fileIcons.get('a.eficy')).toBeDefined();
        expect(value.getSnapshot().plugins[0]).toMatchObject({ status: 'active', error: expect.stringContaining('style cleanup failed') });
        value.install('broken', bundle(`ctx.add(G.Command,()=>{throw new Error('command accessor failed')});`));
        expect(value.getSnapshot().plugins.find((plugin) => plugin.id === 'broken')).toMatchObject({ status: 'failed', error: 'command accessor failed' });
    });

    it('updates reactive icons and retracts manually released contributions', () => {
        const value = host();
        value.install('icons', bundle(`
            const [enabled,setEnabled]=S.createSignal(true);
            const stop=ctx.add(G.Registry.define('yuri.file-icon'),()=>enabled()?{id:'icon',extensions:['eficy'],svg:'<svg xmlns="http://www.w3.org/2000/svg"/>'}:undefined);
            ctx.add(G.Command,{id:'toggle',title:'Toggle',run(){setEnabled(v=>!v)}});
            ctx.add(G.Command,{id:'remove',title:'Remove',run:stop});
        `));
        expect(value.fileIcons.get('a.eficy')).toBeDefined();
        value.runCommand('icons.toggle');
        expect(value.fileIcons.get('a.eficy')).toBeUndefined();
        value.runCommand('icons.toggle');
        expect(value.fileIcons.get('a.eficy')).toBeDefined();
        value.runCommand('icons.remove');
        expect(value.fileIcons.get('a.eficy')).toBeUndefined();
    });

    it('reports whitelisted file extensions only when an active LinkHandler matches a registered file icon', () => {
        const value = host();
        value.install('eficy', bundle(`
            ctx.add(G.Registry.define('yuri.file-icon'),{id:'eficy',extensions:['.Eficy','ydsl'],svg:'<svg xmlns="http://www.w3.org/2000/svg"/>'});
            ctx.add(G.LinkHandler,{match:link=>link.href.endsWith('.eficy'),open:()=>{}});
        `));
        value.install('icon-only', bundle(`
            ctx.add(G.Registry.define('yuri.file-icon'),{id:'swift',extensions:['swift'],svg:'<svg xmlns="http://www.w3.org/2000/svg"/>'});
        `));
        value.install('throwing-handler', bundle(`
            ctx.add(G.LinkHandler,{match:()=>{throw new Error('probe');},open:()=>{}});
        `));
        expect(value.fileIcons.extensions()).toEqual(['eficy', 'swift', 'ydsl']);
        expect(value.fileExtensions()).toEqual(['eficy']);
        expect(value.getSnapshot().plugins.find((plugin) => plugin.id === 'throwing-handler')?.status).toBe('active');
        value.uninstall('eficy');
        expect(value.fileExtensions()).toEqual([]);
        value.dispose();
        expect(value.fileExtensions()).toEqual([]);
    });

    it('navigates official local links before dispatching a file handler, without recursive navigation', async () => {
        const focusFile = vi.fn(async () => {});
        const value = host(focusFile);
        value.setSession({ id: 'one', directory: '/work' });
        value.install('files', bundle(`
            globalThis.__openGuiLink = ctx.links.open;
            ctx.add(G.LinkHandler,{match:link=>link.href.endsWith('.ydsl'),open:link=>ctx.layout.open('files:'+link.href,link.session)});
            ctx.add(G.Panel,{id:'files',region:'side',list:({open})=>open.map(id=>({id,title:id,file:id})),render:()=>null});
        `));
        const open = Reflect.get(globalThis, '__openGuiLink') as (link: { href: string; base?: string }) => Promise<boolean> | boolean;
        try {
            expect(open({ href: '../中文 report.ydsl', base: '/work/nested' })).toBe(true);
            expect(focusFile).toHaveBeenLastCalledWith('/work/中文 report.ydsl', '/work');
            expect(value.getSnapshot().activePanel).toBeNull();
            value.registerFileView('/work/中文 report.ydsl');
            value.openLink({ href: '/work/中文 report.ydsl' });
            expect(focusFile).toHaveBeenCalledTimes(1);
            expect(value.filePanel('/work/中文 report.ydsl')).toMatchObject({ inline: true });
            for (const href of ['https://example.com/a.eficy', 'mailto:a.eficy', 'javascript:alert(1)']) expect(await open({ href })).toBe(false);
            expect(focusFile).toHaveBeenCalledTimes(1);
            await open({ href: 'file:///C:/demo/%E4%B8%AD%E6%96%87%20report.eficy' });
            expect(focusFile).toHaveBeenLastCalledWith('C:/demo/中文 report.eficy', '/work');
            value.dispose();
            expect(await open({ href: '/work/stale.eficy' })).toBe(false);
        } finally { Reflect.deleteProperty(globalThis, '__openGuiLink'); }
    });

    it('publishes exact contribution owners instead of requiring key prefix inference', () => {
        const value = host();
        value.setSession({ id: 'one', directory: '/work' });
        for (const id of ['demo', 'demo:tools']) value.install(id, bundle(`
            ctx.add(G.Panel,{id:'p',region:'side',list:()=>[{id:'tab',title:'Tab'}],render:()=>null});
            ctx.add(G.SettingsPage,{id:'settings',title:'Settings',render:()=>null});
        `));
        expect(value.getSnapshot().panels.map(({ key, pluginId }) => ({ key, pluginId }))).toEqual([
            { key: 'demo:tab', pluginId: 'demo' }, { key: 'demo:tools:tab', pluginId: 'demo:tools' },
        ]);
        expect(value.getSnapshot().settings.map(({ key, pluginId }) => ({ key, pluginId }))).toEqual([
            { key: 'demo:settings', pluginId: 'demo' }, { key: 'demo:tools:settings', pluginId: 'demo:tools' },
        ]);
    });

    it('does no derivation or publication for repeated layout states and intermediate file leases', () => {
        const value = host();
        value.setSession({ id: 'one', directory: '/work' });
        const counts = { list: 0, focus: 0, close: 0 };
        Reflect.set(globalThis, '__guiOperationCounts', counts);
        value.install('view', bundle(`
            ctx.add(G.Panel,{id:'p',region:'side',list:({open})=>{
                globalThis.__guiOperationCounts.list++;
                return open.map(id=>({id,title:id,file:id}));
            },render:()=>null,focus(){globalThis.__guiOperationCounts.focus++},close(){globalThis.__guiOperationCounts.close++}});
        `));
        value.selectPanel('view:a.ydsl');
        const notify = vi.fn();
        value.subscribe(notify);
        const snapshot = value.getSnapshot(), lists = counts.list;
        for (let index = 0; index < 50; index++) value.selectPanel('view:a.ydsl');
        expect(counts.list).toBe(lists);
        expect(counts.focus).toBe(51); // Explicit opening still requests focus.
        expect(notify).not.toHaveBeenCalled();
        expect(value.getSnapshot()).toBe(snapshot);
        value.hidePanel();
        notify.mockClear();
        const hiddenLists = counts.list;
        for (let index = 0; index < 50; index++) value.hidePanel();
        expect(counts.list).toBe(hiddenLists);
        expect(notify).not.toHaveBeenCalled();
        const release = value.registerFileView('/work/a.ydsl');
        notify.mockClear();
        const leaseLists = counts.list;
        for (let index = 0; index < 50; index++) value.registerFileView('/work/a.ydsl')();
        expect(counts.list).toBe(leaseLists);
        expect(notify).not.toHaveBeenCalled();
        expect(value.filePanel('/work/a.ydsl')).toBeDefined();
        release();
        expect(value.filePanel('/work/a.ydsl')).toBeUndefined();
        value.closePanel('view:a.ydsl');
        notify.mockClear();
        const closedLists = counts.list;
        for (let index = 0; index < 50; index++) value.closePanel('view:a.ydsl');
        expect(counts.close).toBe(1);
        expect(counts.list).toBe(closedLists);
        expect(notify).not.toHaveBeenCalled();
        Reflect.deleteProperty(globalThis, '__guiOperationCounts');
    });

    it('assigns file previews to the existing file view and releases it without opening a modal', () => {
        const value = host();
        value.setSession({ id: 'one', directory: '/work' });
        value.install('files', bundle(`
            ctx.add(G.LinkHandler,{match:link=>link.href.endsWith('.ydsl'),open:link=>ctx.layout.open('files:a.ydsl',link.session)});
            ctx.add(G.Panel,{id:'files',region:'side',list:({open})=>open.map(id=>({id,title:id,file:id})),render:()=>null});
        `));
        const release = value.registerFileView('/work/a.ydsl');
        value.openLink({ href: '/work/a.ydsl' });
        expect(value.filePanel('a.ydsl', '/work')).toMatchObject({ key: 'files:a.ydsl', file: '/work/a.ydsl', inline: true });
        const second = value.registerFileView('a.ydsl', '/work');
        release();
        expect(value.filePanel('/work/a.ydsl')).toBeDefined();
        second();
        expect(value.getSnapshot().activePanel).toBeNull();
        expect(value.filePanel('/work/a.ydsl')).toBeUndefined();
        value.selectPanel('files:a.ydsl');
        expect(value.getSnapshot().activePanel).toBe('files:a.ydsl');
        value.setSession({ id: 'two', directory: '/other' });
        expect(value.filePanel('/work/a.ydsl')).toBeUndefined();
    });
    it('keeps hidden commands callable and explicitly rejects unsupported file viewers', () => {
        const value = host();
        value.install('commands', bundle(`
            ctx.add(G.Command,{id:'hidden',title:'Hidden',hidden:true,run(){globalThis.__guiHiddenRan=true}});
            ctx.add(G.Command,{id:'invoke',title:'Invoke',run(){ctx.commands.run('commands.hidden')}});
        `));
        expect(value.getSnapshot().commands.map((command) => command.key)).toEqual(['commands.invoke']);
        value.runCommand('commands.invoke');
        expect(Reflect.get(globalThis, '__guiHiddenRan')).toBe(true);
        value.install('viewer', bundle(`ctx.add(require('@opencode/plugin/gui/file').FileViewer,{kinds:['document'],View(){return null}});`));
        expect(value.getSnapshot().plugins.find((plugin) => plugin.id === 'viewer')).toMatchObject({ status: 'failed', errorCode: 'GUI_PLUGIN_UNSUPPORTED', error: expect.stringContaining('registry.file.viewer') });
    });
    it('isolates failure, cleans styles and setup, and skips same-revision setup', () => {
        const value = host();
        value.install('good', bundle(`ctx.add(G.Style, '.plugin-fixture { color:red }'); ctx.add(G.Command,{id:'ok',title:'OK',run(){}}); S.onCleanup(() => { globalThis.__guiCleaned = (globalThis.__guiCleaned || 0) + 1 });`));
        const stable = value.getSnapshot();
        expect(stable.commands.map((item) => item.key)).toEqual(['good.ok']);
        expect(value.getSnapshot()).toBe(stable);
        value.install('good', bundle('throw new Error("not rerun")'));
        expect(value.getSnapshot()).toBe(stable);
        value.install('broken', bundle(`ctx.add(G.Style, '.broken-fixture {}'); throw new Error('setup failed')`));
        expect(value.getSnapshot().plugins.find((item) => item.id === 'broken')).toMatchObject({ status: 'failed', error: 'setup failed' });
        expect(value.getSnapshot().commands).toHaveLength(1);
        expect(document.head.textContent).not.toContain('.broken-fixture');
        value.uninstall('good');
        expect(document.head.textContent).not.toContain('.plugin-fixture');
        expect(Reflect.get(globalThis, '__guiCleaned')).toBeGreaterThan(0);
    });

    it('tracks localized commands and real usePlugin/usePanel mounted getters across session switches', () => {
        const value = host();
        value.setSession({ id: 'a', directory: '/a' });
        value.install('view', bundle(`
            ctx.add(G.Command, {id:'label', get title(){return ctx.t('label')},run(){}});
            ctx.add(G.Panel, {id:'view',region:'side', list: input => input.open.map(id => ({id,title:id})), render(props) {
                const p = G.usePlugin(); const frame = G.usePanel(); const node = document.createElement('div');
                S.createRenderEffect(() => node.textContent = [p.id, props.session.id, props.screen.file.root, frame.visible()].join('|'));
                return node;
            }});
            ctx.add(G.LinkHandler,{match: link => link.href === 'show', open: link => ctx.layout.open('view:main', link.session)});
        `, '1', `i18n:{en:{label:'English'},zh:{label:'中文'}},`));
        expect(value.openLink({ href: 'show' })).toBe(true);
        const element = document.createElement('div'); document.body.append(element);
        const stop = value.mountPanel('view:main', element);
        expect(element.textContent).toBe('view|a|/a|true');
        value.setAppearance({ locale: 'zh', mode: 'light', narrow: false });
        expect(value.getSnapshot().commands[0].title).toBe('中文');
        value.setSession({ id: 'b', directory: '/b' });
        expect(element.textContent).toBe('view|b|/b|false');
        value.openLink({ href: 'show' });
        expect(element.textContent).toBe('view|b|/b|true');
        value.hidePanel();
        expect(value.getSnapshot().panels).toHaveLength(1);
        expect(value.getSnapshot().activePanel).toBeNull();
        stop(); expect(element.textContent).toBe('');
    });

    it('official createKeyed follows contract generations and cleans scopes on unload', () => {
        const value = host();
        value.install('consumer', bundle(`
            const C = G.Contract.define('provider.api');
            G.createKeyed(ctx.use(C), api => { ctx.add(G.Command,{id:'live',title:api.title,run(){}}); });
        `));
        expect(value.getSnapshot().commands).toHaveLength(0);
        value.install('provider', bundle(`ctx.provide(G.Contract.define('provider.api'),{title:'first'});`));
        expect(value.getSnapshot().commands[0]?.title).toBe('first');
        value.install('provider', bundle(`ctx.provide(G.Contract.define('provider.api'),{title:'second'});`, '2'));
        expect(value.getSnapshot().commands.map((item) => item.title)).toEqual(['second']);
        value.uninstall('provider');
        expect(value.getSnapshot().commands).toHaveLength(0);
    });

    it('keeps noncurrent session layout writes scoped and rejects unsupported APIs', () => {
        const value = host();
        value.setSession({ id: 'a', directory: '/a' });
        value.install('scoped', bundle(`const a = ctx.sessions.current(); ctx.add(G.Command,{id:'open', title:'Open A', run(){ctx.layout.open('scoped:main',a)}}); ctx.add(G.Panel,{id:'p',region:'side',list: input => input.open.map(id=>({id,title:id})),render(){return null}});`));
        value.setSession({ id: 'b', directory: '/b' });
        value.runCommand('scoped.open');
        expect(value.getSnapshot().panels).toHaveLength(0);
        value.setSession({ id: 'a', directory: '/a' });
        expect(value.getSnapshot().plugins).toEqual([{ id: 'scoped', revision: '1', status: 'active', error: undefined }]);
        expect(value.getSnapshot().activePanel).toBe('scoped:main');
        value.install('unsupported', bundle(`ctx.dialogs.open(() => null)`));
        expect(value.getSnapshot().plugins.find((item) => item.id === 'unsupported')?.error).toContain('Unsupported GUI host API: ctx.dialogs');
    });

    it('runs every cleanup even when one throws, never runs main, and rejects native IPC and async setup', async () => {
        const value = host();
        Reflect.set(globalThis, '__guiCleanupOrder', []);
        value.install('cleanup', bundle(`
            S.onCleanup(() => globalThis.__guiCleanupOrder.push('first'));
            S.onCleanup(() => { throw new Error('cleanup error') });
            S.onCleanup(() => globalThis.__guiCleanupOrder.push('last'));
        `));
        value.uninstall('cleanup');
        expect(Reflect.get(globalThis, '__guiCleanupOrder')).toEqual(['last', 'first']);
        value.install('native', bundle(`
            const ipc = ctx.main(G.Ipc.define({id:'native',methods:{ping:{}}}));
            ctx.add(G.Command,{id:'ping',title:String(ctx.desktop),run:()=>ipc.ping()});
        `, '1', `main(){throw new Error('main must not execute')},`));
        expect(value.getSnapshot().commands[0].title).toBe('undefined');
        await value.runCommand('native.ping');
        expect(value.getSnapshot().plugins.find((item) => item.id === 'native')?.errorCode).toBe('GUI_PLUGIN_UNSUPPORTED');
        value.install('async', bundle('return Promise.resolve()'));
        expect(value.getSnapshot().plugins.find((item) => item.id === 'async')?.error).toContain('synchronous');
    });

    it('reacts to changed PanelTab objects without remounting and supplies the closed event tab', () => {
        const value = host(); value.setSession({ id: 'a', directory: '/a' });
        value.install('tabs', bundle(`
            const [title, setTitle] = S.createSignal('first');
            ctx.add(G.Command,{id:'rename',title:'Rename',run(){setTitle('second')}});
            ctx.add(G.Panel,{id:'p',region:'side',list: input => input.open.map(id=>({id,title:title()})),render(props){
                const node = document.createElement('span'); S.createRenderEffect(()=>node.textContent=props.tab.title); return node;
            },close(props){globalThis.__guiClosedTab=props.tab.id}});
        `));
        value.selectPanel('tabs:one');
        const element = document.createElement('div'); value.mountPanel('tabs:one', element);
        expect(element.textContent).toBe('first');
        value.runCommand('tabs.rename');
        expect(element.textContent).toBe('second');
        value.closePanel('tabs:one');
        expect(Reflect.get(globalThis, '__guiClosedTab')).toBe('one');
        value.setSession(undefined);
        expect(element.textContent).toBe('');
        expect(value.getSnapshot().plugins[0].status).toBe('active');
    });

    it('bindPlugin keeps the provider context while rendered by a consuming settings page', () => {
        const value = host();
        value.install('provider', bundle(`ctx.provide(G.Contract.define('provider.view'),{View:G.bindPlugin(()=>G.usePlugin().id)});`));
        value.install('consumer', bundle(`const source = ctx.use(G.Contract.define('provider.view')); ctx.add(G.SettingsPage,{id:'page',title:'Page',render(){return source().value.View({})}});`));
        const element = document.createElement('div');
        value.mountSettings('consumer:page', element);
        expect(element.textContent).toBe('provider');
        value.uninstall('consumer');
        expect(element.textContent).toBe('');
    });

    it('publishes revision, retains tabs on reload, disposes old mounts and permits same-revision failure retry', () => {
        const value = host(); value.setSession({ id: 'a', directory: '/a' });
        const code = (revision: string) => bundle(`
            if(globalThis.__guiRejectSetup) throw new Error('retry me');
            ctx.add(G.Panel,{id:'p',region:'side',list: input=>input.open.map(id=>({id,title:id})),render(){return '${revision}'}});
            ctx.add(G.SettingsPage,{id:'s',title:'Settings',render(){return '${revision}'}});
        `, revision);
        Reflect.set(globalThis, '__guiRejectSetup', false);
        value.install('reload', code('1')); value.selectPanel('reload:tab');
        const panel = document.createElement('div'), settings = document.createElement('div');
        value.mountPanel('reload:tab', panel); value.mountSettings('reload:s', settings);
        expect(panel.textContent).toBe('1'); expect(settings.textContent).toBe('1');
        value.install('reload', code('2'));
        expect(value.getSnapshot().plugins[0]).toMatchObject({ revision: '2', status: 'active' });
        expect(value.getSnapshot().activePanel).toBe('reload:tab');
        expect(panel.textContent).toBe(''); expect(settings.textContent).toBe('');
        value.mountPanel('reload:tab', panel); value.mountSettings('reload:s', settings);
        expect(panel.textContent).toBe('2'); expect(settings.textContent).toBe('2');
        Reflect.set(globalThis, '__guiRejectSetup', true);
        value.install('reload', code('3'));
        expect(value.getSnapshot().plugins[0]).toMatchObject({ revision: '3', status: 'failed' });
        Reflect.set(globalThis, '__guiRejectSetup', false);
        value.install('reload', code('3'));
        expect(value.getSnapshot().plugins[0]).toMatchObject({ revision: '3', status: 'active' });
        expect(value.getSnapshot().activePanel).toBe('reload:tab');
        const stable = value.getSnapshot(); value.install('reload', code('3'));
        expect(value.getSnapshot()).toBe(stable);
    });
});
