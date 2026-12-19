import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error Build-owner module is intentionally Node ESM.
import { compactOtaI18n } from './scripts/compact-ota-i18n.mjs';

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'compact-ota-i18n-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function loadDictsWithBun(msgDir: string, locales: string[]): Record<string, Record<string, string>> {
  const entries = locales.map(loc => [loc, pathToFileURL(path.join(msgDir, `${loc}.ts`)).href]);
  const script = [
    'const entries = JSON.parse(process.argv[1]);',
    'const out = {};',
    'for (const [loc, url] of entries) { const mod = await import(url); out[loc] = mod.dict; }',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  return JSON.parse(execFileSync('bun', ['-e', script, JSON.stringify(entries)], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }));
}

describe('compactOtaI18n', () => {
  it('is a safe no-op when staged i18n files are absent', async () => {
    const dir = await makeTempDir();
    await expect(compactOtaI18n(dir)).resolves.toEqual({ compacted: false, locales: 0, keys: 0 });
  });

  it('preserves empty-string overrides, en fallbacks, locale-only keys, and special characters', async () => {
    const dir = await makeTempDir();
    const nshDir = path.join(dir, 'source/packages/nsh');
    const msgDir = path.join(dir, 'source/packages/ui/src/lib/i18n/messages');
    await mkdir(nshDir, { recursive: true });
    await mkdir(msgDir, { recursive: true });
    await writeFile(
      path.join(nshDir, 'i18n.ts'),
      [
        'import { dict as en } from "../ui/src/lib/i18n/messages/en";',
        'const loaders = { "zh-CN": () => import("../ui/src/lib/i18n/messages/zh-CN") };',
        'export { en, loaders };',
      ].join('\n'),
    );
    await writeFile(
      path.join(msgDir, 'en.ts'),
      `export const dict = {
        'a.same': 'Same value',
        'b.translated': 'Hello {name}\\n"world"',
        'c.emptyOverride': 'Non-empty English',
      } as const;\nexport type I18nKey = keyof typeof dict;\n`,
    );
    await writeFile(
      path.join(msgDir, 'zh-CN.ts'),
      `export const dict = {
        'a.same': 'Same value',
        'b.translated': '你好 {name}\\n"世界"',
        'c.emptyOverride': '',
        'd.localeOnly': '仅中文',
      };\n`,
    );

    const result = await compactOtaI18n(dir);
    expect(result).toEqual({ compacted: true, locales: 2, keys: 4 });

    const compacted = loadDictsWithBun(msgDir, ['en', 'zh-CN']);
    expect(compacted.en['a.same']).toBe('Same value');
    expect(compacted.en['b.translated']).toBe('Hello {name}\n"world"');
    expect(compacted.en['c.emptyOverride']).toBe('Non-empty English');
    expect(compacted.en['d.localeOnly']).toBeUndefined();

    // Identical-to-en entry is omitted so i18n.ts falls back to en seamlessly.
    expect(compacted['zh-CN']['a.same']).toBeUndefined();
    expect(compacted['zh-CN']['a.same'] ?? compacted.en['a.same']).toBe('Same value');
    expect(compacted['zh-CN']['b.translated']).toBe('你好 {name}\n"世界"');
    // Explicit empty string override must NOT fall back to English.
    expect(compacted['zh-CN']['c.emptyOverride']).toBe('');
    expect(compacted['zh-CN']['c.emptyOverride'] ?? compacted.en['c.emptyOverride']).toBe('');
    expect(compacted['zh-CN']['d.localeOnly']).toBe('仅中文');
  });

  it('compacts all real production locales losslessly and removes duplicate key overhead', async () => {
    const dir = await makeTempDir();
    const nshDir = path.join(dir, 'source/packages/nsh');
    const msgDir = path.join(dir, 'source/packages/ui/src/lib/i18n/messages');
    await mkdir(nshDir, { recursive: true });
    await mkdir(path.dirname(msgDir), { recursive: true });
    await cp(path.join(workspace, 'packages/nsh/i18n.ts'), path.join(nshDir, 'i18n.ts'));
    await cp(path.join(workspace, 'packages/ui/src/lib/i18n/messages'), msgDir, { recursive: true });

    const locales = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'fr', 'es', 'pl', 'pt-BR', 'uk'];
    const before = loadDictsWithBun(msgDir, locales);
    let beforeBytes = 0;
    for (const loc of locales) {
      beforeBytes += (await stat(path.join(msgDir, `${loc}.ts`))).size;
      const settingsFile = path.join(msgDir, `${loc}.settings.ts`);
      beforeBytes += await stat(settingsFile).then(s => s.size).catch(() => 0);
    }

    const result = await compactOtaI18n(dir);
    expect(result.compacted).toBe(true);
    expect(result.locales).toBe(locales.length);
    expect(result.keys).toBeGreaterThan(5000);

    const after = loadDictsWithBun(msgDir, locales);
    let afterBytes = (await stat(path.join(msgDir, '_compact.js'))).size;
    for (const loc of locales) {
      afterBytes += (await stat(path.join(msgDir, `${loc}.ts`))).size;
      const origDict = before[loc];
      const nextDict = after[loc];
      for (const [k, v] of Object.entries(origDict)) {
        const resolved = nextDict[k] ?? after.en[k];
        expect(resolved, `${loc}:${k}`).toBe(v);
      }
    }

    // Confirm substantial byte reduction (> 1.5 MiB saved across staged locale sources).
    expect(beforeBytes - afterBytes).toBeGreaterThan(1.5 * 1024 * 1024);

    // Confirm generated helper has no build-machine path leakage.
    const compactHelper = await readFile(path.join(msgDir, '_compact.js'), 'utf8');
    expect(compactHelper).not.toContain(workspace);
    expect(compactHelper).not.toContain(dir);
  }, 30_000);
});
