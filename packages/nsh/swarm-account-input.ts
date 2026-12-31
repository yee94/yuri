type Account = { accountId: string; networkId: string };

function fields({ accountId, networkId }: Account) {
  return `${encodeURIComponent(accountId)}:${encodeURIComponent(networkId)}`;
}

export function formatSwarmRecovery(account: Account & { membershipEpoch: number; accountRecoveryKey: string }) {
  return `YR1:${fields(account)}:${account.membershipEpoch}:${account.accountRecoveryKey}`;
}

function identity(parts: string[]) {
  try {
    const accountId = decodeURIComponent(parts[1] ?? '');
    const networkId = decodeURIComponent(parts[2] ?? '');
    if (!accountId.trim() || !networkId.trim() || /[\x00-\x1f\x7f]/.test(accountId + networkId)) return null;
    const account = { accountId, networkId };
    return fields(account) === `${parts[1]}:${parts[2]}` ? account : null;
  } catch {
    return null;
  }
}

export function parseSwarmRecovery(value: string) {
  const parts = value.trim().split(':');
  if (parts.length !== 5 || parts[0] !== 'YR1') return null;
  const account = identity(parts);
  const accountRecoveryKey = parts[4] ?? '';
  const expectedEpoch = Number(parts[3]);
  if (!account || !/^[a-f0-9]{64}$/i.test(accountRecoveryKey) || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1 || String(expectedEpoch) !== parts[3]) return null;
  return { ...account, accountRecoveryKey, expectedEpoch };
}

// Tandem v0.6 only reports stale_membership after checking the backup and before
// applying recovery. Older backups predate device approvals. Never repeat a
// request with an unknown outcome or retry against a different directory.
export async function recoverSwarmAccount<T>(epoch: number, submit: (epoch: number) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await submit(epoch);
    } catch (error) {
      if (attempt >= 32 || !error || typeof error !== 'object' || !('code' in error) || error.code !== 'stale_membership') throw error;
      const latest = 'latestEpoch' in error ? error.latestEpoch : undefined;
      epoch = typeof latest === 'number' && Number.isSafeInteger(latest) && latest > epoch ? latest : epoch + 1;
    }
  }
}
