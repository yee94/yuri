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
const changelogUrl = (tag: string) => `https://raw.githubusercontent.com/yee94/yuri/${tag}/CHANGELOG.md`;
const RELEASE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;
const HEADING = /^## \[([^\]\n]+)\][^\n]*$/gm;
const MAX_NOTES = 16_384, REQUEST_TIMEOUT = 8_000, CHANGELOG_CACHE = 2;

const releaseParts = (v: string) => { const m = v.trim().match(RELEASE); return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? Infinity : Number(m[4])] : null; };
const releaseVersion = (v: string) => releaseParts(v) ? v.trim().replace(/^v/, '') : null;
export function compareRelease(left: string, right: string) {
  const a = releaseParts(left), b = releaseParts(right);
  if (!a || !b) throw new Error('release_version_invalid');
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}

/** Same channel rule as the Host: stable reads `latest`, beta the newer of `latest` and `beta`. Only newer releases are offered. */
export function selectPublicRelease(tags: unknown, channel: ReleaseChannel, current: string): string | null {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw new Error('release_tags_invalid');
  const row = tags as Record<string, unknown>;
  const latest = (channel === 'beta' ? [row.latest, row.beta] : [row.latest])
    .flatMap(v => typeof v === 'string' && releaseVersion(v) ? [releaseVersion(v)!] : [])
    .filter(v => channel === 'beta' || !v.includes('-'))
    .sort(compareRelease).at(-1);
  if (!latest) throw new Error('release_tags_invalid');
  return compareRelease(latest, current) > 0 ? latest : null;
}

/** Whole CHANGELOG sections in (from, to]; stable keeps stable sections because they summarize their betas. */
export function changelogBetween(markdown: string, from: string, to: string, channel: ReleaseChannel): string | null {
  const headings = [...markdown.matchAll(HEADING)], sections: string[] = [];
  let length = 0;
  for (const [index, heading] of headings.entries()) {
    const v = heading[1];
    if (!releaseParts(v) || (channel === 'stable' && v.includes('-')) || compareRelease(v, from) <= 0 || compareRelease(v, to) > 0) continue;
    const section = markdown.slice(heading.index, headings[index + 1]?.index ?? markdown.length).trim();
    if (sections.length && length + section.length + 2 > MAX_NOTES) break;
    sections.push(section.slice(0, MAX_NOTES)); length += section.length + 2;
  }
  return sections.length ? sections.join('\n\n') : null;
}

const request = async (url: string, accept: string, fetcher: ReleaseFetch) => {
  const res = await fetcher(url, { headers: { Accept: accept }, signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
  if (!res.ok) throw new Error('release_metadata_unavailable');
  return res;
};

/** Tag-pinned CHANGELOG text is immutable; keep a small single-flight cache and drop failed reads. */
const changelogs = new Map<string, Promise<string>>();
function readChangelog(tag: string, fetcher: ReleaseFetch) {
  const cached = changelogs.get(tag);
  if (cached) return cached;
  const pending = request(changelogUrl(tag), 'text/markdown, text/plain', fetcher).then(r => r.text());
  changelogs.set(tag, pending);
  pending.catch(() => { if (changelogs.get(tag) === pending) changelogs.delete(tag); });
  while (changelogs.size > CHANGELOG_CACHE) changelogs.delete(changelogs.keys().next().value!);
  return pending;
}

async function readReleaseNotesRange(from: string, to: string, channel: ReleaseChannel, fetcher: ReleaseFetch, packageUpdate: boolean): Promise<string | null> {
  const current = releaseVersion(from), target = releaseVersion(to);
  if (!current || !target || compareRelease(target, current) <= 0) return null;

  const fullTag = `v${target}`;
  const markdown = await readChangelog(fullTag, fetcher).catch(error => {
    if (!packageUpdate) throw error;
    const targetChannel = target.includes('-beta.') ? 'beta' : 'stable';
    return readChangelog(`refs/tags/nsh-${targetChannel}/${fullTag}`, fetcher);
  });
  return changelogBetween(markdown, current, target, channel);
}

export function readReleaseNotes(from: string, to: string, channel: ReleaseChannel, fetcher: ReleaseFetch = fetch): Promise<string | null> {
  return readReleaseNotesRange(from, to, channel, fetcher, false);
}

export function readPackageReleaseNotes(from: string, to: string, channel: ReleaseChannel, fetcher: ReleaseFetch = fetch): Promise<string | null> {
  return readReleaseNotesRange(from, to, channel, fetcher, true);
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
