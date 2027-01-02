export type Repo = 'tandem' | 'folio' | 'yuri';
export type Stage = 'baseline' | 'red' | 'green' | 'merge' | 'rollout';
export type Profile = 'merge' | 'nightly';
export type Status = 'passed' | 'failed' | 'skipped' | 'unimplemented';
export type VariantKind =
  | 'forward' | 'reverse' | 'same_timestamp' | 'boundary_before' | 'boundary_exact' | 'boundary_after'
  | 'capability_disabled' | 'legacy_peer';

export interface RedEvidence {
  id: string; repo?: Repo; variant: string; seed: number; testName: string;
  failureKind: 'behavior_mismatch' | 'compile_error' | 'timeout' | 'binary_not_found' | 'env_error' | 'crash' | 'other_fault';
  mode?: 'tdd_red' | 'injected_violation'; injectedFault?: string;
  schedule: unknown[]; firstMismatch: string | number; expected: unknown; actual: unknown;
  error?: string; inputDigest?: string; assertionDigest?: string;
}
export interface CaseRecord {
  id: string; repo?: Repo; variant: string; variantKinds?: VariantKind[]; testName: string; file?: string;
  status: Status; attempts: number; attemptOutcomes?: Status[]; firstAttemptStatus?: Status;
  retried?: boolean; skipped?: boolean; skipReason?: string; seed?: number; seeds?: number[]; assertions?: number;
  usedRealSleep?: boolean; assertionsRelaxed?: boolean; updatedExpectations?: boolean;
  inputDigest?: string; assertionDigest?: string; red?: RedEvidence;
}
export interface MetaRecord {
  repo: Repo; stage: Stage; profile?: Profile; synthetic?: boolean;
  versions: Partial<Record<Repo, string>>; targetVersions?: Partial<Record<Repo, string>>;
  preflight?: {
    direct?: boolean; relay?: boolean; durable?: boolean; nativeLibs?: boolean;
    tandemLinkAdmission?: 'passed' | 'failed' | 'exists_only' | 'missing';
    mirrorLibMatch?: boolean; mirrorScenarios?: number; skipped?: number;
  };
}
export interface DeclaredRecord { repo: Repo; id: string; variants?: string[] }
export interface RegressionRecord {
  repo: Repo; id: string; variant?: string; seed: number;
  schedule: unknown[]; firstMismatch: string | number; expected: unknown; actual: unknown;
}
export interface EvidenceBundle {
  metas: MetaRecord[]; cases: CaseRecord[]; reds: RedEvidence[]; declared: DeclaredRecord[]; regressions: RegressionRecord[];
}
export interface GateOptions {
  mode?: 'cross-repo' | 'repo'; repo?: Repo; stage?: Stage; profile?: Profile;
  capability?: string; targetVersions?: Partial<Record<Repo, string>>; allowSynthetic?: boolean;
}
export interface Violation { code: string; severity: 'error' | 'warning'; repo?: Repo; caseId?: string; message: string }
export interface GateResult {
  ok: boolean; admissible: boolean; devEvidenceOnly: boolean; syntheticDetected: boolean;
  mode: 'cross-repo' | 'repo'; stage: Stage; profile: Profile; capability?: string;
  summary: { expectedRepos: Repo[]; presentRepos: Repo[]; expectedCases: number; passed: number; failed: number; missing: number; unimplemented: number; errors: number; warnings: number };
  byCase: Record<string, { repo: Repo; status: 'passed' | 'failed' | 'missing' | 'unimplemented' | 'red_verified'; missingVariants: VariantKind[]; missingSeeds: number[] }>;
  violations: Violation[];
}
export interface CaseSpec { id: string; repo: Repo; variants: readonly VariantKind[]; caps: readonly string[] }

export const REPOS: readonly Repo[] = ['tandem', 'folio', 'yuri'];
const STAGE_RANK: Record<Stage, number> = { baseline: 0, red: 1, green: 2, merge: 3, rollout: 4 };
const VARIANT_SET = new Set<VariantKind>(['forward', 'reverse', 'same_timestamp', 'boundary_before', 'boundary_exact', 'boundary_after', 'capability_disabled', 'legacy_peer']);
const PLACEHOLDER_VER = /^(|unknown|dev|local|tbd|todo|n\/a|none|latest)$/i;
const NON_BEHAVIOR_RE = /\b(compile[\s_-]?error|syntax\s*error|timed?\s*out|timeout|enoent|binary\s+not\s+found|command\s+not\s+found|cannot\s+find\s+(module|binary)|missing\s+native\s+librar|dlopen|segmentation\s+fault)\b/i;

