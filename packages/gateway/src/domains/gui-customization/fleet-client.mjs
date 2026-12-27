#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { sessionSkillCommand } from './session-skill-command.mjs';

async function resolveAuthHeaders(binding, origin) {
  if (typeof binding.registrationFile === 'string' && binding.registrationFile) {
    const registration = JSON.parse(await readFile(binding.registrationFile, 'utf8'));
    if (
      new URL(registration.url).origin !== binding.upstreamOrigin ||
      typeof registration.password !== 'string' ||
      !registration.password
    ) {
      throw new Error();
    }
    return { authorization: `Basic ${Buffer.from(`opencode:${registration.password}`).toString('base64')}` };
  }
  if (typeof binding.tokenFile === 'string' && binding.tokenFile) {
    const raw = await readFile(binding.tokenFile, 'utf8');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* plain text token */
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.hostOrigin && new URL(parsed.hostOrigin).origin !== origin.origin) throw new Error();
      if (parsed.headers && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers)) {
        const entries = Object.entries(parsed.headers).filter(
          ([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim(),
        );
        if (entries.length > 0) return Object.fromEntries(entries);
      }
      if (typeof parsed.token === 'string' && parsed.token.trim()) {
        const headerName =
          typeof parsed.headerName === 'string' && parsed.headerName.trim()
            ? parsed.headerName.trim()
            : 'authorization';
        const scheme =
          typeof parsed.scheme === 'string'
            ? parsed.scheme
            : headerName.toLowerCase() === 'authorization'
              ? 'Bearer'
              : '';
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
    const operations = ['fleet-list', 'host-exec', 'host-read', 'host-write', 'host-edit', 'host-grep', 'delegate', 'delegation-status', 'delegation-cancel'];
    if (!['describe', ...operations].includes(operation)) throw new Error();
    const origin = new URL(binding.hostOrigin);
    if (
      origin.protocol !== 'http:' ||
      !['127.0.0.1', '[::1]'].includes(origin.hostname) ||
      origin.username ||
      origin.password
    ) {
      throw new Error();
    }
    const authHeaders = await resolveAuthHeaders(binding, origin);
    bound = true;

    let input = {};
    if (operation !== 'describe') {
      const maxBytes = operation === 'delegate' ? 12 * 1024 * 1024 : 64 * 1024;
      process.stdin.setEncoding('utf8');
      let text = '';
      let received = 0;
      for await (const chunk of process.stdin) {
        received += Buffer.byteLength(chunk);
        if (received > maxBytes) throw new Error();
        text += chunk;
      }
      input = text.trim() ? JSON.parse(text) : {};
    }

    const timeoutMs = operation === 'delegate' ? 610_000 : operation === 'host-exec' ? 130_000 : 30_000;
    const response = await fetch(new URL('/api/yuri/session-skills/fleet', origin), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        ...(binding.assistantID ? { assistantID: binding.assistantID } : { sessionID: binding.sessionID }),
        operation,
        input,
      }),
    });
    const result = await response.json();
    if (!response.ok) {
      const terminal = [401, 501].includes(response.status) && result?.code !== 'remote_exec_unsupported';
      console.error(
        JSON.stringify({
          error: result?.error || 'Fleet operation failed',
          status: response.status,
          terminal,
          details: result?.details,
          ...(typeof result?.code === 'string' ? { code: result.code } : {}),
        }),
      );
      process.exitCode = 1;
      return;
    }

    if (operation === 'describe') {
      if (result.supported !== true) throw new Error();
      console.log(
        JSON.stringify({
          ...result,
          commands: Object.fromEntries(
            operations.map((op) => [op, sessionSkillCommand(process.execPath, process.argv[1], encoded, op)]),
          ),
        }),
      );
      return;
    }

    console.log(JSON.stringify(result));
  } catch {
    console.error(
      JSON.stringify({
        error: 'Bound fleet helper failed; the result is unconfirmed',
        terminal: !bound,
      }),
    );
    process.exitCode = 1;
  }
}

let directEntry = false;
try {
  directEntry = Boolean(process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url);
} catch {
  /* ignore */
}
if (directEntry) await main();
