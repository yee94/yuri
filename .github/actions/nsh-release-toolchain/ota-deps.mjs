import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';

const { RUNNER_TEMP, NSH_OTA_TARGETS = 'both' } = process.env;
const cache = path.join(RUNNER_TEMP, 'ota-deps');
const stages = path.join(RUNNER_TEMP, 'ota-stage');
const targets = ['mobile', 'desktop'].filter(t => NSH_OTA_TARGETS === 'both' || t === NSH_OTA_TARGETS);
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const mode = process.argv[2];

if (mode === 'key') {
  const hash = createHash('sha256');
  const add = value => hash.update(value).update('\0');
  add(JSON.stringify([targets, process.platform, process.arch, process.versions.node.split('.')[0]]));
  add(execFileSync('bun', ['--revision']));
  for (const file of [process.argv[1], 'bun.lock', 'scripts/install-release-dependencies.mjs',
    'packages/nsh/scripts/stage-native-application.mjs', ...readdirSync('patches').sort().map(name => `patches/${name}`)]) {
    add(readFileSync(file));
  }
  for (const file of ['package.json', 'packages/ui/package.json', 'packages/nsh/package.json']) {
    const manifest = json(file);
    delete manifest.version;
    add(JSON.stringify(manifest));
  }
  mkdirSync(stages);
  appendFileSync(process.env.GITHUB_OUTPUT, `key=yuri-build-v1-ota-deps-${hash.digest('hex')}\n`);
} else if (mode === 'stage') {
  // Only expose dependency directories on a clean runner. Rebuild both source
  // graphs before signing, so a new import can fall back to a normal install.
  const moved = [];
  try {
    for (const dir of ['node_modules', ...readdirSync('packages').map(name => `packages/${name}/node_modules`)]) {
      const src = path.join(cache, dir);
      if (!existsSync(src)) continue;
      if (existsSync(dir)) throw Error(`Expected a clean checkout at ${dir}`);
      renameSync(src, dir);
      moved.push(dir);
    }
    const { stageNativeApplication } = await import('../../../packages/nsh/scripts/stage-native-application.mjs');
    const results = await Promise.allSettled(targets.map(target => stageNativeApplication({
      root: path.join(stages, target), entry: `packages/nsh/${target === 'mobile' ? 'Mobile' : 'Desktop'}App.tsx`,
    })));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } catch (error) {
    for (const dir of moved) rmSync(dir, { recursive: true, force: true });
    rmSync(stages, { recursive: true, force: true });
    mkdirSync(stages);
    throw error;
  }
} else if (mode === 'pack') {
  rmSync(cache, { recursive: true, force: true });
  const versions = new Map();
  const aliases = new Set();
  for (const target of targets) {
    const root = path.join(stages, target);
    const { dependencies } = json(path.join(root, 'native-application.json'));
    for (const [name, { locations, version }] of Object.entries(dependencies)) {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) throw Error('Invalid dependency name');
      if (versions.has(name) && versions.get(name) !== version) throw Error(`Conflicting OTA dependency ${name}`);
      for (const location of locations) {
        const dir = `node_modules/${name}`;
        if (location !== dir) {
          const workspace = /^source\/(packages\/[\w-][\w.-]*)\/(.+)$/.exec(location);
          if (!workspace || workspace[2] !== dir) throw Error('Invalid dependency location');
          aliases.add(`${workspace[1]}/${dir}`);
        }
        if (!versions.has(name)) cpSync(path.join(root, 'project', location), path.join(cache, dir), { recursive: true });
        versions.set(name, version);
      }
    }
  }
  cpSync('node_modules/typescript', path.join(cache, 'node_modules/typescript'), { recursive: true, dereference: true });
  // Preserve Bun's single module identity across workspace and root imports.
  for (const alias of aliases) {
    const link = path.join(cache, alias);
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(path.relative(path.dirname(link), path.join(cache, alias.slice(alias.indexOf('node_modules/')))), link);
  }
} else throw Error('Unknown OTA dependency operation');
