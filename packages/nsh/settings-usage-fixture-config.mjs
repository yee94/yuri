import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { stageIsolatedNshRoot } from './tests/isolated-nsh-fixture.mjs';

/** Only called by the explicitly enabled future engine test; no build or engine runs at import. */
export function prepareSettingsUsageFixture(root, directory) {
  const appDir = stageIsolatedNshRoot(root, directory);
  writeFileSync(path.join(appDir, 'nsh.json'), JSON.stringify({ name: 'Usage fixture', id: 'example.yuri.usagefixture', version: '0.1.0', build: 1, appearance: 'dark', theme: path.join(appDir, 'theme.json') }));
  writeFileSync(path.join(appDir, 'App.tsx'), 'import "./settings-usage-fixture";\n');
  return { entry: 'App.tsx', directory: appDir };
}
