import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const manifest = new URL('../packages/web/package.json', import.meta.url);
const original = readFileSync(manifest);
const web = JSON.parse(original);

// Release jobs build the native binaries separately. The matching npm
// packages are not yet available when CI installs the build dependencies.
for (const name of Object.keys(web.optionalDependencies ?? {})) {
  if (name.startsWith('@yuriai/gateway-native-')) delete web.optionalDependencies[name];
}

try {
  writeFileSync(manifest, JSON.stringify(web, null, 2) + '\n');
  const install = spawnSync('bun', ['install', '--no-save', ...process.argv.slice(2)], { stdio: 'inherit' });
  if (install.error) throw install.error;
  process.exitCode = install.status ?? 1;
} finally {
  writeFileSync(manifest, original);
}
