#!/usr/bin/env bun
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CAPABILITY_GATES, MANIFEST, REPO_COMMANDS, REPOS, mergeBundles, parseEvidenceText, verifyEvidence,
  type GateOptions, type Profile, type Repo, type Stage,
} from './gate.ts';

export interface CliResult { exitCode: number; stdout: string; stderr: string }
const USAGE = [
  '用法: bun scripts/swarm-temporal/cli.ts <verify|manifest|commands> [选项]',
  '  verify [<file>...] [--report-dir <dir>] [--test-output <repo=file>]',
  '         [--mode cross-repo|repo] [--repo tandem|folio|yuri] [--stage baseline|red|green|merge|rollout]',
  '         [--profile merge|nightly] [--capability <name>] [--target-version <repo=ver>] [--allow-synthetic] [--json]',
  '退出码: 0=真实准入通过 | 1=未通过或合成/仅开发证据 | 2=参数或解析错误',
].join('\n');

export function runCli(argv: readonly string[]): CliResult {
  if (!argv.length || argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) return { exitCode: 0, stdout: USAGE, stderr: '' };
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'manifest') {
      const stdout = rest.includes('--json')
        ? JSON.stringify({ cases: MANIFEST, capabilities: CAPABILITY_GATES }, null, 2)
        : MANIFEST.map((c) => `${c.id} [${c.repo}] variants=${c.variants.join(',')} caps=${c.caps.join(',')}`).join('\n');
      return { exitCode: 0, stdout, stderr: '' };
    }
    if (cmd === 'commands') {
      const stdout = rest.includes('--json')
        ? JSON.stringify(REPO_COMMANDS, null, 2)
        : REPOS.map((r) => `[${r}]\n  cmd: ${REPO_COMMANDS[r].cmds.join('\n       ')}\n  env: ${REPO_COMMANDS[r].env.join(', ')}\n  note: ${REPO_COMMANDS[r].note}`).join('\n\n');
      return { exitCode: 0, stdout, stderr: '' };
    }
    if (cmd !== 'verify') return { exitCode: 2, stdout: '', stderr: `未知子命令 "${cmd}"\n${USAGE}` };

    const inputs: Array<{ file: string; repo?: Repo }> = [];
    const opts: GateOptions = { targetVersions: {} };
    let asJson = false;
    const next = (i: number, f: string) => { const v = rest[i + 1]; if (!v || v.startsWith('--')) throw new Error(`${f} 缺值`); return v; };
    for (let i = 0; i < rest.length; i += 1) {
      const a = rest[i]!;
      if (a === '--json') asJson = true;
      else if (a === '--allow-synthetic') opts.allowSynthetic = true;
      else if (a === '--report') { inputs.push({ file: next(i, a) }); i += 1; }
      else if (a === '--report-dir') {
        const dir = next(i, a); i += 1;
        if (!statSync(dir).isDirectory()) throw new Error(`非目录: ${dir}`);
        for (const n of readdirSync(dir).filter((f: string) => /\.(jsonl|json|log|txt)$/.test(f)).sort()) inputs.push({ file: path.join(dir, n) });
      } else if (a === '--test-output') {
        const p = next(i, a); i += 1;
        const eq = p.indexOf('='), r = p.slice(0, eq) as Repo;
        if (eq <= 0 || !REPOS.includes(r)) throw new Error('--test-output 须为 <repo>=<file>');
        inputs.push({ file: p.slice(eq + 1), repo: r });
      } else if (a === '--mode') { opts.mode = next(i, a) as GateOptions['mode']; i += 1; }
      else if (a === '--repo') { opts.repo = next(i, a) as Repo; i += 1; }
      else if (a === '--stage') { opts.stage = next(i, a) as Stage; i += 1; }
      else if (a === '--profile') { opts.profile = next(i, a) as Profile; i += 1; }
      else if (a === '--capability') { opts.capability = next(i, a); i += 1; }
      else if (a === '--target-version') {
        const p = next(i, a); i += 1;
        const eq = p.indexOf('='), r = p.slice(0, eq) as Repo;
        if (eq <= 0 || !REPOS.includes(r)) throw new Error('--target-version 须为 <repo>=<ver>');
        opts.targetVersions![r] = p.slice(eq + 1).trim();
      } else if (!a.startsWith('-')) inputs.push({ file: a });
      else throw new Error(`未知参数: ${a}`);
    }
    const result = verifyEvidence(mergeBundles(inputs.map(({ file, repo }) => parseEvidenceText(readFileSync(file, 'utf8'), file, repo ?? opts.repo))), opts);
    const stdout = asJson ? JSON.stringify(result, null, 2) : [
      `Swarm Temporal Gate: ${result.admissible ? 'ADMISSIBLE' : result.ok ? 'NOT_ADMISSIBLE (synthetic/dev-only)' : 'REJECTED'}`,
      `mode=${result.mode} stage=${result.stage} profile=${result.profile} passed=${result.summary.passed}/${result.summary.expectedCases} missing=${result.summary.missing} unimplemented=${result.summary.unimplemented} failed=${result.summary.failed} errors=${result.summary.errors}`,
      ...result.violations.map((v) => `  [${v.severity.toUpperCase()}] ${v.code}${v.caseId || v.repo ? ` (${[v.repo, v.caseId].filter(Boolean).join('/')})` : ''}: ${v.message}`),
    ].join('\n');
    return { exitCode: result.admissible ? 0 : 1, stdout, stderr: '' };
  } catch (err) {
    return { exitCode: 2, stdout: '', stderr: `错误: ${(err as Error).message}` };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { exitCode, stdout, stderr } = runCli(process.argv.slice(2));
  if (stdout) console.log(stdout);
  if (stderr) console.error(stderr);
  process.exitCode = exitCode;
}
