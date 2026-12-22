#!/usr/bin/env node
/**
 * Mechanical guard preventing Bun 1.5+ toolchain drift:
 * - Rejects retired linter/formatter packages, configs, and commands (ESLint, Prettier, Biome, oxlint/oxfmt)
 * - Enforces consistent pinned Bun 1.5+ version across packageManager, Dockerfiles, and every setup-bun CI step
 * - Rejects uncapped `bun lint` commands (must pass `--threads=` and `--no-script`)
 * - Ensures root `bunfig.toml` defines `[lint]` with bounded `threads` so packages never walk above repo root
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const RETIRED_PACKAGES = new Set([
  '@biomejs/biome',
  '@eslint/js',
  'eslint',
  'eslint-plugin-react-hooks',
  'eslint-plugin-react-refresh',
  'oxfmt',
  'oxlint',
  'prettier',
  'typescript-eslint',
]);

const RETIRED_CONFIG_PATTERNS = [
  /^eslint\.config\./,
  /^\.eslintrc(?:\.|$)/,
  /^\.prettierrc(?:\.|$)/,
  /^prettier\.config\./,
  /^biome\.jsonc?$/,
  /^\.oxlintrc\.json$/,
  /^oxlint\.config\./,
];

const RETIRED_COMMAND_RE = /(?:^|[\s;&|])(?:npx\s+|bunx\s+)?(?:eslint|prettier|biome|oxlint|oxfmt)(?:\s|$)/;

export function auditBunToolchain(rootDir) {
  const errors = [];

  const rootPkgPath = path.join(rootDir, 'package.json');
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
  const pmMatch = /^bun@(\d+)\.(\d+)\.(\d+)$/.exec(String(rootPkg.packageManager ?? ''));
  if (!pmMatch) {
    errors.push(`package.json: packageManager must be pinned to bun@X.Y.Z (got ${JSON.stringify(rootPkg.packageManager)})`);
    return { ok: false, expectedBunVersion: null, errors };
  }
  const major = Number(pmMatch[1]);
  const minor = Number(pmMatch[2]);
  const expectedBunVersion = `${pmMatch[1]}.${pmMatch[2]}.${pmMatch[3]}`;
  if (major < 1 || (major === 1 && minor < 5)) {
    errors.push(`package.json: packageManager must pin Bun >= 1.5.0 (got bun@${expectedBunVersion})`);
  }

  // Root bunfig.toml must exist and pin [lint] threads to prevent parent-dir lookup and RAM spikes
  const bunfigPath = path.join(rootDir, 'bunfig.toml');
  if (!fs.existsSync(bunfigPath)) {
    errors.push('bunfig.toml: missing root bunfig.toml with [lint] configuration');
  } else {
    const bunfig = fs.readFileSync(bunfigPath, 'utf8');
    if (!/^\[lint\]\s*$/m.test(bunfig)) {
      errors.push('bunfig.toml: missing [lint] section');
    }
    if (!/^\s*threads\s*=\s*\d+/m.test(bunfig)) {
      errors.push('bunfig.toml: [lint] must cap threads (e.g. threads = 4)');
    }
  }

  // Check retired config files in root and packages/*
  const configDirs = [rootDir];
  const packagesDir = path.join(rootDir, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) configDirs.push(path.join(packagesDir, entry.name));
    }
  }
  for (const dir of configDirs) {
    for (const entry of fs.readdirSync(dir)) {
      if (RETIRED_CONFIG_PATTERNS.some((re) => re.test(entry))) {
        errors.push(`${path.relative(rootDir, path.join(dir, entry))}: retired linter/formatter config must not be reintroduced`);
      }
    }
  }

  // Inspect root, packages/*, and deploy/update-service package.json files
  const pkgPaths = [rootPkgPath];
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      const candidate = path.join(packagesDir, entry.name, 'package.json');
      if (entry.isDirectory() && fs.existsSync(candidate)) pkgPaths.push(candidate);
    }
  }
  const updateServicePkg = path.join(rootDir, 'deploy/update-service/package.json');
  if (fs.existsSync(updateServicePkg)) pkgPaths.push(updateServicePkg);

  for (const pkgPath of pkgPaths) {
    const rel = path.relative(rootDir, pkgPath);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg.packageManager && pkg.packageManager !== `bun@${expectedBunVersion}`) {
      errors.push(`${rel}: packageManager=${pkg.packageManager} does not match root bun@${expectedBunVersion}`);
    }
    for (const depField of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const deps = pkg[depField];
      if (!deps || typeof deps !== 'object') continue;
      for (const dep of Object.keys(deps)) {
        if (RETIRED_PACKAGES.has(dep) || dep.startsWith('eslint-plugin-') || dep.startsWith('prettier-plugin-')) {
          errors.push(`${rel}: retired package "${dep}" in ${depField}`);
        }
      }
    }
    const scripts = pkg.scripts ?? {};
    for (const [scriptName, cmd] of Object.entries(scripts)) {
      if (typeof cmd !== 'string') continue;
      if (RETIRED_COMMAND_RE.test(cmd)) {
        errors.push(`${rel} scripts.${scriptName}: retired linter/formatter command "${cmd}"`);
      }
      if (/\bbun\s+lint\b/.test(cmd)) {
        if (!/--threads=\d+/.test(cmd)) {
          errors.push(`${rel} scripts.${scriptName}: bun lint must cap --threads=<N>`);
        }
        if (!/--no-script\b/.test(cmd)) {
          errors.push(`${rel} scripts.${scriptName}: bun lint must pass --no-script`);
        }
      }
    }
  }

  // Check Dockerfiles for pinned Bun version
  const dockerfiles = [
    'Dockerfile',
    'deploy/relay/Dockerfile.relay',
    'packages/web/scripts/portable/Dockerfile',
  ];
  for (const rel of dockerfiles) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    const content = fs.readFileSync(full, 'utf8');
    for (const match of content.matchAll(/oven\/bun:([^\s]+)/g)) {
      if (match[1] !== expectedBunVersion) {
        errors.push(`${rel}: oven/bun:${match[1]} does not match pinned ${expectedBunVersion}`);
      }
    }
    for (const match of content.matchAll(/npm install -g bun@([^\s]+)/g)) {
      if (match[1] !== expectedBunVersion) {
        errors.push(`${rel}: bun@${match[1]} does not match pinned ${expectedBunVersion}`);
      }
    }
  }

  // Check all GitHub Actions workflows
  const workflowsDir = path.join(rootDir, '.github/workflows');
  if (fs.existsSync(workflowsDir)) {
    for (const name of fs.readdirSync(workflowsDir).sort()) {
      if (!name.endsWith('.yml') && !name.endsWith('.yaml')) continue;
      const rel = path.join('.github/workflows', name);
      const raw = fs.readFileSync(path.join(workflowsDir, name), 'utf8');
      const workflow = parseYaml(raw);
      const jobs = workflow?.jobs ?? {};
      for (const [jobId, job] of Object.entries(jobs)) {
        const steps = Array.isArray(job?.steps) ? job.steps : [];
        for (const step of steps) {
          if (typeof step?.uses === 'string' && step.uses.startsWith('oven-sh/setup-bun@')) {
            const pinned = step.with?.['bun-version'];
            if (String(pinned ?? '') !== expectedBunVersion) {
              errors.push(`${rel} (${jobId}): setup-bun must pin bun-version: ${expectedBunVersion} (got ${JSON.stringify(pinned)})`);
            }
          }
          if (typeof step?.run === 'string') {
            for (const line of step.run.split('\n')) {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith('#')) continue;
              if (RETIRED_COMMAND_RE.test(trimmed)) {
                errors.push(`${rel} (${jobId}): retired linter/formatter command "${trimmed}"`);
              }
              if (/\bbun\s+lint\b/.test(trimmed)) {
                if (!/--threads=\d+/.test(trimmed)) {
                  errors.push(`${rel} (${jobId}): bun lint in CI must cap --threads=<N>`);
                }
                if (!/--no-script\b/.test(trimmed)) {
                  errors.push(`${rel} (${jobId}): bun lint in CI must pass --no-script`);
                }
              }
            }
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, expectedBunVersion, errors };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = auditBunToolchain(rootDir);
  if (!result.ok) {
    console.error('Bun toolchain drift check failed:');
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(`Bun toolchain check passed (pinned bun@${result.expectedBunVersion}).`);
}
