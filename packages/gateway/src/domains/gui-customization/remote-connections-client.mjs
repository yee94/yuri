#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { sessionSkillCommand } from './session-skill-command.mjs';

export const remoteConnectionsCommand = sessionSkillCommand;

async function resolveAuthHeaders(binding, origin) {
  if (typeof binding.registrationFile === 'string' && binding.registrationFile) {
    const registration = JSON.parse(await readFile(binding.registrationFile, 'utf8'));
    if (new URL(registration.url).origin !== binding.upstreamOrigin || typeof registration.password !== 'string' || !registration.password) {
      throw new Error();
    }
    return { authorization: `Basic ${Buffer.from(`opencode:${registration.password}`).toString('base64')}` };
  }
  if (typeof binding.tokenFile === 'string' && binding.tokenFile) {
    const raw = await readFile(binding.tokenFile, 'utf8');
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* plain text token */ }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.hostOrigin && new URL(parsed.hostOrigin).origin !== origin.origin) throw new Error();
      if (parsed.headers && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers)) {
        const entries = Object.entries(parsed.headers).filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim());
        if (entries.length > 0) return Object.fromEntries(entries);
      }
      if (typeof parsed.token === 'string' && parsed.token.trim()) {
        const headerName = typeof parsed.headerName === 'string' && parsed.headerName.trim() ? parsed.headerName.trim() : 'authorization';
        const scheme = typeof parsed.scheme === 'string' ? parsed.scheme : (headerName.toLowerCase() === 'authorization' ? 'Bearer' : '');
        return { [headerName]: scheme ? `${scheme} ${parsed.token.trim()}` : parsed.token.trim() };
      }
      throw new Error();
    }
    const token = raw.trim();
    if (!token) throw new Error();
    return { 'x-yuri-skill-token': token };
  }
  throw new Error();
}

async function main() {
  try {
    const [encoded, operation] = process.argv.slice(2);
    const binding = JSON.parse(Buffer.from(encoded, 'base64url').toString());
    if (!['describe', 'list', 'setup', 'pair'].includes(operation)) throw new Error();
    const origin = new URL(binding.hostOrigin);
    if (origin.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(origin.hostname) || origin.username || origin.password) throw new Error();
    const authHeaders = await resolveAuthHeaders(binding, origin);
    let input = {};
    if (operation === 'setup' || operation === 'pair') {
      let text = '';
      for await (const chunk of process.stdin) {
        text += chunk;
        if (Buffer.byteLength(text) > 16 * 1024) throw new Error();
      }
      input = text.trim() ? JSON.parse(text) : {};
    }
    const response = await fetch(new URL('/api/yuri/session-skills/remote-connections', origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(operation === 'pair' ? 250_000 : 30_000),
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ ...(binding.assistantID ? { assistantID: binding.assistantID } : { sessionID: binding.sessionID }), operation, input }),
    });
    const result = await response.json();
    if (!response.ok) {
      const terminal = [401, 403, 501].includes(response.status);
      console.error(JSON.stringify({ error: 'Remote connection operation failed', status: response.status,
        ...(['invalid_input', 'instance_not_found', 'external_instance', 'instance_not_ready', 'remote_connection_failed', 'remote_connections_unsupported'].includes(result?.code) ? { code: result.code } : {}),
        terminal,
        recovery: terminal
          ? 'Stop this workflow. All operations share this admission gate. Resume only after a supported local desktop session is available and its bound describe command succeeds.'
          : operation === 'setup' ? 'Use the bound list command to check saved instances before retrying setup.'
            : operation === 'pair' ? 'Pairing was not confirmed. Retrying creates a new one-time link.'
              : 'Report the failed check; no authoritative connection list was returned.',
      }));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(operation === 'describe' ? { ...result,
      commands: Object.fromEntries(['list', 'setup', 'pair'].map((op) => [op, remoteConnectionsCommand(process.execPath, process.argv[1], encoded, op)])),
    } : result));
  } catch {
    console.error(JSON.stringify({ error: 'Bound remote connection helper unavailable; reload a local Yuri session', terminal: true,
      recovery: 'Stop this workflow. Resume with the new session\'s bound describe command; the previous result is unconfirmed.' }));
    process.exitCode = 1;
  }
}

let directEntry = false;
try { directEntry = Boolean(process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url); }
catch { /* Imports and Electron flags need not name a script. */ }
if (directEntry) await main();
