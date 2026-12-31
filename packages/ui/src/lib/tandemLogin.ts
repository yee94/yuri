/** The link selects a trusted issuer, never a directory URL or a connection target. */
export type TandemLogin = Readonly<{ issuerId: string; ticket: string }>;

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
