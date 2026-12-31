// Executed on the destination with Bun. Only stdin carries the short-lived ticket.
const fs = require('node:fs');
const port = process.argv.at(-1);
const base = `http://127.0.0.1:${port}`;
const data = process.env.XDG_CONFIG_HOME || `${process.env.HOME}/.config`;
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const headers = { 'content-type': 'application/json' };
async function call(path, body, method = 'POST') {
  const res = await fetch(base + path, { method, headers, redirect: 'error', body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('enrollment_failed');
  if (path === '/auth/session' && method === 'POST') headers.cookie = res.headers.get('set-cookie').split(';')[0];
  return res.json();
}
async function enroll() {
  const { uiPassword } = JSON.parse(fs.readFileSync(`${data}/yuri/run/yuri-${port}.json`, 'utf8'));
  if (uiPassword) await call('/auth/session', { password: uiPassword });
  try {
    const prefix = '/api/yuri/swarm/';
    if (!input.joinRequestId) return await call(prefix + 'account/redeemLoginTicket', input);
    const { joinRequestId, owner, join } = input;
    const { self, state } = await call(prefix + 'account/claimDecision', { joinRequestId });
    if (state !== 'active' || self.deviceId !== join.deviceIdentity || self.instanceId !== join.instanceId ||
      ['issuerId', 'accountId', 'networkId', 'appId'].some(k => !owner[k] || owner[k] !== self[k])) throw new Error('unexpected_identity');
    await call(prefix + 'permissions', { deviceId: owner.deviceId, expectedRevision: 0, access: 'off', allowedServices: ['node-update'] }, 'PATCH');
    return { deviceId: self.deviceId, instanceId: self.instanceId };
  } finally {
    if (headers.cookie) await call('/auth/session', undefined, 'DELETE').catch(() => {});
  }
}
enroll().then(result => console.log(JSON.stringify(result))).catch(() => { process.exitCode = 1; });
