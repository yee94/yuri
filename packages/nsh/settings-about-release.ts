/**
 * Display-only public release metadata for the About update sheets. It never
 * produces an update plan: Host execution still requires the serving Host's
 * validated plan, and client packages still come from the signed NSH manifest.
 * Target selection mirrors the Host's npm dist-tag choice; notes are the
 * CHANGELOG sections after the running version through the target.
 */
export type ReleaseChannel = 'stable' | 'beta';
export type PublicRelease = { version: string; notes: string | null };
type ReleaseResponse = { ok: boolean; json(): Promise<unknown>; text(): Promise<string> };
export type ReleaseFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<ReleaseResponse>;

const DIST_TAGS_URL = 'https://registry.npmjs.org/-/package/@yuriai/web/dist-tags';
const changelogUrl = (version: string) => `https://raw.githubusercontent.com/yee94/yuri/v${version}/CHANGELOG.md`;
const RELEASE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;
const HEADING = /^## \[([^\]\n]+)\][^\n]*$/gm;
const MAX_NOTES = 16_384;
const REQUEST_TIMEOUT = 8_000;
const CHANGELOG_CACHE = 2;

function releaseParts(version: string) {
  const match = version.trim().match(RELEASE);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])] : null;
}
const releaseVersion = (version: string) => releaseParts(version) ? version.trim().replace(/^v/, '') : null;
function compareRelease(left: string, right: string) {
  const a = releaseParts(left), b = releaseParts(right);
  if (!a || !b) throw new Error('release_version_invalid');
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  return 0;
}

/** Same channel rule as the Host: stable reads `latest`, beta the newer of `latest` and `beta`. Only newer releases are offered. */
export function selectPublicRelease(tags: unknown, channel: ReleaseChannel, current: string): string | null {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw new Error('release_tags_invalid');
  const row = tags as Record<string, unknown>;
  const latest = (channel === 'beta' ? [row.latest, row.beta] : [row.latest])
    .flatMap(value => typeof value === 'string' && releaseVersion(value) ? [releaseVersion(value)!] : [])
    .filter(value => channel === 'beta' || !value.includes('-'))
    .sort(compareRelease).at(-1);
  if (!latest) throw new Error('release_tags_invalid');
  return compareRelease(latest, current) > 0 ? latest : null;
}

/** Whole CHANGELOG sections in (from, to]; stable keeps stable sections because they summarize their betas. */
export function changelogBetween(markdown: string, from: string, to: string, channel: ReleaseChannel): string | null {
  const headings = [...markdown.matchAll(HEADING)];
  const sections: string[] = [];
  let length = 0;
  for (const [index, heading] of headings.entries()) {
    const version = heading[1];
    if (!releaseParts(version) || (channel === 'stable' && version.includes('-'))) continue;
    if (compareRelease(version, from) <= 0 || compareRelease(version, to) > 0) continue;
    const section = markdown.slice(heading.index, headings[index + 1]?.index ?? markdown.length).trim();
    if (sections.length && length + section.length + 2 > MAX_NOTES) break;
    sections.push(section.slice(0, MAX_NOTES));
    length += section.length + 2;
  }
  return sections.length ? sections.join('\n\n') : null;
}

async function request(url: string, accept: string, fetcher: ReleaseFetch) {
  const response = await fetcher(url, { headers: { Accept: accept }, signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
  if (!response.ok) throw new Error('release_metadata_unavailable');
  return response;
}

/** Tag-pinned CHANGELOG text is immutable; keep a small single-flight cache and drop failed reads. */
const changelogs = new Map<string, Promise<string>>();
function readChangelog(version: string, fetcher: ReleaseFetch) {
  const cached = changelogs.get(version);
  if (cached) return cached;
  const pending = request(changelogUrl(version), 'text/markdown, text/plain', fetcher).then(response => response.text());
  changelogs.set(version, pending);
  pending.catch(() => { if (changelogs.get(version) === pending) changelogs.delete(version); });
  while (changelogs.size > CHANGELOG_CACHE) changelogs.delete(changelogs.keys().next().value!);
  return pending;
}

export async function readReleaseNotes(from: string, to: string, channel: ReleaseChannel, fetcher: ReleaseFetch = fetch): Promise<string | null> {
  const current = releaseVersion(from), target = releaseVersion(to);
  if (!current || !target || compareRelease(target, current) <= 0) return null;
  return changelogBetween(await readChangelog(target, fetcher), current, target, channel);
}

/** Registry failure rejects; notes stay optional, as in the Host's own release discovery. */
export async function discoverPublicRelease(current: string, channel: ReleaseChannel, fetcher: ReleaseFetch = fetch): Promise<PublicRelease | null> {
  const running = releaseVersion(current);
  if (!running) throw new Error('release_version_invalid');
  const version = selectPublicRelease(await (await request(DIST_TAGS_URL, 'application/json', fetcher)).json(), channel, running);
  if (!version) return null;
  let notes: string | null = null;
  try { notes = await readReleaseNotes(running, version, channel, fetcher); } catch { /* Release notes are optional. */ }
  return { version, notes };
}