const SPEC_ROWS: readonly [string, Repo, readonly VariantKind[], readonly string[]][] = [
  ['TR01', 'tandem', ['forward'], ['relaySet/1']],
  ['TR02', 'tandem', ['forward', 'capability_disabled'], ['relaySet/1']],
  ['TR03', 'tandem', ['forward', 'reverse', 'same_timestamp', 'capability_disabled'], ['relaySet/1', 'relayChain/1']],
  ['TR04', 'tandem', ['forward', 'reverse'], ['relayChain/1']],
  ['TR05', 'tandem', ['forward', 'reverse', 'same_timestamp'], ['relayChain/1', 'adaptive_routing']],
  ['TR06', 'tandem', ['forward', 'boundary_before', 'boundary_exact', 'boundary_after'], ['adaptive_routing']],
  ['TR07', 'tandem', ['forward', 'reverse', 'same_timestamp'], ['relayChain/1', 'adaptive_routing']],
  ['TR08', 'tandem', ['forward'], ['relaySet/1', 'adaptive_routing', 'diagnostics']],
  ['TR09', 'tandem', ['forward', 'legacy_peer', 'boundary_before', 'boundary_exact', 'boundary_after'], ['relaySet/1', 'relayChain/1']],
  ['TR10', 'tandem', ['forward', 'reverse'], ['adaptive_routing']],
  ['FR01', 'folio', ['forward', 'reverse'], ['planner/1']],
  ['FR02', 'folio', ['forward', 'reverse', 'same_timestamp'], ['planner/1']],
  ['FR03', 'folio', ['forward', 'boundary_before', 'boundary_exact', 'boundary_after'], ['planner/1']],
  ['FR04', 'folio', ['forward'], ['planner/1']],
  ['FR05', 'folio', ['forward'], ['planner/1']],
  ['FR06', 'folio', ['forward', 'reverse'], ['partRead/1']],
  ['FR07', 'folio', ['forward', 'reverse', 'same_timestamp'], ['planner/1']],
  ['FR08', 'folio', ['forward'], ['planner/1', 'partRead/1']],
  ['FR09', 'folio', ['forward', 'legacy_peer', 'capability_disabled'], ['planner/1', 'partRead/1']],
  ['FR10', 'folio', ['forward', 'same_timestamp'], ['planner/1']],
  ['YR01', 'yuri', ['forward'], ['relaySet/1', 'relayChain/1', 'adaptive_routing']],
  ['YR02', 'yuri', ['forward', 'reverse', 'same_timestamp', 'capability_disabled'], ['relaySet/1', 'relayChain/1']],
  ['YR03', 'yuri', ['forward', 'reverse'], ['planner/1', 'partRead/1', 'mirror_readiness']],
  ['YR04', 'yuri', ['forward'], ['mirror_readiness']],
  ['YR05', 'yuri', ['forward', 'same_timestamp'], ['planner/1', 'mirror_readiness']],
  ['YR06', 'yuri', ['forward', 'reverse', 'same_timestamp'], ['planner/1', 'mirror_readiness']],
  ['YR07', 'yuri', ['forward'], ['partRead/1', 'mirror_readiness']],
  ['YR08', 'yuri', ['forward', 'reverse'], ['planner/1', 'mirror_readiness']],
  ['YR09', 'yuri', ['forward', 'reverse', 'same_timestamp'], ['relayChain/1', 'mirror_readiness']],
  ['YR10', 'yuri', ['forward', 'reverse', 'same_timestamp'], ['relayChain/1', 'adaptive_routing', 'diagnostics']],
  ['YR11', 'yuri', ['forward', 'legacy_peer', 'capability_disabled'], ['relaySet/1', 'relayChain/1', 'planner/1', 'partRead/1']],
  ['YR12', 'yuri', ['forward', 'capability_disabled'], ['relaySet/1', 'adaptive_routing', 'diagnostics']],
];

