import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from './cli.ts';
import { MANIFEST, REPOS, mergeBundles, parseEvidenceText, verifyEvidence, missingGatewayTests, type EvidenceBundle, type Profile, type Repo, type Stage } from './gate.ts';

const VERSIONS: Record<Repo, string> = { tandem: '0.2.0@1111111', folio: '0.7.0@2222222', yuri: '0.4.9@3333333' };
const seeds = (n: number) => Array.from({ length: n }, (_, i) => i);

function makeRepoBundle(repo: Repo, stage: Stage = 'merge', profile: Profile = 'merge', synthetic = true): EvidenceBundle {
  const specs = MANIFEST.filter((s) => s.repo === repo);
  return {
    metas: [{
      repo, stage, profile, synthetic, versions: { ...VERSIONS },
      preflight: { direct: true, relay: true, durable: true, nativeLibs: true, skipped: 0, ...(repo !== 'folio' ? { tandemLinkAdmission: 'passed' as const } : {}), ...(repo === 'yuri' ? { mirrorLibMatch: true, mirrorScenarios: 2 } : {}) },
    }],
    cases: specs.flatMap((s) => s.variants.map((v, idx) => ({
      id: s.id, repo, variant: v, variantKinds: [v], testName: `${s.id} ${v}: temporal behavior`, file: `${repo}/${s.id.toLowerCase()}.test.ts`,
      status: 'passed' as const, attempts: 1, attemptOutcomes: ['passed' as const], firstAttemptStatus: 'passed' as const,
      seeds: idx === 0 ? seeds(profile === 'nightly' ? 1000 : 32) : [0], assertions: 3, inputDigest: `in:${s.id}:${v}`, assertionDigest: `as:${s.id}:${v}`,
      ...(idx === 0 ? { red: { id: s.id, repo, variant: v, seed: 0, testName: `${s.id} ${v}: temporal behavior`, failureKind: 'behavior_mismatch' as const, schedule: ['t0:setup', 't10:trigger'], firstMismatch: 'step1@10ms', expected: 1, actual: 0, inputDigest: `in:${s.id}:${v}`, assertionDigest: `as:${s.id}:${v}` } } : {}),
    }))),
    reds: [], declared: specs.map((s) => ({ repo, id: s.id, variants: [...s.variants] })), regressions: [],
  };
}
const makeCrossRepo = (stage: Stage = 'merge', profile: Profile = 'merge', synthetic = true) => mergeBundles(REPOS.map((r) => makeRepoBundle(r, stage, profile, synthetic)));

