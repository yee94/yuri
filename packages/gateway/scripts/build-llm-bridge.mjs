#!/usr/bin/env bun
/**
 * Builds the self-contained `bridge-plugin.bundle.js` that external OpenCode loads.
 * Always writes beside the source; extra output directories may be passed as arguments.
 * Runs under Bun: upstream core sources use syntax that Node 22 cannot parse.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Service as ModelResolverService } from '@opencode/core/model-resolver';
import { Service as PluginHooksService } from '@opencode/core/plugin/hooks';

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/domains/llm');
const bundleName = 'bridge-plugin.bundle.js';
// The plugin only looks up services supplied by the host. Read the installed
// SDK's keys at build time without bundling its service implementations/layers.
const hostServices = new Map([
  ['@opencode/core/model-resolver', ModelResolverService],
  ['@opencode/core/plugin/hooks', PluginHooksService],
]);
const result = await Bun.build({
  entrypoints: [path.join(directory, 'bridge-plugin.ts')],
  format: 'esm',
  target: 'node',
  minify: true,
  sourcemap: 'none',
  splitting: false,
  // The 2.4.5 adapter decodes host-owned schemas with OpenCode's Effect module.
  external: ['effect/Schema', 'bun', 'bun:*'],
  plugins: [{
    name: 'opencode-host-service-tags',
    setup(build) {
      build.onResolve({ filter: /^@opencode\/core\/(model-resolver|plugin\/hooks)$/ }, (args) => (
        { path: args.path, namespace: 'host-service' }
      ));
      build.onLoad({ filter: /.*/, namespace: 'host-service' }, (args) => ({
        // Resolve `effect` from the gateway so the bundle carries a single copy.
        contents: `import { Context } from ${JSON.stringify(Bun.resolveSync('effect', directory))}; export class Service extends Context.Service()(${JSON.stringify(hostServices.get(args.path).key)}) {}`,
        loader: 'js',
      }));
    },
  }],
});
if (!result.success) {
  for (const log of result.logs) console.error('[build-llm-bridge]', log);
  process.exit(1);
}
if (result.outputs.length !== 1) throw new Error('LLM bridge must be a single self-contained file');
const code = await result.outputs[0].text();
for (const target of [directory, ...process.argv.slice(2).map((entry) => path.resolve(entry))]) {
  fs.mkdirSync(target, { recursive: true });
  // A running dev host may be reading the bundle; replace it atomically.
  const staging = path.join(target, `${bundleName}.${process.pid}.tmp`);
  fs.writeFileSync(staging, code);
  fs.renameSync(staging, path.join(target, bundleName));
}
console.log('Built self-contained Yuri LLM bridge');