export const MANIFEST: readonly CaseSpec[] = SPEC_ROWS.map(([id, repo, variants, caps]) => ({ id, repo, variants, caps }));
export const SPEC_MAP = new Map(MANIFEST.map((s) => [s.id, s]));
/** Bun 1.5 writes passing JUnit cases as empty elements. Failed/skipped cases have children. */
export function missingGatewayTests(xml: string): string[] {
  const missing = new Set(MANIFEST.filter(s => s.repo === 'yuri').map(s => s.id));
  missing.add('YR01:relay-1');
  missing.add('YR01:relay-2');
  for (const [element] of xml.matchAll(/<testcase\s+[^>]*\/>/g)) {
    const name = /\bname="([^"]+)"/.exec(element)?.[1];
    if (!name || !/\bassertions="[1-9]\d*"/.test(element)) continue;
    const id = /^(YR\d{2})\b/.exec(name)?.[1];
    if (id) missing.delete(id);
    const relay = /^YR01 default device forwarding works with ([12]) relay/.exec(name)?.[1];
    if (relay) missing.delete(`YR01:relay-${relay}`);
  }
  return [...missing];
}
const capIds = (c: string) => MANIFEST.filter((s) => s.caps.includes(c)).map((s) => s.id);
export const CAPABILITY_GATES: Record<string, { cases: string[]; needDisabledOrLegacy: boolean }> = {
  'relaySet/1': { cases: capIds('relaySet/1'), needDisabledOrLegacy: true },
  'relayChain/1': { cases: capIds('relayChain/1'), needDisabledOrLegacy: true },
  adaptive_routing: { cases: capIds('adaptive_routing'), needDisabledOrLegacy: true },
  'planner/1': { cases: capIds('planner/1'), needDisabledOrLegacy: true },
  'partRead/1': { cases: capIds('partRead/1'), needDisabledOrLegacy: true },
  mirror_readiness: { cases: capIds('mirror_readiness'), needDisabledOrLegacy: false },
  diagnostics: { cases: capIds('diagnostics'), needDisabledOrLegacy: true },
  b1_cross_repo: { cases: MANIFEST.map((s) => s.id), needDisabledOrLegacy: true },
};
export const REPO_COMMANDS: Record<Repo, { cmds: string[]; env: string[]; note: string }> = {
  tandem: { cmds: ['blood test --release embedded cli transport', 'bun test sdk/lan-multipath.test.ts sdk/network.test.ts', 'bash scripts/test.sh'], env: ['TANDEM_SDK_LIB_PATH', 'TANDEM_LINK_BIN'], note: 'TANDEM_LINK_BIN 须通过原生服务准入，不能仅查存在。' },
  folio: { cmds: ['bun run build', 'bun test --timeout 30000 core/ sdk/', 'bun run check'], env: ['YURI_FOLIO_SDK_PATH', 'YURI_FOLIO_LIB_PATH'], note: '断点使用受控事务屏障，禁止真实睡眠。' },
  yuri: { cmds: ['bun run --cwd packages/gateway test -- src/domains/swarm/replica/sync-coalescing.test.ts src/domains/swarm/catalog/mirror-join.test.ts src/domains/swarm/mirror-join.integration.test.ts src/domains/swarm/network/observability.test.ts src/domains/swarm/monitor/traffic.test.ts', 'bun test scripts/swarm-temporal/gate.test.ts'], env: ['YURI_TANDEM_SDK_PATH', 'TANDEM_SDK_LIB_PATH', 'YURI_TANDEM_NATIVE_LIB', 'TANDEM_LINK_BIN', 'YURI_FOLIO_SDK_PATH', 'YURI_FOLIO_LIB_PATH'], note: 'YURI_TANDEM_NATIVE_LIB 须与 TANDEM_SDK_LIB_PATH 指向同一制品且镜像场景 >=2。' },
};

function parseSeedsTag(raw: string): number[] {
  const out: number[] = [];
  for (const p of raw.split(',')) {
    const r = /^(\d+)\.\.(\d+)$/.exec(p.trim());
    if (r) {
      const start = Number(r[1]), end = Number(r[2]);
      if (!Number.isSafeInteger(end) || end < start || end - start > 1000) throw new Error('Invalid seed range');
      for (let i = start; i <= end; i++) out.push(i);
    }
    else if (/^-?\d+$/.test(p.trim())) out.push(Number(p.trim()));
  }
  return out;
}

