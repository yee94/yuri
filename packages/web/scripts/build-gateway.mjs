#!/usr/bin/env bun
/**
 * Compiles `@yuriai/gateway` TypeScript sources into standalone dual-runtime ESM bundles
 * under `packages/web/dist-gateway/` for publishing inside `@yuriai/web` on npm.
 *
 * The resulting bundle runs natively on BOTH:
 * - Bun (`Bun.serve`, `bun:sqlite`, `bun:ffi` + Rust native engine)
 * - Node.js >= 22.13 / 24 (`http.createServer` + RFC 6455 WS, `node:sqlite`, Rust NDJSON sidecar or TS fallback)
 *
 * Zero legacy Node.js Express / `ws` / `better-sqlite3` / `node-pty` / `sherpa-onnx-node` code is emitted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '..');
const gatewayDir = path.resolve(webDir, '../gateway');
const outDir = path.join(webDir, 'dist-gateway');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const buildResult = await Bun.build({
  entrypoints: [
    path.join(gatewayDir, 'src/web-entry.ts'),
    path.join(gatewayDir, 'src/cli-support.ts'),
  ],
  outdir: outDir,
  target: 'node',
  format: 'esm',
  splitting: true,
  sourcemap: 'linked',
  packages: 'external',
  naming: {
    entry: '[name].mjs',
    chunk: 'chunks/[name]-[hash].mjs',
  },
});

if (!buildResult.success) {
  for (const log of buildResult.logs) {
    console.error('[build-gateway]', log);
  }
  process.exit(1);
}

// Rename web-entry.mjs -> index.mjs so `@yuriai/web` main & CLI point to dist-gateway/index.mjs
const webEntryOut = path.join(outDir, 'web-entry.mjs');
const indexOut = path.join(outDir, 'index.mjs');
fs.renameSync(webEntryOut, indexOut);
if (fs.existsSync(`${webEntryOut}.map`)) {
  fs.renameSync(`${webEntryOut}.map`, `${indexOut}.map`);
  const content = fs.readFileSync(indexOut, 'utf8').replace('web-entry.mjs.map', 'index.mjs.map');
  fs.writeFileSync(indexOut, content, 'utf8');
}

// The external OpenCode inference plugin: writes it beside the gateway source (dev)
// and into dist-gateway/ (published), where `bridge-client.ts` resolves it.
const bridgeBuild = Bun.spawnSync(
  [process.execPath, path.join(gatewayDir, 'scripts/build-llm-bridge.mjs'), outDir],
  { cwd: gatewayDir, stdout: 'inherit', stderr: 'inherit' },
);
if (!bridgeBuild.success) process.exit(1);

fs.copyFileSync(path.join(gatewayDir, 'src/plugins/agent-mcp-stdio.mjs'), path.join(outDir, 'agent-mcp-stdio.mjs'));

// Copy built-in Yuri skill assets (`yuri` + `change-yuri`) into dist-gateway/.
for (const subdir of ['skill', 'gui-skill']) {
  const skillSrcDir = path.join(gatewayDir, 'src/domains/gui-customization', subdir);
  if (!fs.existsSync(skillSrcDir)) {
    throw new Error(`[build-gateway] missing required built-in skill directory: ${skillSrcDir}`);
  }
  fs.cpSync(skillSrcDir, path.join(outDir, subdir), { recursive: true });
}

// Copy session-skill helper scripts into dist-gateway/session-skills/.
const sessionSkillsOutDir = path.join(outDir, 'session-skills');
fs.mkdirSync(sessionSkillsOutDir, { recursive: true });
const sessionSkillAssets = [
  path.join(gatewayDir, 'src/domains/gui-customization/session-skill-command.mjs'),
  path.join(gatewayDir, 'src/domains/gui-customization/projects-client.mjs'),
  path.join(gatewayDir, 'src/domains/gui-customization/remote-connections-client.mjs'),
  path.join(gatewayDir, 'src/domains/gui-customization/fleet-client.mjs'),
  path.join(gatewayDir, 'src/domains/automation/scheduled-task-client.mjs'),
];
for (const assetPath of sessionSkillAssets) {
  if (!fs.existsSync(assetPath)) {
    throw new Error(`[build-gateway] missing required session-skill asset: ${assetPath}`);
  }
  fs.copyFileSync(assetPath, path.join(sessionSkillsOutDir, path.basename(assetPath)));
}

// Optionally stage local Rust native binary into packages/web/native/<platform>-<arch>/ for local/portable bundles
if (process.env.YURI_STAGE_LOCAL_NATIVE === '1') {
  const nativeTargetDir = path.resolve(webDir, '../gateway-native/target/release');
  const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  const libPrefix = process.platform === 'win32' ? '' : 'lib';
  const libFile = `${libPrefix}yuri_gateway_native.${ext}`;
  const binFile = process.platform === 'win32' ? 'yuri-gateway-native.exe' : 'yuri-gateway-native';
  const stageDir = path.join(webDir, 'native', `${process.platform}-${process.arch}`);
  if (fs.existsSync(path.join(nativeTargetDir, libFile))) {
    fs.mkdirSync(stageDir, { recursive: true });
    fs.copyFileSync(path.join(nativeTargetDir, libFile), path.join(stageDir, libFile));
    if (fs.existsSync(path.join(nativeTargetDir, binFile))) {
      fs.copyFileSync(path.join(nativeTargetDir, binFile), path.join(stageDir, binFile));
      fs.chmodSync(path.join(stageDir, binFile), 0o755);
    }
    console.log(`[build-gateway] staged local Rust native artifacts -> ${path.relative(webDir, stageDir)}`);
  }
}

const files = buildResult.outputs.map((o) => path.relative(webDir, o.path));
console.log(`[build-gateway] built ${files.length} gateway bundle files into dist-gateway/`);
