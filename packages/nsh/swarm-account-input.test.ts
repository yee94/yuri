import { formatTandemLogin, parseTandemLogin } from '../ui/src/lib/tandemLogin';
import { expect, it } from 'vitest';
import { formatSwarmRecovery, parseSwarmRecovery, recoverSwarmAccount } from './swarm-account-input';

const identity = { accountId: '工作室 + A:/%', networkId: 'net-a' };
const backup = { ...identity, accountRecoveryKey: 'ab'.repeat(32), membershipEpoch: 1 };

it('keeps invitations separate from private backups even when passed a full identity', () => {
  const login = { issuerId: 'a'.repeat(64), ticket: 'b'.repeat(64) };
  const invite = formatTandemLogin(login);
  const recovery = formatSwarmRecovery(backup);
  expect(invite).not.toContain(backup.accountRecoveryKey);
  expect(parseTandemLogin(invite)).toEqual(login);
  expect(parseSwarmRecovery(recovery)).toEqual({ ...identity, accountRecoveryKey: backup.accountRecoveryKey, expectedEpoch: 1 });
  expect(parseTandemLogin(recovery)).toBeNull();
  expect(parseSwarmRecovery(invite)).toBeNull();
  for (const value of ['', invite + '?issuerId=x', invite + ':extra', invite + '%', recovery.slice(0, -1), recovery.replace(':1:', ':0:'), recovery.replace(':1:', ':Infinity:')]) {
    expect(parseTandemLogin(value)).toBeNull();
    expect(parseSwarmRecovery(value)).toBeNull();
  }
});

it('uses an authoritative revision if provided and bounds conflicts from a broken directory', async () => {
  const attempts: number[] = [];
  await expect(recoverSwarmAccount(1, async epoch => {
    attempts.push(epoch);
    if (epoch === 1) throw { code: 'stale_membership', latestEpoch: 100 };
    return epoch;
  })).resolves.toBe(100);
  expect(attempts).toEqual([1, 100]);
  let count = 0;
  await expect(recoverSwarmAccount(1, async () => {
    count++;
    throw { code: 'stale_membership' };
  })).rejects.toMatchObject({ code: 'stale_membership' });
  expect(count).toBe(33);
});

it('uses the original backup after device changes and never replays an uncertain result', async () => {
  const sent: number[] = [];
  await expect(recoverSwarmAccount(1, async epoch => {
    sent.push(epoch);
    if (epoch < 3) throw { code: 'stale_membership' };
    return 'active';
  })).resolves.toBe('active');
  expect(sent).toEqual([1, 2, 3]);
  for (const error of [{ status: 409 }, { code: 'denied' }, new Error('timeout')]) {
    let calls = 0;
    await expect(recoverSwarmAccount(1, async () => { calls++; throw error; })).rejects.toBe(error);
    expect(calls).toBe(1);
  }
});