/** 消费 JSONL、日志中 TEMPORAL_EVIDENCE 行，或 bun/blood/TAP 原始测试输出（不伪造缺失元数据） */
export function parseEvidenceText(text: string, source: string, fallbackRepo?: Repo): EvidenceBundle {
  const b: EvidenceBundle = { metas: [], cases: [], reds: [], declared: [], regressions: [] };
  for (const [idx, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const pIdx = line.indexOf('TEMPORAL_EVIDENCE ');
    const jsonText = pIdx >= 0 ? line.slice(pIdx + 18).trim() : line.startsWith('{') ? line : null;
    if (jsonText) {
      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(jsonText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected object');
        obj = parsed as Record<string, unknown>;
      } catch (e) { throw new Error(`${source}:${idx + 1}: invalid JSON (${(e as Error).message})`, { cause: e }); }
      const kind = String(obj.kind ?? 'case');
      const withRepo = { ...obj, repo: (obj.repo as Repo | undefined) ?? fallbackRepo };
      if (kind === 'meta') {
        if (!obj.repo || !obj.stage || !obj.versions) throw new Error(`${source}:${idx + 1}: meta requires repo/stage/versions`);
        b.metas.push(obj as unknown as MetaRecord);
      } else if (kind === 'red') b.reds.push(withRepo as unknown as RedEvidence);
      else if (kind === 'declared') b.declared.push(withRepo as unknown as DeclaredRecord);
      else if (kind === 'regression') b.regressions.push(withRepo as unknown as RegressionRecord);
      else {
        if (typeof obj.id !== 'string' || typeof obj.status !== 'string') throw new Error(`${source}:${idx + 1}: case requires id/status`);
        b.cases.push(withRepo as unknown as CaseRecord);
      }
      continue;
    }
    const m = /^\((pass|fail|skip)\)\s+(.+?)(?:\s+\[\d+(?:\.\d+)?m?s\])?$/i.exec(line)
      || /^([✓×]|ok|not ok)\s+(?:\d+\s*-\s*)?(.+)$/i.exec(line)
      || /^test\s+(.+?)\s+\.\.\.\s+(ok|FAILED|ignored)$/i.exec(line);
    if (!m) continue;
    const rust = /^test\s+/i.test(line);
    const stRaw = (rust ? m[2] : m[1])!.toLowerCase();
    const testName = (rust ? m[1] : m[2])!.trim();
    const idMatch = /(?<![A-Za-z0-9])([TFY]R\d{2})(?![A-Za-z0-9])/.exec(testName);
    if (!idMatch) continue;
    const status: Status = stRaw === 'skip' || stRaw === 'ignored' || /#\s*(skip|todo)\b/i.test(testName) ? 'skipped'
      : stRaw === 'pass' || stRaw === '✓' || stRaw === 'ok' ? 'passed' : 'failed';
    const foundKinds = [...VARIANT_SET].filter((k) => new RegExp(`(?<![A-Za-z0-9])${k}(?![A-Za-z0-9])`, 'i').test(testName));
    const variant = /\[variant=([^\]]+)\]/i.exec(testName)?.[1] ?? foundKinds[0] ?? 'forward';
    const seedsTag = /\[seeds?=([^\]]+)\]/i.exec(testName)?.[1];
    const attemptsTag = /\[attempts=(\d+)\]/i.exec(testName)?.[1];
    const assertionsTag = /\[assertions=(\d+)\]/i.exec(testName)?.[1];
    b.cases.push({
      id: idMatch[1]!, repo: fallbackRepo, variant, testName, status,
      variantKinds: foundKinds.length ? foundKinds : VARIANT_SET.has(variant as VariantKind) ? [variant as VariantKind] : undefined,
      attempts: attemptsTag ? Number(attemptsTag) : 1,
      seeds: seedsTag ? parseSeedsTag(seedsTag) : undefined,
      assertions: assertionsTag ? Number(assertionsTag) : undefined,
    });
  }
  return b;
}

export const mergeBundles = (list: readonly EvidenceBundle[]): EvidenceBundle => ({
  metas: list.flatMap((b) => b.metas), cases: list.flatMap((b) => b.cases), reds: list.flatMap((b) => b.reds),
  declared: list.flatMap((b) => b.declared), regressions: list.flatMap((b) => b.regressions),
});

const sameVal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const baseVer = (v: string) => v.split('@')[0]!.trim();
const hasTrace = (v: string) => v.includes('@') && v.split('@')[1]!.trim().length > 0;
const validName = (id: string, name: string) =>
  new RegExp(`(?<![A-Za-z0-9])${id}(?![A-Za-z0-9])`).test(name) &&
  name.replace(new RegExp(id, 'g'), '').replace(/[\s:_\-./()[\]]+/g, '').length >= 3;

