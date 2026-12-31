import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const directory = path.dirname(fileURLToPath(import.meta.url));

test('an expanded provider and a broad search mount only the rows near the viewport', () => {
  const steps = [
    'const bounded = () => { const trigger = app.shows("id:features-model-picker >> text:Bulk 0-0") ? 1 : 0; const rows = app.texts().filter(text => text.startsWith("Bulk ")).length - trigger; expect(rows).toBeGreaterThan(3); expect(rows).toBeLessThan(45); };',
    'await app.press("id:features-model-picker");',
    'await app.waitFor("id:model-p0-m0-1");',
    'bounded();',
    'await app.press("id:model-variant-p0-m0-1");',
    'await app.waitFor("id:model-effort-p0-m0-1-high");',
    'await app.type("id:model-search", "bulk");',
    'await app.waitFor("id:model-p0-m0-0");',
    'bounded();',
    'await app.type("id:model-search", " 7-");',
    'await app.waitFor("id:model-p7-m7-0");',
    'bounded();',
    'await app.press("id:model-search-clear");',
    'await app.waitFor("id:model-p0-m0-1");',
    'await app.press("id:model-provider-p3");',
    'await app.waitFor("id:model-p3-m3-0");',
    'bounded();',
    'await app.press("id:model-p3-m3-0");',
    'await app.waitFor("id:features-model-picker >> text:Bulk 3-0");',
  ];
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'features-model-picker-fixture.tsx'], { cwd: directory, input: steps.join('\n'), encoding: 'utf8', timeout: 60_000 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
