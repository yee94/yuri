import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GpuInfo, MachineKind, MachineProfile } from './fleet-types.ts';

export const MACHINE_PROFILE_TTL_MS = 5 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 3000;
const TOOL_TIMEOUT_MS = 1500;
const PROBED_TOOLS = ['git', 'docker', 'bun', 'node', 'python3', 'cargo', 'xcodebuild', 'nvidia-smi'] as const;

export interface SelfOverlay {
  readonly selfTags?: readonly string[];
  readonly selfDescription?: string;
}

export interface MachineProbeOptions extends SelfOverlay {
  readonly force?: boolean;
}

/** Process, filesystem and OS access used by the probe. Replaceable so the probe can be tested deterministically. */
export interface MachineProbeRuntime {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly hostname: () => string;
  readonly release: () => string;
  readonly cpuCores: () => number;
  readonly totalMemoryBytes: () => number;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => number;
  /** Resolves stdout, or null on any failure (missing binary, non-zero exit, timeout). Never rejects. */
  readonly exec: (command: string, args: readonly string[], timeoutMs: number) => Promise<string | null>;
  readonly readFile: (filePath: string) => Promise<string | null>;
  readonly exists: (filePath: string) => boolean;
}

export interface MachineProfileProvider {
  /** Returns the cached profile (possibly stale) or a synchronous baseline, refreshing in the background when needed. */
  readonly getCached: (overlay?: SelfOverlay) => MachineProfile;
  /** Deep probe with a 5 minute cache and single-flight; `force` bypasses the cache. Never rejects. */
  readonly probe: (force?: boolean, overlay?: SelfOverlay) => Promise<MachineProfile>;
}

export interface MachineProfileProviderOptions {
  readonly runtime?: Partial<MachineProbeRuntime>;
  readonly ttlMs?: number;
}

const extraPathDirs = (platform: NodeJS.Platform): string[] =>
  platform === 'win32'
    ? []
    : [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
        path.join(os.homedir(), '.bun', 'bin'),
        path.join(os.homedir(), '.cargo', 'bin'),
        path.join(os.homedir(), '.local', 'bin'),
      ];

const defaultRuntime = (): MachineProbeRuntime => ({
  platform: process.platform,
  arch: os.arch(),
  hostname: () => os.hostname(),
  release: () => os.release(),
  cpuCores: () => os.cpus().length,
  totalMemoryBytes: () => os.totalmem(),
  env: process.env,
  now: () => Date.now(),
  exec: (command, args, timeoutMs) =>
    new Promise((resolve) => {
      try {
        const delimiter = process.platform === 'win32' ? ';' : ':';
        const pathValue = [process.env.PATH ?? '', ...extraPathDirs(process.platform)].filter(Boolean).join(delimiter);
        execFile(
          command,
          [...args],
          { timeout: Math.min(timeoutMs, COMMAND_TIMEOUT_MS), windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PATH: pathValue } },
          (error, stdout) => resolve(error ? null : String(stdout)),
        );
      } catch {
        resolve(null);
      }
    }),
  readFile: async (filePath) => {
    try {
      return await fs.promises.readFile(filePath, 'utf8');
    } catch {
      return null;
    }
  },
  exists: (filePath) => {
    try {
      return fs.existsSync(filePath);
    } catch {
      return false;
    }
  },
});

const gigabytes = (bytes: number) => Math.round(bytes / 1024 ** 3);

const hasDisplay = (env: NodeJS.ProcessEnv) => Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);

function coarseKind(rt: MachineProbeRuntime): MachineKind {
  switch (rt.platform) {
    case 'darwin':
      return /macbook/i.test(rt.hostname()) ? 'macbook' : 'mac-desktop';
    case 'win32':
      return 'windows';
    case 'linux':
      if (rt.exists('/.dockerenv') || rt.exists('/run/.containerenv')) return 'container';
      return hasDisplay(rt.env) ? 'linux-desktop' : 'linux-server';
    default:
      return 'unknown';
  }
}