export function verifyEvidence(bundle: EvidenceBundle, options: GateOptions = {}): GateResult {
  const mode = options.mode ?? 'cross-repo';
  const stage = options.stage ?? 'merge';
  const profile = options.profile ?? 'merge';
  const allowSynthetic = Boolean(options.allowSynthetic);
  const violations: Violation[] = [];
  const push = (code: string, message: string, extra: Partial<Violation> = {}) => violations.push({ code, severity: 'error', message, ...extra });

  const capGate = options.capability ? CAPABILITY_GATES[options.capability] : undefined;
  if (options.capability && !capGate) push('INVALID_INPUT', `未知能力门禁 "${options.capability}"`);
  const expectedRepos: Repo[] = mode === 'repo'
    ? [options.repo ?? (bundle.metas.length === 1 ? bundle.metas[0]!.repo : 'yuri')]
    : capGate ? REPOS.filter((r) => capGate.cases.some((id) => SPEC_MAP.get(id)?.repo === r)) : [...REPOS];

  const metaByRepo = new Map<Repo, MetaRecord>();
  let syntheticDetected = false;
  for (const m of bundle.metas) {
    if (!REPOS.includes(m.repo) || !Object.hasOwn(STAGE_RANK, m.stage)) push('INVALID_INPUT', '未知仓库或阶段');
    if (m.synthetic) {
      syntheticDetected = true;
      if (!allowSynthetic) push('SYNTHETIC_REJECTED', `${m.repo} 为合成证据，禁止作为真实准入结果`, { repo: m.repo });
    }
    if (metaByRepo.has(m.repo)) { push('DUPLICATE_REPO', `重复传入 ${m.repo} 报告`, { repo: m.repo }); continue; }
    metaByRepo.set(m.repo, m);
    if (stage === 'red' ? m.stage !== 'red' : (stage === 'green' || stage === 'merge' || stage === 'rollout') && STAGE_RANK[m.stage] < STAGE_RANK[stage]) {
      push('STAGE_MISMATCH', `${m.repo} 报告阶段 ${m.stage} 低于目标阶段 ${stage}`, { repo: m.repo });
    }
    const pf = m.preflight;
    if (!pf && (stage === 'baseline' || stage === 'merge' || stage === 'rollout')) push('PREFLIGHT_FAILED', `${m.repo} 缺少 preflight 证据`, { repo: m.repo });
    else if (pf) {
      if ((pf.skipped ?? 0) > 0) push('IMPLICIT_SKIP', `${m.repo} preflight 跳过 ${pf.skipped} 条`, { repo: m.repo });
      if (pf.nativeLibs === false) push('PREFLIGHT_FAILED', `${m.repo} 缺少原生库`, { repo: m.repo });
      if (stage === 'baseline' && (!pf.direct || !pf.relay || !pf.durable)) push('PREFLIGHT_FAILED', `${m.repo} 基线缺直连/中继/持久交换`, { repo: m.repo });
      if ((m.repo === 'tandem' || pf.tandemLinkAdmission !== undefined) && pf.tandemLinkAdmission !== 'passed') {
        push('PREFLIGHT_FAILED', `${m.repo} TANDEM_LINK_BIN 准入未通过 (${pf.tandemLinkAdmission ?? 'missing'})`, { repo: m.repo });
      }
      if (m.repo === 'yuri' && (stage === 'baseline' || stage === 'merge' || stage === 'rollout')) {
        if (pf.mirrorLibMatch !== true) push('PREFLIGHT_FAILED', 'YURI_TANDEM_NATIVE_LIB 与 TANDEM_SDK_LIB_PATH 不一致', { repo: 'yuri' });
        if ((pf.mirrorScenarios ?? 0) < 2) push('IMPLICIT_SKIP', `镜像集成场景不足 (${pf.mirrorScenarios ?? 0} < 2)`, { repo: 'yuri' });
      }
    }
  }
  for (const r of expectedRepos) if (!metaByRepo.has(r)) push('MISSING_REPO', `缺少 ${r} 报告（单仓不可替代跨仓）`, { repo: r });

  const observedVer = new Map<Repo, string>();
  const targets = new Map<Repo, string>(Object.entries(options.targetVersions ?? {}) as [Repo, string][]);
  for (const [from, m] of metaByRepo) {
    if (!m.versions[from]?.trim()) push('MISSING_VERSION', `${from} 缺少本仓版本`, { repo: from });
    for (const r of REPOS) {
      const tv = m.targetVersions?.[r]?.trim();
      if (tv) { if (targets.has(r) && targets.get(r) !== tv) push('VERSION_CONFLICT', `${r} 目标版本冲突`, { repo: r }); else targets.set(r, tv); }
      const v = m.versions[r]?.trim();
      if (!v) continue;
      if (PLACEHOLDER_VER.test(baseVer(v)) || ((stage === 'merge' || stage === 'rollout') && !hasTrace(v))) {
        push('INVALID_VERSION', `${from} 记录的 ${r} 版本 "${v}" 无效或缺少 @commit`, { repo: r });
      }
      if (observedVer.has(r) && observedVer.get(r) !== v) push('VERSION_CONFLICT', `跨仓 ${r} 版本冲突 (${observedVer.get(r)} vs ${v})`, { repo: r });
      else observedVer.set(r, v);
    }
  }
  let devEvidenceOnly = false;
  for (const r of expectedRepos) {
    const t = targets.get(r), o = observedVer.get(r);
    if (t && o && baseVer(o) !== t) {
      devEvidenceOnly = true;
      violations.push({ code: 'TARGET_VERSION_MISMATCH', severity: stage === 'merge' || stage === 'rollout' ? 'error' : 'warning', repo: r, message: `${r} 制品 ${o} != 目标 ${t}，仅作开发证据` });
    }
  }

  const casesById = new Map<string, Array<{ repo: Repo; rec: CaseRecord }>>();
  const seenSeed = new Set<string>(), seenNoSeed = new Set<string>(), testOwner = new Map<string, string>(), repoCount = new Map<Repo, number>();
  for (const rec of bundle.cases) {
    if (!['passed', 'failed', 'skipped', 'unimplemented'].includes(rec.status)) push('INVALID_INPUT', '未知执行状态');
    const spec = SPEC_MAP.get(rec.id);
    const repo = rec.repo ?? spec?.repo ?? (expectedRepos.length === 1 ? expectedRepos[0]! : undefined);
    if (repo) repoCount.set(repo, (repoCount.get(repo) ?? 0) + 1);
    if (!spec) { push('UNKNOWN_CASE', `未知编号 ${rec.id}`, { repo, caseId: rec.id }); continue; }
    if (repo && spec.repo !== repo) push('WRONG_REPO', `${rec.id} 归属 ${spec.repo}，不得由 ${repo} 报告`, { repo, caseId: rec.id });
    const owner = repo ?? spec.repo;
    if (!validName(rec.id, rec.testName)) push('INVALID_TEST_NAME', `测试名 "${rec.testName}" 须含 ${rec.id} 与行为描述`, { repo: owner, caseId: rec.id });
    const tKey = `${owner}::${rec.file ?? ''}::${rec.testName.trim()}`;
    if (rec.testName.trim()) {
      const prev = testOwner.get(tKey);
      if (prev && prev !== rec.id) push('DUPLICATE_OWNERSHIP', `测试 "${rec.testName}" 重复归属 ${prev} 与 ${rec.id}`, { repo: owner, caseId: rec.id });
      else testOwner.set(tKey, rec.id);
    }
    const seeds = [...(rec.seed !== undefined ? [rec.seed] : []), ...(rec.seeds ?? [])];
    if (!seeds.length) {
      const k = `${owner}::${rec.id}::${rec.variant}`;
      if (seenNoSeed.has(k)) push('DUPLICATE_EXECUTION', `${rec.id}/${rec.variant} 重复执行`, { repo: owner, caseId: rec.id }); else seenNoSeed.add(k);
    } else {
      for (const s of seeds) {
        if (!Number.isSafeInteger(s) || s < 0) { push('INVALID_SEED', `${rec.id} 非法种子 ${String(s)}`, { repo: owner, caseId: rec.id }); continue; }
        const k = `${owner}::${rec.id}::${rec.variant}::${s}`;
        if (seenSeed.has(k)) push('DUPLICATE_EXECUTION', `${rec.id}/${rec.variant} 重复种子 ${s}`, { repo: owner, caseId: rec.id }); else seenSeed.add(k);
      }
    }
    if (rec.status === 'skipped' || rec.skipped || rec.skipReason?.trim()) push('SKIPPED', `${rec.id}/${rec.variant} 被跳过`, { repo: owner, caseId: rec.id });
    if (rec.retried || rec.attempts !== 1 || (rec.firstAttemptStatus !== undefined && rec.firstAttemptStatus !== rec.status) || (rec.attemptOutcomes && (rec.attemptOutcomes.length !== rec.attempts || rec.attemptOutcomes[0] !== rec.status))) {
      push('RETRIED', `${rec.id}/${rec.variant} 存在首轮失败后重试或轮次矛盾`, { repo: owner, caseId: rec.id });
    }
    if ((rec.assertions !== undefined && rec.assertions <= 0) || (rec.status === 'passed' && rec.assertions === undefined && (stage === 'merge' || stage === 'rollout'))) {
      push('MISSING_ASSERTIONS', `${rec.id}/${rec.variant} 缺少有效断言计数`, { repo: owner, caseId: rec.id });
    }
    if (rec.usedRealSleep || rec.assertionsRelaxed || rec.updatedExpectations) push('FORBIDDEN_SHORTCUT', `${rec.id}/${rec.variant} 命中禁用捷径`, { repo: owner, caseId: rec.id });
    casesById.set(rec.id, [...(casesById.get(rec.id) ?? []), { repo: owner, rec }]);
  }
  for (const r of expectedRepos) if (metaByRepo.has(r) && stage !== 'baseline' && !repoCount.get(r)) push('EMPTY_EXECUTION_SET', `${r} 执行清单为空`, { repo: r });

  const seenDecl = new Set<string>();
  for (const d of bundle.declared) {
    const spec = SPEC_MAP.get(d.id);
    if (seenDecl.has(`${d.repo}:${d.id}`) || !spec || spec.repo !== d.repo) { push('DECLARED_MISMATCH', `${d.repo} 声明重复/越界 ${d.id}`, { repo: d.repo, caseId: d.id }); continue; }
    seenDecl.add(`${d.repo}:${d.id}`);
    const ran = new Set((casesById.get(d.id) ?? []).filter((e) => e.repo === d.repo).map((e) => e.rec.variant));
    for (const v of d.variants ?? []) if (!ran.has(v)) push('MISSING_DECLARED_VARIANT', `${d.id} 缺少已声明变体 "${v}"`, { repo: d.repo, caseId: d.id });
  }
  for (const reg of bundle.regressions) {
    if (!Array.isArray(reg.schedule) || !reg.schedule.length || !String(reg.firstMismatch ?? '').trim() || reg.expected === undefined || reg.actual === undefined || sameVal(reg.expected, reg.actual)) {
      push('INVALID_REPLAY', `回归 ${reg.id} 缺少事件序列/首个失配（不能只记种子）`, { repo: reg.repo, caseId: reg.id });
    }
  }

  const redsById = new Map<string, RedEvidence[]>();
  for (const r of bundle.reds) redsById.set(r.id, [...(redsById.get(r.id) ?? []), r]);
  for (const rec of bundle.cases) if (rec.red) redsById.set(rec.id, [...(redsById.get(rec.id) ?? []), rec.red]);

  const targetSpecs = (capGate ? MANIFEST.filter((s) => capGate.cases.includes(s.id)) : MANIFEST).filter((s) => expectedRepos.includes(s.repo));
  const evalSpecs = stage === 'red' || stage === 'baseline' ? targetSpecs.filter((s) => casesById.has(s.id)) : targetSpecs;
  const byCase: GateResult['byCase'] = {};
  const needSeeds = profile === 'nightly' ? 1000 : 32;

  for (const spec of evalSpecs) {
    const entries = (casesById.get(spec.id) ?? []).filter((e) => e.repo === spec.repo);
    if (!entries.length) {
      push('MISSING_CASE', `${spec.id}（${spec.repo}）缺少执行证据，未实现/未执行一律未通过`, { repo: spec.repo, caseId: spec.id });
      byCase[spec.id] = { repo: spec.repo, status: 'missing', missingVariants: [...spec.variants], missingSeeds: [] };
      continue;
    }
    const covV = new Set<VariantKind>(), covS = new Set<number>();
    let hasUnimpl = false, hasFail = false;
    for (const { rec } of entries) {
      for (const k of rec.variantKinds ?? []) if (VARIANT_SET.has(k)) covV.add(k);
      if (VARIANT_SET.has(rec.variant as VariantKind)) covV.add(rec.variant as VariantKind);
      for (const s of [...(rec.seed !== undefined ? [rec.seed] : []), ...(rec.seeds ?? [])]) if (Number.isSafeInteger(s) && s >= 0) covS.add(s);
      if (rec.status === 'unimplemented') { hasUnimpl = true; push('UNIMPLEMENTED_CASE', `${spec.id} 未实现`, { repo: spec.repo, caseId: spec.id }); }
      else if (stage === 'red' && rec.status === 'passed') push('STAGE_MISMATCH', `红灯阶段 ${spec.id} 不得为 passed`, { repo: spec.repo, caseId: spec.id });
      else if (stage !== 'red' && rec.status === 'failed') { hasFail = true; push('EXECUTION_FAILED', `${spec.id}/${rec.variant} 执行失败`, { repo: spec.repo, caseId: spec.id }); }
    }
    const missingVariants = spec.variants.filter((v) => !covV.has(v));
    if (stage !== 'red' && stage !== 'baseline' && missingVariants.length) push('MISSING_VARIANT', `${spec.id} 缺少必选变体: ${missingVariants.join(', ')}`, { repo: spec.repo, caseId: spec.id });
    const missingSeeds: number[] = [];
    if (stage === 'merge' || stage === 'rollout') {
      for (let s = 0; s < needSeeds; s += 1) if (!covS.has(s)) missingSeeds.push(s);
      if (missingSeeds.length) push('MISSING_SEEDS', `${spec.id} 缺 ${profile} 种子 ${missingSeeds.length} 个`, { repo: spec.repo, caseId: spec.id });
    }
    let validRed = false;
    for (const red of redsById.get(spec.id) ?? []) {
      if (red.failureKind !== 'behavior_mismatch' || NON_BEHAVIOR_RE.test(`${red.error ?? ''} ${String(red.firstMismatch ?? '')}`)) {
        push('NON_BEHAVIOR_RED', `${spec.id} 非行为红灯 (${red.failureKind})`, { repo: spec.repo, caseId: spec.id }); continue;
      }
      const okFields = red.id === spec.id && validName(spec.id, red.testName) && Number.isSafeInteger(red.seed) && red.seed >= 0
        && Array.isArray(red.schedule) && red.schedule.length > 0 && String(red.firstMismatch ?? '').trim() !== ''
        && red.expected !== undefined && red.actual !== undefined && !sameVal(red.expected, red.actual)
        && (red.mode !== 'injected_violation' || Boolean(red.injectedFault?.trim()));
      if (!okFields) { push('INVALID_RED', `${spec.id} 红灯字段不完整或 expected===actual`, { repo: spec.repo, caseId: spec.id }); continue; }
      const green = entries.find(({ rec }) => rec.variant === red.variant && rec.testName === red.testName &&
        (rec.seed === red.seed || rec.seeds?.includes(red.seed) || (!rec.seeds && rec.seed === undefined)))?.rec;
      if (!green || (red.repo && red.repo !== spec.repo) || (red.inputDigest && red.inputDigest !== green.inputDigest) ||
          (red.assertionDigest && red.assertionDigest !== green.assertionDigest)) {
        push('RED_GREEN_MISMATCH', `${spec.id} 红绿输入/断言摘要或种子不一致`, { repo: spec.repo, caseId: spec.id }); continue;
      }
      validRed = true;
    }
    if ((stage === 'red' || stage === 'green' || stage === 'merge' || stage === 'rollout') && !validRed && !hasUnimpl && !violations.some((v) => v.caseId === spec.id && /RED/.test(v.code))) {
      push('MISSING_RED', `${spec.id} 缺少行为红灯证据`, { repo: spec.repo, caseId: spec.id });
    }
    const caseErr = violations.some((v) => v.caseId === spec.id && v.severity === 'error');
    byCase[spec.id] = { repo: spec.repo, status: hasUnimpl ? 'unimplemented' : caseErr || hasFail ? 'failed' : stage === 'red' ? 'red_verified' : 'passed', missingVariants, missingSeeds: missingSeeds.slice(0, 10) };
  }

  if (capGate?.needDisabledOrLegacy && stage !== 'red' && stage !== 'baseline') {
    const okDis = evalSpecs.some((s) => byCase[s.id]?.status === 'passed' && (casesById.get(s.id) ?? []).some((e) =>
      e.repo === s.repo && (e.rec.variant === 'capability_disabled' || e.rec.variant === 'legacy_peer' || e.rec.variantKinds?.includes('capability_disabled') || e.rec.variantKinds?.includes('legacy_peer'))));
    if (!okDis) push('MISSING_CAPABILITY_DISABLED', `能力门禁 "${options.capability}" 缺少通过的 capability_disabled/legacy_peer 测试`);
  }

  const errors = violations.filter((v) => v.severity === 'error').length;
  const warnings = violations.filter((v) => v.severity === 'warning').length;
  const vals = Object.values(byCase);
  return {
    ok: errors === 0, admissible: errors === 0 && !syntheticDetected && !devEvidenceOnly, devEvidenceOnly, syntheticDetected,
    mode, stage, profile, capability: options.capability,
    summary: {
      expectedRepos, presentRepos: [...metaByRepo.keys()], expectedCases: evalSpecs.length,
      passed: vals.filter((c) => c.status === 'passed' || c.status === 'red_verified').length,
      failed: vals.filter((c) => c.status === 'failed').length,
      missing: vals.filter((c) => c.status === 'missing').length,
      unimplemented: vals.filter((c) => c.status === 'unimplemented').length,
      errors, warnings,
    },
    byCase, violations,
  };
}
