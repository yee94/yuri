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

// Only an explicit first enrollment can pin a service. Normal login tickets never carry a URL.
export async function discoverDirectory(directoryUrl: string, expected?: string) {
  const res = await fetch(`${directoryUrl}/v1/issuer`, { redirect: 'error', signal: AbortSignal.timeout(8000) })
    .catch(() => null);
  if (!res?.ok) throw new SwarmNetworkError({ code: 'unavailable', message: 'Tandem directory is unavailable' });
  const info = await res.json().catch(() => null);
  if (info?.ok !== true || typeof info.issuerId !== 'string' || !validateIssuerId(info.issuerId).ok ||
      (expected !== undefined && expected !== info.issuerId)) invalid();
  return { directoryUrl, issuerId: info.issuerId as string };
}

export function pinDirectory(dataDir: string, profile: { directoryUrl: string; issuerId: string }) {
  const dir = path.join(dataDir, 'tandem-deployment');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) invalid();
  const file = path.join(dir, 'profile.json');
  const data = JSON.stringify(profile);
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  return () => {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === data) fs.unlinkSync(file);
  };
}
