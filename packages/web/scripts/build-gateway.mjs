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
import {
  isTruthyEnv,
  prepareSafeGatewayOutDir,
  readTandemBuildProfile,
  stageSwarmSdks,
  stageTandemBuildProfile,
  TANDEM_BUILD_PROFILE_REL_PATH,
  verifyStagedSwarmSdks,
} from './swarm-sdks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(webDir, '../..');
const gatewayDir = path.resolve(webDir, '../gateway');
const defaultOutDir = path.join(webDir, 'dist-gateway');

function parseCliArgs(argv) {
  let outDir = String(process.env.YURI_GATEWAY_OUT_DIR ?? '').trim();
  let requireSwarmSdks = isTruthyEnv(process.env.YURI_SWARM_SDKS_REQUIRED);
  let allTargets = isTruthyEnv(process.env.YURI_SWARM_ALL_TARGETS);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      const next = argv[i + 1];
      if (!next) throw new Error('[build-gateway] --out requires a directory path');
      outDir = next;
      i += 1;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
    } else if (arg === '--require-swarm-sdks') {
      requireSwarmSdks = true;
    } else if (arg === '--all-targets') {
      allTargets = true;
    }
  }
  return {
    outDir: outDir ? path.resolve(outDir) : defaultOutDir,
    requireSwarmSdks,
    allTargets,
  };
}

const { outDir, requireSwarmSdks, allTargets } = parseCliArgs(process.argv.slice(2));

// Validate optional build-time Tandem profile BEFORE touching outDir (fail-closed fast path).
const prevalidatedTandemProfile = await readTandemBuildProfile(process.env);

await prepareSafeGatewayOutDir(outDir, {
  defaultOutDir,
  protectedDirs: [repoRoot, webDir, gatewayDir],
});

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

const tandemProfileMeta = prevalidatedTandemProfile.configured
  ? {
      mode: 'staged',
      relPath: TANDEM_BUILD_PROFILE_REL_PATH,
      sha256: prevalidatedTandemProfile.sha256,
    }
  : null;

const swarmStage = await stageSwarmSdks({
  outDir,
  env: process.env,
  required: requireSwarmSdks,
  allTargets,
  tandemProfile: tandemProfileMeta,
});

const tandemProfile = await stageTandemBuildProfile({
  outDir,
  prevalidated: prevalidatedTandemProfile,
});
if (tandemProfile.mode === 'staged') {
  console.log(`[build-gateway] staged Tandem build profile -> ${tandemProfile.relPath}`);
}

if (swarmStage.mode === 'staged') {
  await verifyStagedSwarmSdks(outDir, {
    target: swarmStage.target,
    allTargets: swarmStage.allTargets,
    required: true,
  });
  const tandemInfo = swarmStage.manifest.sdks.tandem;
  const folioInfo = swarmStage.manifest.sdks.folio;
  const targetLabel = swarmStage.allTargets
    ? `multi: ${swarmStage.targets.map((t) => t.key).join(', ')}`
    : swarmStage.target.key;
  console.log(
    `[build-gateway] staged Swarm SDKs (${targetLabel}): tandem=${tandemInfo.source}@${tandemInfo.version}, folio=${folioInfo.source}@${folioInfo.version}`,
  );
} else {
  console.log(`[build-gateway] Swarm SDK staging skipped (${swarmStage.reason})`);
}

const files = buildResult.outputs.map((o) => path.relative(webDir, o.path));
console.log(`[build-gateway] built ${files.length} gateway bundle files into dist-gateway/`);
