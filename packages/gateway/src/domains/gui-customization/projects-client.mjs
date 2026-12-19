#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { sessionSkillCommand } from './session-skill-command.mjs';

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
  let bound = false;
  try {
    const [encoded, operation] = process.argv.slice(2);
    const binding = JSON.parse(Buffer.from(encoded, 'base64url').toString());
    const lifecycle = ['task-sessions', 'session-state', 'settle-session', 'unsettle-session', 'archive-session', 'unarchive-session', 'move-session'];
    const operations = ['list', 'add', 'update', 'remove', 'import-session', 'task-view', ...lifecycle, 'remote-hosts', 'remote-host-projects', 'add-remote', 'remote-projects', 'sessions', 'read-session', 'create-session', 'prompt-session', 'archive-remote-session', 'unarchive-remote-session'];
    if (!['describe', ...operations].includes(operation)) throw new Error();
    const origin = new URL(binding.hostOrigin);
    if (origin.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(origin.hostname) || origin.username || origin.password) throw new Error();
    const authHeaders = await resolveAuthHeaders(binding, origin);
    bound = true;
    let input = {};
    if (!['describe', 'list', 'remote-hosts', 'remote-projects'].includes(operation)) {
      const maxBytes = operation === 'import-session' ? 16 * 1024 * 1024 : 16 * 1024;
      let text = '';
      for await (const chunk of process.stdin) {
        text += chunk;
        if (Buffer.byteLength(text) > maxBytes) throw new Error();
      }
      input = text.trim() ? JSON.parse(text) : {};
    }
    const response = await fetch(new URL('/api/yuri/session-skills/projects', origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(['create-session', 'prompt-session'].includes(operation) ? 305_000 : operation === 'import-session' ? 65_000 : 30_000),
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ ...(binding.assistantID ? { assistantID: binding.assistantID } : { sessionID: binding.sessionID }), operation, input }),
    });
    const result = await response.json();
    if (!response.ok) {
      const terminal = [401, 403, 501].includes(response.status);
      console.error(JSON.stringify({ error: 'Project API operation failed', status: response.status, terminal,
        ...(['invalid_input', 'session_not_found', 'session_archived', 'session_conflict', 'session_operation_failed', 'import_failed', 'not_found', 'project_not_found', 'directory_mismatch', 'validation_error', 'project_unavailable', 'project_operation_failed', 'remote_unavailable', 'remote_target_mismatch', 'remote_response_invalid'].includes(result?.code) ? { code: result.code } : {}),
        recovery: terminal ? 'Stop this workflow; resume only with a new supported session and its bound project describe command.'
          : 'Result not confirmed. Inspect the same target before retrying; retain sessionID/messageID for interrupted writes. Never switch to local or claim success from a failed request.',
      }));
      process.exitCode = 1;
      return;
    }
    if (['add', 'add-remote'].includes(operation) && (typeof result.project?.id !== 'string' || typeof result.project?.path !== 'string' || typeof result.created !== 'boolean')) throw new Error();
    if (operation === 'update' && (typeof result.project?.id !== 'string' || typeof result.project?.path !== 'string' || result.updated !== true)) throw new Error();
    if (operation === 'import-session' && (typeof result.session?.id !== 'string' || typeof result.imported !== 'boolean')) throw new Error();
    if (operation === 'remove' && (result.projectId !== input.projectId || result.removed !== true)) throw new Error();
    if (operation === 'remote-hosts' && (!Array.isArray(result.hosts) || !Array.isArray(result.failed) || typeof result.complete !== 'boolean')) throw new Error();
    if (operation === 'remote-host-projects' && !Array.isArray(result.projects)) throw new Error();
    if (operation === 'list' && !Array.isArray(result.projects)) throw new Error();
    if (operation === 'task-view' && (!Array.isArray(result.sessions) || typeof result.remoteComplete !== 'boolean'
      || (result.nextCursor !== null && typeof result.nextCursor !== 'string'))) throw new Error();
    if (operation === 'task-sessions' && (!Array.isArray(result.sessions) || result.indexedOnly !== true
      || typeof result.historyComplete !== 'boolean' || (result.nextCursor !== null && typeof result.nextCursor !== 'string'))) throw new Error();
    if (operation === 'session-state' && (result.sessionID !== input.sessionID || typeof result.indexed !== 'boolean'
      || !Number.isFinite(result.archivedAt) || (result.settled !== null && typeof result.settled !== 'boolean')
      || (result.pinned !== null && typeof result.pinned !== 'boolean'))) throw new Error();
    if (['settle-session', 'unsettle-session'].includes(operation)
      && (result.sessionID !== input.sessionID || result.settled !== (operation === 'settle-session'))) throw new Error();
    if (['archive-session', 'unarchive-session'].includes(operation)
      && (result.sessionID !== input.sessionID || result.archived !== (operation === 'archive-session')
        || !Number.isFinite(result.archivedAt) || (result.archivedAt > 0) !== result.archived)) throw new Error();
    const expectedMoveSessionID = typeof input.sessionID === 'string' ? input.sessionID : binding.sessionID;
    if (operation === 'move-session'
      && (result.sessionID !== expectedMoveSessionID || result.workspaceId !== input.projectId
        || typeof result.directory !== 'string' || !result.directory
        || typeof result.directoryChanged !== 'boolean')) throw new Error();
    if (['archive-remote-session', 'unarchive-remote-session'].includes(operation)
      && (result.session?.sessionID !== input.sessionID || result.archived !== (operation === 'archive-remote-session')
        || !Number.isFinite(result.archivedAt) || (result.archivedAt > 0) !== result.archived)) throw new Error();
    if (operation === 'describe' && result.supported !== true) throw new Error();
    console.log(JSON.stringify(operation === 'describe' ? { ...result,
      commands: Object.fromEntries(operations.filter((op) => (op === 'remove' ? typeof result.inputs?.remove === 'string'
        : op === 'update' ? typeof result.inputs?.update === 'string'
        : op === 'import-session' ? result.importSupported === true
        : op === 'task-view' ? result.lifecycleSupported || result.remoteSupported : lifecycle.includes(op) ? result.lifecycleSupported : result.remoteSupported || ['list', 'add'].includes(op))).map((op) => [op, sessionSkillCommand(process.execPath, process.argv[1], encoded, op)])),
    } : result));
  } catch {
    console.error(JSON.stringify({ error: 'Bound project helper failed; the result is unconfirmed', terminal: !bound,
      recovery: !bound ? 'Stop this workflow; resume only with a new supported session and its bound project describe command.'
        : 'Check the input or connection. Resume with the bound describe command and inspect the same target before retrying.' }));
    process.exitCode = 1;
  }
}

let directEntry = false;
try { directEntry = Boolean(process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url); }
catch { /* Imports and Electron flags need not name a script. */ }
if (directEntry) await main();
