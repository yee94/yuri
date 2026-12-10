import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { stageIsolatedNshRoot } from './isolated-nsh-fixture.mjs';

/** Stage an isolated headless App; no engine or process is started here. */
export function prepareNewSessionNativeFixture(directory: string, temporary: string, entry: string, steps: readonly string[], platform: 'macos' | 'android' = 'macos') {
  const appDir = stageIsolatedNshRoot(directory, temporary);
  const app = path.join(appDir, 'App.tsx'), test = path.join(appDir, 'new-session-engine.test.tsx');
  const config = JSON.parse(readFileSync(path.join(directory, 'nsh.json'), 'utf8'));
  config.theme = path.join(appDir, config.theme);
  writeFileSync(path.join(appDir, 'nsh.json'), JSON.stringify(config));
  writeFileSync(app, `import ${JSON.stringify(`./${entry}`)};\n`);
  writeFileSync(test, [
    'import { expect, open, test } from "nsh/test";',
    'test("new-session on the isolated non-iOS headless surface", async () => {',
    `const app = await open(${JSON.stringify(app)}, { platform: ${JSON.stringify(platform)}, storage: {}, network: {} });`,
    'try {', ...steps, '} finally { app.dispose(); }', '});',
  ].join('\n'));
  return { test, host: path.join(temporary, 'host.js') };
}