function baseline(rt: MachineProbeRuntime): MachineProfile {
  return {
    os: rt.platform,
    osVersion: rt.release(),
    arch: rt.arch,
    hostname: rt.hostname(),
    kind: coarseKind(rt),
    cpuCores: rt.cpuCores(),
    memoryGB: gigabytes(rt.totalMemoryBytes()),
    probedAt: rt.now(),
  };
}

/** Synchronous, spawn-free profile for first responses before the deep probe completes. */
export function getFastLocalMachineProfile(runtime: Partial<MachineProbeRuntime> = {}): MachineProfile {
  return baseline({ ...defaultRuntime(), ...runtime });
}

const attempt = async <T>(work: () => Promise<T | undefined>): Promise<T | undefined> => {
  try {
    return await work();
  } catch {
    return undefined;
  }
};

async function probeOsVersion(rt: MachineProbeRuntime): Promise<string | undefined> {
  if (rt.platform === 'darwin') {
    const out = await rt.exec('sw_vers', ['-productVersion'], TOOL_TIMEOUT_MS);
    return out?.trim() || undefined;
  }
  if (rt.platform === 'linux') {
    const content = await rt.readFile('/etc/os-release');
    const match = content?.match(/^PRETTY_NAME=(.*)$/m);
    const value = match?.[1]?.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    return value || undefined;
  }
  return undefined;
}

async function probeKind(rt: MachineProbeRuntime): Promise<MachineKind | undefined> {
  if (rt.platform === 'darwin') {
    const model = (await rt.exec('sysctl', ['-n', 'hw.model'], TOOL_TIMEOUT_MS))?.trim();
    if (!model) return undefined;
    if (/macbook/i.test(model)) return 'macbook';
    // Modern Apple Silicon MacBooks report `Mac14,x` / `Mac15,x` / `Mac16,x`; detect internal battery to distinguish laptops.
    const batt = await rt.exec('pmset', ['-g', 'batt'], TOOL_TIMEOUT_MS);
    if (batt && /InternalBattery/i.test(batt)) return 'macbook';
    return 'mac-desktop';
  }
  if (rt.platform === 'linux') {
    if (rt.exists('/.dockerenv') || rt.exists('/run/.containerenv')) return 'container';
    const cgroup = await rt.readFile('/proc/1/cgroup');
    if (cgroup && /docker|kubepods|containerd|libpod|lxc/i.test(cgroup)) return 'container';
    return hasDisplay(rt.env) ? 'linux-desktop' : 'linux-server';
  }
  if (rt.platform === 'win32') return 'windows';
  return undefined;
}

function parseNvidiaSmi(output: string): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const comma = trimmed.lastIndexOf(',');
    const name = (comma === -1 ? trimmed : trimmed.slice(0, comma)).trim();
    const memoryMB = comma === -1 ? Number.NaN : Number(trimmed.slice(comma + 1).trim());
    if (!name) continue;
    gpus.push({ name, ...(Number.isFinite(memoryMB) && memoryMB > 0 ? { memoryGB: Math.round(memoryMB / 1024) } : {}) });
  }
  return gpus;
}

function parseSystemProfiler(output: string): GpuInfo[] {
  const parsed = JSON.parse(output) as { SPDisplaysDataType?: Array<Record<string, unknown>> };
  const gpus: GpuInfo[] = [];
  for (const entry of parsed.SPDisplaysDataType ?? []) {
    const name = String(entry.sppci_model ?? entry._name ?? '').trim();
    if (!name) continue;
    const vram = String(entry.spdisplays_vram ?? entry.spdisplays_vram_shared ?? '');
    const match = vram.match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
    const memoryGB = match ? Math.round(Number(match[1]) / (match[2]!.toUpperCase() === 'MB' ? 1024 : 1)) : 0;
    gpus.push({ name, ...(memoryGB > 0 ? { memoryGB } : {}) });
  }
  return gpus;
}

