import { execFileSync } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LOCALE_IMPORT_RE = /\.\.\/ui\/src\/lib\/i18n\/messages\/([A-Za-z0-9_-]+)/g;

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deduplicates shared i18n key strings across staged locale modules before `nsh publish`.
 * Every key and translation value across all locales resolves identically at runtime via
 * `packages/nsh/i18n.ts` (non-`en` entries identical to `en` fall back to `en` automatically).
 */
export async function compactOtaI18n(stageDir, { bun = 'bun' } = {}) {
  const i18nEntry = path.join(stageDir, 'source/packages/nsh/i18n.ts');
  const msgDir = path.join(stageDir, 'source/packages/ui/src/lib/i18n/messages');
  if (!(await exists(i18nEntry)) || !(await exists(path.join(msgDir, 'en.ts')))) {
    return { compacted: false, locales: 0, keys: 0 };
  }

  const i18nSource = await readFile(i18nEntry, 'utf8');
  const locales = [];
  for (const match of i18nSource.matchAll(LOCALE_IMPORT_RE)) {
    const loc = match[1];
    if (!locales.includes(loc) && (await exists(path.join(msgDir, `${loc}.ts`)))) {
      locales.push(loc);
    }
  }
  if (!locales.includes('en') || locales.length < 2) {
    return { compacted: false, locales: locales.length, keys: 0 };
  }

  const entries = locales.map(loc => [loc, pathToFileURL(path.join(msgDir, `${loc}.ts`)).href]);
  const dumpScript = [
    'const entries = JSON.parse(process.argv[1]);',
    'const out = Object.create(null);',
    'for (const [loc, url] of entries) {',
    '  const mod = await import(url);',
    '  if (!mod || typeof mod.dict !== "object" || mod.dict === null) {',
    '    throw new Error(`Invalid i18n module for locale ${loc}`);',
    '  }',
    '  out[loc] = mod.dict;',
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');

  const raw = execFileSync(bun, ['-e', dumpScript, JSON.stringify(entries)], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const dicts = JSON.parse(raw);
  const en = dicts.en;
  if (!en || typeof en !== 'object') {
    throw new Error('Failed to load staged English i18n dictionary');
  }

  const keySet = new Set(Object.keys(en));
  for (const loc of locales) {
    const d = dicts[loc];
    for (const [k, v] of Object.entries(d)) {
      if (typeof v !== 'string') {
        throw new Error(`Unexpected non-string i18n value for ${loc}:${k}`);
      }
      keySet.add(k);
    }
  }
  const keys = [...keySet];

  // Store the shared key table once as an ASCII JSON string so QuickJS keeps it Latin-1,
  // and emit per-locale value arrays so ASCII strings stay 1-byte without JSON escaping bloat.
  await writeFile(
    path.join(msgDir, '_compact.js'),
    `const K=JSON.parse(${JSON.stringify(JSON.stringify(keys))});\n`
      + 'export function U(v){const d={};for(let i=0;i<v.length;i++){const x=v[i];if(x!==0)d[K[i]]=x;}return d;}\n',
  );

  for (const loc of locales) {
    const d = dicts[loc];
    const vals = keys.map(k => {
      const value = d[k];
      if (value === undefined) return 0;
      if (loc !== 'en' && value === en[k]) return 0;
      return value;
    });
    while (vals.length > 0 && vals[vals.length - 1] === 0) vals.pop();
    const header = "import { U } from './_compact.js';\n";
    const body = `export const dict = U(${JSON.stringify(vals)});\n`;
    const typeExport = loc === 'en' ? 'export type I18nKey = string;\n' : '';
    await writeFile(path.join(msgDir, `${loc}.ts`), header + body + typeExport);
  }

  return { compacted: true, locales: locales.length, keys: keys.length };
}
