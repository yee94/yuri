import fs from 'node:fs';
import path from 'node:path';
import { SwarmNetworkError } from './errors.ts';
import { validateDirectoryUrl, validateIssuerId } from './profile.ts';

export const trialDirectory = 'https://tandem.useyuri.top';

function invalid(): never {
  throw new SwarmNetworkError({ code: 'invalid_profile', message: 'Invalid Tandem directory or issuer' });
}

export function enrollmentUrl(input: unknown) {
  if (typeof input !== 'string' || input.length > 1024 || /[?#\\\s@]/.test(input)) invalid();
  const url = validateDirectoryUrl(input);
  if (!url.ok) invalid();
  const parsed = new URL(url.value);
  if (parsed.pathname !== '/' && parsed.pathname !== '/profile.json') invalid();
  return parsed.origin;
}

// Only explicit enrollment can pin a service. Normal login tickets never carry a URL.
export async function discoverDirectory(directoryUrl: string, expected?: string) {
  const res = await fetch(`${directoryUrl}/v1/issuer`, { redirect: 'error', signal: AbortSignal.timeout(8000) })
    .catch(() => null);
  if (!res?.ok) throw new SwarmNetworkError({ code: 'unavailable', message: 'Tandem directory is unavailable' });
  const info = await res.json().catch(() => null);
  if (info?.ok !== true || typeof info.issuerId !== 'string' || !validateIssuerId(info.issuerId).ok ||
      (expected !== undefined && expected !== info.issuerId)) invalid();
  return { directoryUrl, issuerId: info.issuerId as string };
}

type Pin = { directoryUrl: string; issuerId: string };

export function pinDirectory(dataDir: string, profile: Pin, previous?: Pin & { enrolled?: true }) {
  const dir = path.join(dataDir, 'tandem-deployment');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) invalid();
  const file = path.join(dir, 'profile.json');
  const data = JSON.stringify({ ...profile, enrolled: true });
  function replace(expected: string, next: string) {
    const temp = path.join(dir, `${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
      if (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== expected) invalid();
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  const old = previous && JSON.stringify(previous);
  if (old) replace(old, data);
  else fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  return () => {
    if (old) replace(data, old);
    else if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === data) fs.unlinkSync(file);
  };
}
