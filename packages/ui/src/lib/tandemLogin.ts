/** The link selects a trusted issuer, never a directory URL or a connection target. */
export type TandemLogin = Readonly<{ issuerId: string; ticket: string }>;

/** A device requests admission with these public coordinates. No recovery key or app grant travels with it. */
export type TandemEnrollment = Readonly<{ directoryUrl: string; issuerId: string; accountId: string; networkId: string }>;

export function tandemDirectoryInput(raw: string): string | null {
  const match = /^(https:\/\/[a-z0-9.-]+(?::\d{1,5})?|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?)(?:\/profile\.json|\/)?$/i.exec(raw.trim());
  return match && match[1].length < 1024 ? match[1].toLowerCase() : null;
}

export function parseTandemEnrollment(raw: string): TandemEnrollment | null {
  const parts = raw.trim().split(/\s+/);
  if (parts.length !== 4) return null;
  const [url, issuerId, accountId, networkId] = parts;
  const directoryUrl = tandemDirectoryInput(url);
  if (!directoryUrl || !/^[a-f0-9]{64}$/.test(issuerId) || !/^[a-zA-Z0-9_-]{1,64}$/.test(accountId) || !/^net-[a-f0-9]{32}$/.test(networkId)) return null;
  return { directoryUrl, issuerId, accountId, networkId };
}

export function formatTandemEnrollment(input: TandemEnrollment): string {
  const line = `${input.directoryUrl} ${input.issuerId} ${input.accountId} ${input.networkId}`;
  if (!parseTandemEnrollment(line)) throw new Error('Invalid enrollment');
  return line;
}

const prefix = 'yuri://login?';
const fields = /^(?:issuer=([0-9a-f]{64})&ticket=([0-9a-f]{64})|ticket=([0-9a-f]{64})&issuer=([0-9a-f]{64}))$/;

export function parseTandemLogin(raw: string): TandemLogin | null {
  if (typeof raw !== 'string' || raw.length !== prefix.length + 143 || !raw.startsWith(prefix)) return null;
  const match = fields.exec(raw.slice(prefix.length));
  return match ? { issuerId: match[1] ?? match[4], ticket: match[2] ?? match[3] } : null;
}

export function formatTandemLogin({ issuerId, ticket }: TandemLogin): string {
  const link = `${prefix}issuer=${issuerId}&ticket=${ticket}`;
  const parsed = parseTandemLogin(link);
  if (!parsed || parsed.issuerId !== issuerId || parsed.ticket !== ticket) throw new Error('Invalid Tandem login');
  return link;
}