describe('swarm-temporal gate', () => {
  it('requires actual passing cases with assertions from each gateway work package', () => {
    const xml = `<testsuites><testsuite>
      <testcase name="YR01 counters" assertions="2" />
      <testcase name="YR02 race" assertions="0" />
      <testcase name="YR03 join" assertions="1"><skipped /></testcase>
      <testcase name="YR04 queue" assertions="3" />
    </testsuite></testsuites>`;
    const missing = missingGatewayTests(xml);
    expect(missing).toContain('YR02');
    expect(missing).toContain('YR03');
    expect(missing).not.toContain('YR04');
    expect(missing).toContain('YR01:relay-2');
    expect(missing).toContain('YR12');
  });
  it('cannot hide a late failure behind a meta record or match an unrelated red variant', () => {
    const replay = makeRepoBundle('yuri');
    const log = [JSON.stringify({ kind: 'meta', ...replay.metas[0] }), '(fail) YR02 forward: relay after disable'].join('\n');
    const parsed = parseEvidenceText(log, 'relay.log', 'yuri');
    expect(parsed.cases[0]?.status).toBe('failed');
    const wrong = makeCrossRepo();
    wrong.cases[0]!.red!.variant = 'never-executed';
    const result = verifyEvidence(wrong, { allowSynthetic: true });
    expect(result.violations.some(v => v.code === 'RED_GREEN_MISMATCH')).toBe(true);
  });

  it('enforces synthetic guard, cross-repo completeness, empty & unimplemented rejection', () => {
    const strict = verifyEvidence(makeCrossRepo());
    expect(strict.ok).toBe(false);
    expect(strict.admissible).toBe(false);
    expect(strict.violations.some((v) => v.code === 'SYNTHETIC_REJECTED')).toBe(true);

    const debug = verifyEvidence(makeCrossRepo(), { allowSynthetic: true });
    expect(debug.ok).toBe(true);
    expect(debug.admissible).toBe(false);
    expect(debug.summary.passed).toBe(32);

    expect(verifyEvidence(makeRepoBundle('yuri'), { mode: 'cross-repo', allowSynthetic: true }).violations.some((v) => v.code === 'MISSING_REPO' && v.repo === 'tandem')).toBe(true);

    const emptyYuri = makeRepoBundle('yuri'); emptyYuri.cases = [];
    const emptyRes = verifyEvidence(emptyYuri, { mode: 'repo', repo: 'yuri', allowSynthetic: true });
    expect(emptyRes.violations.some((v) => v.code === 'EMPTY_EXECUTION_SET')).toBe(true);
    expect(emptyRes.summary.missing).toBe(12);

    const unimpl = makeRepoBundle('yuri'); unimpl.cases.find((c) => c.id === 'YR12')!.status = 'unimplemented';
    expect(verifyEvidence(unimpl, { mode: 'repo', repo: 'yuri', allowSynthetic: true }).violations.some((v) => v.code === 'UNIMPLEMENTED_CASE' && v.caseId === 'YR12')).toBe(true);
  });

  it('rejects unknown/wrong-repo ownership, duplicates, skips, preflight gaps, and retries', () => {
    const b = makeCrossRepo();
    const yr01 = b.cases.find((c) => c.id === 'YR01')!, fr01 = b.cases.find((c) => c.id === 'FR01' && c.variant === 'forward')!;
    const fr02 = b.cases.find((c) => c.id === 'FR02' && c.variant === 'forward')!, tr01 = b.cases.find((c) => c.id === 'TR01')!;
    b.cases.push({ ...yr01, id: 'XR99', testName: 'XR99 unknown' }, { ...yr01, id: 'TR01', repo: 'yuri', testName: 'TR01 wrong repo' }, { ...fr01, seeds: [0] });
    fr02.testName = fr01.testName; fr02.file = fr01.file;
    b.cases.find((c) => c.id === 'YR04')!.status = 'skipped';
    tr01.attempts = 2; tr01.attemptOutcomes = ['failed', 'passed'];
    b.metas.find((m) => m.repo === 'tandem')!.preflight!.tandemLinkAdmission = 'exists_only';
    b.metas.find((m) => m.repo === 'yuri')!.preflight!.mirrorScenarios = 0;
    b.metas.find((m) => m.repo === 'yuri')!.preflight!.mirrorLibMatch = false;

    const codes = new Set(verifyEvidence(b, { allowSynthetic: true }).violations.map((v) => v.code));
    for (const c of ['UNKNOWN_CASE', 'WRONG_REPO', 'DUPLICATE_EXECUTION', 'DUPLICATE_OWNERSHIP', 'SKIPPED', 'RETRIED', 'PREFLIGHT_FAILED', 'IMPLICIT_SKIP']) {
      expect(codes.has(c)).toBe(true);
    }
  });

  it('enforces seeds, variants, shortcuts, versions, red evidence, capabilities, and stages', () => {
    const b = makeCrossRepo();
    b.cases.find((c) => c.id === 'FR01' && c.variant === 'forward')!.seeds = seeds(31);
    b.cases = b.cases.filter((c) => !(c.id === 'TR06' && c.variant === 'boundary_exact'));
    b.cases.find((c) => c.id === 'YR05' && c.variant === 'forward')!.usedRealSleep = true;
    b.cases.find((c) => c.id === 'YR02' && c.variant === 'forward')!.red!.failureKind = 'compile_error';
    b.cases.find((c) => c.id === 'YR03' && c.variant === 'forward')!.red!.assertionDigest = 'mutated';
    b.cases.find((c) => c.id === 'YR07')!.assertions = 0;
    b.regressions.push({ repo: 'yuri', id: 'YR06', seed: 5, schedule: [], firstMismatch: '', expected: 1, actual: 0 });
    b.metas.find((m) => m.repo === 'folio')!.versions.tandem = '0.2.9@9999999';

    const res = verifyEvidence(b, { targetVersions: { tandem: '0.3.0' }, allowSynthetic: true });
    const codes = new Set(res.violations.map((v) => v.code));
    for (const c of ['MISSING_SEEDS', 'MISSING_VARIANT', 'FORBIDDEN_SHORTCUT', 'NON_BEHAVIOR_RED', 'RED_GREEN_MISMATCH', 'MISSING_ASSERTIONS', 'INVALID_REPLAY', 'VERSION_CONFLICT', 'TARGET_VERSION_MISMATCH']) {
      expect(codes.has(c)).toBe(true);
    }
    expect(res.devEvidenceOnly).toBe(true);
    expect(verifyEvidence(makeCrossRepo('merge', 'nightly'), { profile: 'nightly', allowSynthetic: true }).ok).toBe(true);
    expect(verifyEvidence(makeCrossRepo('green'), { stage: 'merge', allowSynthetic: true }).violations.some((v) => v.code === 'STAGE_MISMATCH')).toBe(true);
    expect(verifyEvidence(mergeBundles([makeRepoBundle('tandem'), makeRepoBundle('yuri')]), { capability: 'relaySet/1', allowSynthetic: true }).ok).toBe(true);

    const redOnly = makeRepoBundle('tandem', 'red');
    redOnly.cases = [{ ...redOnly.cases[0]!, status: 'failed', attemptOutcomes: ['failed'], firstAttemptStatus: 'failed', seeds: [0] }];
    redOnly.declared = [];
    const redRes = verifyEvidence(redOnly, { mode: 'repo', repo: 'tandem', stage: 'red', allowSynthetic: true });
    expect(redRes.ok).toBe(true);
    expect(redRes.byCase['TR01']?.status).toBe('red_verified');
  });

  it('consumes JSONL, TEMPORAL_EVIDENCE logs, and raw test runner outputs via CLI', () => {
    const rawLog = [
      '(pass) YR01 forward: default relay single and dual [seeds=0..31] [assertions=4] [12ms]',
      '(skip) YR04 forward: discovery failure [1ms]',
      'test TR01_forward_relay ... ok',
    ].join('\n');
    const parsed = parseEvidenceText(rawLog, 'raw.log', 'yuri');
    expect(parsed.cases).toHaveLength(3);
    expect(parsed.cases[0]?.seeds).toHaveLength(32);
    const rawCheck = verifyEvidence(parsed, { mode: 'repo', repo: 'yuri' });
    expect(rawCheck.violations.some((v) => v.code === 'SKIPPED' && v.caseId === 'YR04')).toBe(true);
    expect(rawCheck.violations.some((v) => v.code === 'WRONG_REPO' && v.caseId === 'TR01')).toBe(true);
    expect(rawCheck.violations.some((v) => v.code === 'MISSING_RED' && v.caseId === 'YR01')).toBe(true);

    const dir = mkdtempSync(path.join(tmpdir(), 'swarm-temporal-'));
    try {
      const realLike = makeCrossRepo('merge', 'merge', false);
      const lines = [
        ...realLike.metas.map((m) => `TEMPORAL_EVIDENCE ${JSON.stringify({ kind: 'meta', ...m })}`),
        ...realLike.cases.flatMap((c) => {
          const { red, ...rest } = c;
          return red ? [JSON.stringify({ kind: 'red', ...red }), JSON.stringify({ kind: 'case', ...rest })] : [JSON.stringify({ kind: 'case', ...rest })];
        }),
      ];
      const file = path.join(dir, 'all.jsonl');
      writeFileSync(file, `${lines.join('\n')}\n`);
      const pass = runCli(['verify', file, '--target-version', 'tandem=0.2.0', '--target-version', 'folio=0.7.0', '--target-version', 'yuri=0.4.9', '--json']);
      expect(pass.exitCode).toBe(0);
      expect(JSON.parse(pass.stdout).admissible).toBe(true);

      const empty = runCli(['verify', '--json']);
      expect(empty.exitCode).toBe(1);
      expect(JSON.parse(empty.stdout).summary.missing).toBe(32);
      expect(runCli(['manifest', '--json']).exitCode).toBe(0);
      expect(runCli(['commands']).exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
