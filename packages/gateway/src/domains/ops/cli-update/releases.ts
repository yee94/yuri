const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;

type Channel = 'stable' | 'beta';
type FetchImpl = typeof fetch;

export interface CliRelease {
  readonly version: string;
  readonly kind: 'cli-package';
  readonly releaseNotes: string | null;
  readonly rollback: boolean;
  readonly integrity: string;
  readonly restartRequired: true;
}

export function releaseParts(version: unknown): number[] | null {
  const match = typeof version === 'string' ? VERSION.exec(version) : null;
  return match
    ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])]
    : null;
}

export function compareReleaseVersions(a: string, b: string): number {
  const left = releaseParts(a);
  const right = releaseParts(b);
  if (!left || !right) throw new Error('Invalid release version');
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return left[i]! > right[i]! ? 1 : -1;
  }
  return 0;
}

const releaseBase = (env: NodeJS.ProcessEnv) =>
  env.YURI_RELEASE_BASE_URL || 'https://github.com/yee94/yuri/releases';

/** Self-contained Linux archives are published beside the npm package under the same tag. */
export async function fetchPortableChecksum(
  version: string,
  arch: string = process.arch,
  fetchImpl: FetchImpl = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const base = releaseBase(env);
  if (!base.startsWith('https://')) throw new Error('Release downloads require HTTPS');
  const name = `yuri-${version}-linux-${arch}.tar.gz`;
  const response = await fetchImpl(`${base}/download/v${version}/${name}.sha256`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error('Unable to read the self-contained release checksum');
  const digest = (await response.text()).trim().split(/\s+/)[0] ?? '';
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid release checksum');
  return digest;
}

async function selectRegistryRelease(channel: Channel, currentVersion: string, fetchImpl: FetchImpl) {
  const response = await fetchImpl('https://registry.npmjs.org/@yuriai/web', {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Unable to check the Yuri package registry');
  const registry = (await response.json()) as {
    'dist-tags'?: Record<string, string>;
    versions?: Record<string, { version?: string; dist?: { integrity?: string } }>;
  };
  const tags = registry['dist-tags'] ?? {};
  const candidates = (channel === 'beta' ? [tags.latest, tags.beta] : [tags.latest])
    .filter((v): v is string => Boolean(releaseParts(v)) && (channel === 'beta' || !v!.includes('-')))
    .sort(compareReleaseVersions);
  const version = candidates.at(-1);
  const metadata = version ? registry.versions?.[version] : undefined;
  if (!version || metadata?.version !== version || !metadata.dist?.integrity) {
    throw new Error('No installable release in this channel');
  }
  const rollback = channel === 'stable' && currentVersion.includes('-') && compareReleaseVersions(version, currentVersion) < 0;
  if (!rollback && compareReleaseVersions(version, currentVersion) <= 0) return null;
  return { version, integrity: metadata.dist.integrity, rollback };
}

async function releaseWithNotes(version: string, rollback: boolean, integrity: string, fetchImpl: FetchImpl): Promise<CliRelease> {
  let releaseNotes: string | null = null;
  try {
    const notes = await fetchImpl(`https://api.github.com/repos/yee94/yuri/releases/tags/v${version}`, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(5_000),
    });
    if (notes.ok) {
      const body = ((await notes.json()) as { body?: unknown }).body;
      releaseNotes = typeof body === 'string' ? body : null;
    }
  } catch {
    // Release notes are optional; registry failure is not.
  }
  return { version, kind: 'cli-package', releaseNotes, rollback, integrity, restartRequired: true };
}

export async function discoverPortableRelease(
  channel: Channel,
  currentVersion: string,
  fetchImpl: FetchImpl = fetch,
  arch: string = process.arch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CliRelease | null> {
  const selected = await selectRegistryRelease(channel, currentVersion, fetchImpl);
  if (!selected) return null;
  const integrity = await fetchPortableChecksum(selected.version, arch, fetchImpl, env);
  return releaseWithNotes(selected.version, selected.rollback, integrity, fetchImpl);
}

export async function discoverCliRelease(
  channel: Channel,
  currentVersion: string,
  fetchImpl: FetchImpl = fetch,
): Promise<CliRelease | null> {
  const selected = await selectRegistryRelease(channel, currentVersion, fetchImpl);
  if (!selected) return null;
  return releaseWithNotes(selected.version, selected.rollback, selected.integrity, fetchImpl);
}