async function probeGpus(rt: MachineProbeRuntime): Promise<GpuInfo[] | undefined> {
  if (rt.platform === 'darwin') {
    const out = await rt.exec('system_profiler', ['SPDisplaysDataType', '-json'], COMMAND_TIMEOUT_MS);
    const fromProfiler = out ? await attempt(async () => parseSystemProfiler(out)) : undefined;
    if (fromProfiler?.length) return fromProfiler;
    if (rt.arch === 'arm64') {
      const brand = (await rt.exec('sysctl', ['-n', 'machdep.cpu.brand_string'], TOOL_TIMEOUT_MS))?.trim();
      if (brand) return [{ name: brand }];
    }
    return undefined;
  }
  if (rt.platform === 'linux' || rt.platform === 'win32') {
    const out = await rt.exec('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], COMMAND_TIMEOUT_MS);
    const gpus = out ? parseNvidiaSmi(out) : [];
    return gpus.length ? gpus : undefined;
  }
  return undefined;
}

async function probeTools(rt: MachineProbeRuntime): Promise<string[]> {
  const found = await Promise.all(
    PROBED_TOOLS.map(async (tool) => {
      const out =
        rt.platform === 'win32'
          ? await rt.exec('where', [tool], TOOL_TIMEOUT_MS)
          : await rt.exec('sh', ['-c', `command -v ${tool}`], TOOL_TIMEOUT_MS);
      return out?.trim() ? tool : null;
    }),
  );
  return found.filter((tool): tool is (typeof PROBED_TOOLS)[number] => tool !== null);
}

async function deepProbe(rt: MachineProbeRuntime): Promise<MachineProfile> {
  const base = baseline(rt);
  const [osVersion, kind, gpus, tools] = await Promise.all([
    attempt(() => probeOsVersion(rt)),
    attempt(() => probeKind(rt)),
    attempt(() => probeGpus(rt)),
    attempt(() => probeTools(rt)),
  ]);
  return {
    ...base,
    ...(osVersion ? { osVersion } : {}),
    ...(kind ? { kind } : {}),
    ...(gpus?.length ? { gpus } : {}),
    ...(tools?.length ? { tools } : {}),
    probedAt: rt.now(),
  };
}

const withOverlay = (profile: MachineProfile, overlay?: SelfOverlay): MachineProfile => {
  const selfTags = overlay?.selfTags?.length ? [...overlay.selfTags] : undefined;
  const selfDescription = overlay?.selfDescription?.trim() || undefined;
  if (!selfTags && !selfDescription) return profile;
  return { ...profile, ...(selfTags ? { selfTags } : {}), ...(selfDescription ? { selfDescription } : {}) };
};

export function createMachineProfileProvider(options: MachineProfileProviderOptions = {}): MachineProfileProvider {
  const rt: MachineProbeRuntime = { ...defaultRuntime(), ...options.runtime };
  const ttlMs = options.ttlMs ?? MACHINE_PROFILE_TTL_MS;
  let cached: MachineProfile | null = null;
  let inflight: Promise<MachineProfile> | null = null;

  const fresh = () => cached !== null && rt.now() - cached.probedAt < ttlMs;

  const run = (): Promise<MachineProfile> => {
    if (inflight) return inflight;
    const flight = deepProbe(rt)
      .catch(() => baseline(rt))
      .then((profile) => {
        cached = profile;
        return profile;
      })
      .finally(() => {
        if (inflight === flight) inflight = null;
      });
    inflight = flight;
    return flight;
  };

  return {
    getCached: (overlay) => {
      if (!fresh()) void run();
      return withOverlay(cached ?? baseline(rt), overlay);
    },
    probe: async (force = false, overlay) => {
      if (!force && cached && fresh()) return withOverlay(cached, overlay);
      return withOverlay(await run(), overlay);
    },
  };
}

const defaultProvider = createMachineProfileProvider();

export function probeLocalMachineProfile(
  options: { force?: boolean; selfTags?: readonly string[]; selfDescription?: string } = {},
): Promise<MachineProfile> {
  return defaultProvider.probe(options.force ?? false, { selfTags: options.selfTags, selfDescription: options.selfDescription });
}
