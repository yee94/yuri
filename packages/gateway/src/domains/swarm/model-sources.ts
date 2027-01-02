import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from '../../core/values.ts';
import { readConfigFile, yuriConfigFilePath } from '../../plugins/config-files.ts';
import { extractConfigPluginEntries, NPM_PACKAGE_NAME_PATTERN, parseNpmSpec } from '../../plugins/plugin-config.ts';
import type { YuriSharedConfigDocument } from './config/types.ts';

type Row = Record<string,unknown>;
type Document = Pick<YuriSharedConfigDocument,'providers'|'plugins'>;
type Transform = (editor: { add(entry: { info: Row; models: Row[] }): void }) => void | Promise<void>;
type Cleanup = () => void | Promise<void>;
type Registration = { dispose: () => Promise<void> };
interface ProviderPlugin {
  setup(ctx: {
    options: Row;
    provider: { transform(fn: Transform): Registration; reload(): Promise<void> };
    session: { hook(): Registration };
  }): void | Cleanup | Promise<void | Cleanup>;
}

/** Only a locally approved package can contribute executable discovery code. */
export function installedProviderPlugin(configDir: string) {
  return async (spec: string): Promise<ProviderPlugin | undefined> => {
    const parsed = parseNpmSpec(spec);
    if (!('name' in parsed) || !NPM_PACKAGE_NAME_PATTERN.test(parsed.name)) return;
    const tag = parsed.version ?? 'latest';
    if (!/^[\w.+~-]+$/.test(tag)) return;
    const local = extractConfigPluginEntries(readConfigFile(yuriConfigFilePath(configDir))).entries;
    if (!local.some(entry => entry.enabled && entry.spec === spec && entry.options?.enabled !== false)) return;
    const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(),'.cache'),'opencode','npm');
    const base = path.join(cache,`${parsed.name}@${tag}`);
    const versions = (await fs.readdir(base)).filter(v => /^\d+$/.test(v)).sort((a,b) => Number(b)-Number(a));
    if (!versions.length) return;
    const root = await fs.realpath(path.join(base,versions[0]!,'node_modules',parsed.name));
    if (!root.startsWith(await fs.realpath(cache)+path.sep)) return;
    const pkg: unknown = JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
    if (!isRecord(pkg) || pkg.name !== parsed.name || !isRecord(pkg.exports)) return;
    // Earlier Magpie packages implement the same provider.transform contract on ./server.
    const entry = pkg.exports['./yuri-provider'] ?? (parsed.name === 'opencode-magpie-plugin' ? pkg.exports['./server'] : undefined);
    const target = isRecord(entry) ? entry.import ?? entry.default : entry;
    if (typeof target !== 'string' || !target.startsWith('./')) return;
    const file = await fs.realpath(path.join(root,target));
    if (!file.startsWith(root+path.sep)) return;
    const plugin = (await import(pathToFileURL(file).href)).default;
    if (typeof plugin?.setup === 'function') return plugin;
  };
}

export function createModelSources(snapshot: () => Document, load: (spec:string) => Promise<ProviderPlugin | undefined>) {
  let current: { key: string; ready: Promise<void>; cleanup: Cleanup[]; transforms: Map<Transform,string>; failed: boolean; retryAt:number } | undefined;
  const published = new Set<string>();
  function close() {
    const old = current;
    published.clear();
    current = undefined;
    if (old) for (const fn of old.cleanup) void Promise.resolve().then(fn).catch(() => {});
  }
  async function read() {
    const doc = snapshot();
    const entries = extractConfigPluginEntries({plugins:doc.plugins}).entries.filter(p => p.enabled && p.options?.enabled !== false);
    const key = JSON.stringify(entries);
    if (current?.key !== key || (current.failed && Date.now() >= current.retryAt)) {
      close();
      const state: NonNullable<typeof current> = {key,ready:Promise.resolve(),cleanup:[],transforms:new Map(),failed:false,retryAt:Infinity};
      current = state;
      state.ready = Promise.all(entries.map(async entry => {
        const registered = new Set<Transform>();
        try {
          const plugin = await load(entry.spec);
          if (!plugin || current !== state) return;
          const cleanup = await plugin.setup({
            options: entry.options ?? {},
            provider: {
              transform(fn) { registered.add(fn); return {async dispose() { registered.delete(fn); state.transforms.delete(fn); }}; },
              async reload() {},
            },
            // This host only consumes provider registrations. Session hooks run on the execution host.
            session: {hook: () => ({async dispose() {}})},
          });
          if (current !== state) { await cleanup?.(); return; }
          if (cleanup) state.cleanup.push(cleanup);
          for (const fn of registered) state.transforms.set(fn,entry.spec);
        } catch { state.failed = true; }
      })).then(() => { state.retryAt = Date.now()+30000; });
    }
    const state = current;
    await state.ready;
    if (current !== state) throw new Error('Model sources changed');
    const providers: Row[] = [];
    const models: Row[] = [];
    let partial = state.failed;
    const contributing = new Set<string>();
    for (const [transform,spec] of state.transforms) {
      try {
        await transform({add({info,models:items}) {
          if (!isRecord(info) || !Array.isArray(items)) throw new Error('Invalid provider contribution');
          providers.push(info);
          if (items.length) contributing.add(spec);
          models.push(...items.filter(isRecord).map(item => ({...item,providerID:info.id})));
        }});
      } catch { partial = true; }
    }
    for (const [id, config] of Object.entries(doc.providers)) {
      if (config.enabled === false || !isRecord(config.options?.models)) continue;
      const {name,package:pkg} = config.options;
      providers.push({id,name,package:pkg,configured:true});
      for (const [key,model] of Object.entries(config.options.models)) {
        if (isRecord(model)) models.push({...model,id:key,providerID:id,package:pkg});
      }
    }
    if (current !== state) throw new Error('Model sources changed');
    published.clear();
    for (const spec of contributing) published.add(spec);
    return {providers,models,partial};
  }
  return {read,close,published};
}
