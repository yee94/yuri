#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const PACKAGES = [
  'package.json',
  'packages/ui/package.json',
  'packages/web/package.json',
  'packages/relay-server/package.json',
  'packages/relay-native/package.json',
  'packages/electron/package.json',
  'packages/vscode/package.json',
  'packages/mobile/package.json',
];

const CARGO_TOMLS = [
  'packages/relay-native/Cargo.toml',
];

const newVersion = process.argv[2];
if (!newVersion || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(newVersion)) {
  console.error('Usage: node scripts/bump-version.mjs <version>');
  console.error('Example: node scripts/bump-version.mjs 0.2.0');
  console.error('Example: node scripts/bump-version.mjs 0.2.0-beta.1');
  process.exit(1);
}

console.log(`Bumping version to ${newVersion}\n`);

for (const pkgPath of PACKAGES) {
  const fullPath = path.join(ROOT, pkgPath);
  if (!fs.existsSync(fullPath)) continue;
  const pkg = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  const oldVersion = pkg.version;
  pkg.version = newVersion;
  if (pkg.optionalDependencies) {
    for (const dep of Object.keys(pkg.optionalDependencies)) {
      if (dep.startsWith('@yuriai/gateway-native-') || dep.startsWith('@yuriai/relay-native-')) {
        pkg.optionalDependencies[dep] = newVersion;
      }
    }
  }
  fs.writeFileSync(fullPath, JSON.stringify(pkg, null, 2) + '\n');
  console.log(`  ${pkgPath}: ${oldVersion} -> ${newVersion}`);
}

for (const cargoPath of CARGO_TOMLS) {
  const fullPath = path.join(ROOT, cargoPath);
  if (!fs.existsSync(fullPath)) continue;
  const text = fs.readFileSync(fullPath, 'utf8');
  const updated = text.replace(
    /(\[workspace\.package\][\s\S]*?^\s*version\s*=\s*")([^"]+)(")/m,
    `$1${newVersion}$3`,
  );
  if (updated !== text) {
    fs.writeFileSync(fullPath, updated);
    console.log(`  ${cargoPath}: -> ${newVersion}`);
  }
}

console.log('\nVersion bump complete. Review changes, then commit and tag.');
