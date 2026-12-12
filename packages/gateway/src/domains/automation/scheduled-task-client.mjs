#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const scheduledTaskSkillCommand = (executable, script, encoded, operation) => {
  const args = [executable, script, encoded, operation];
  if (process.platform === 'win32') {
    const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
    const ps = `$env:ELECTRON_RUN_AS_NODE='1'; & ${args.map(quote).join(' ')}`;
    return `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`;
  }
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  return `ELECTRON_RUN_AS_NODE=1 ${args.map(quote).join(' ')}`;
};

async function resolveAuthHeaders(binding, origin) {
  if (typeof binding.registrationFile === 'string' && binding.registrationFile) {
    const registration = JSON.parse(await readFile(binding.registrationFile, 'utf8'));
    if (new URL(registration.url).origin !== binding.upstreamOrigin || typeof registration.password !== 'string' || !registration.password) {
      throw new Error('OpenCode service binding changed');
    }
    return { authorization: `Basic ${Buffer.from(`opencode:${registration.password}`).toString('base64')}` };
  }
  if (typeof binding.tokenFile === 'string' && binding.tokenFile) {
    const raw = await readFile(binding.tokenFile, 'utf8');
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* plain text token */ }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.hostOrigin && new URL(parsed.hostOrigin).origin !== origin.origin) {
        throw new Error('OpenCode service binding changed');
      }
      if (parsed.headers && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers)) {
        const entries = Object.entries(parsed.headers).filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim());
        if (entries.length > 0) return Object.fromEntries(entries);
      }
      if (typeof parsed.token === 'string' && parsed.token.trim()) {
        const headerName = typeof parsed.headerName === 'string' && parsed.headerName.trim() ? parsed.headerName.trim() : 'authorization';
        const scheme = typeof parsed.scheme === 'string' ? parsed.scheme : (headerName.toLowerCase() === 'authorization' ? 'Bearer' : '');
        return { [headerName]: scheme ? `${scheme} ${parsed.token.trim()}` : parsed.token.trim() };
      }
      throw new Error('OpenCode service binding changed');
    }
    const token = raw.trim();
    if (!token) throw new Error('OpenCode service binding changed');
    return { 'x-yuri-skill-token': token };
  }
  throw new Error('OpenCode service binding changed');
}

async function main() {
  let taskID;
  let input;
  try {
    const [encoded, operation, ...extra] = process.argv.slice(2);
    const binding = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    const operations = ['list', 'get', 'create', 'update', 'pause', 'resume', 'delete', 'run-now', 'list-runs', 'run-script'];
    if (!['check', 'describe', ...operations].includes(operation)) throw new Error('Invalid operation');
    const origin = new URL(binding.hostOrigin);
    if (origin.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(origin.hostname) || origin.username || origin.password) {
      throw new Error('Invalid Host binding');
    }
    const authHeaders = await resolveAuthHeaders(binding, origin);
    const stdinOptional = ['list', 'list-runs'].includes(operation);
    const readStdin = async () => {
      let text = '';
      for await (const chunk of process.stdin) {
        text += chunk;
        if (Buffer.byteLength(text) > 256 * 1024) throw new Error('Task input exceeds 256 KiB');
      }
      return text;
    };
    const readScriptFile = async (file) => {
      try { return await readFile(file, 'utf8'); } catch { throw new Error('Script file unreadable'); }
    };
    let waitForScript = true;
    if (operation === 'run-script') {
      // Source comes from the first non-flag argument (a file path) or from stdin as raw JS.
      let file;
      let name;
      for (let i = 0; i < extra.length; i += 1) {
        if (extra[i] === '--no-wait') waitForScript = false;
        else if (extra[i] === '--wait') waitForScript = true;
        else if (extra[i] === '--name') name = extra[++i];
        else if (!file) file = extra[i];
      }
      if (!file && process.stdin.isTTY) throw new Error('Script source required');
      const source = file ? await readScriptFile(file) : await readStdin();
      if (!source.trim()) throw new Error('Script source required');
      input = { source, wait: waitForScript, ...(name ? { name } : {}) };
    } else if (operations.includes(operation) && !(stdinOptional && process.stdin.isTTY)) {
      const text = await readStdin();
      input = text.trim() ? JSON.parse(text) : {};
      if (['create', 'update'].includes(operation) && typeof input.scriptFile === 'string') {
        // `scriptFile` is read locally and sent as `script`; the Host never sees the path.
        input.script = await readScriptFile(input.scriptFile);
        delete input.scriptFile;
      }
      taskID = operation === 'create' ? randomUUID() : input.taskId;
    } else if (stdinOptional) {
      input = {};
    }
    const endpointPath = typeof binding.endpointPath === 'string' && binding.endpointPath.startsWith('/api/yuri/session-skills/')
      ? binding.endpointPath
      : '/api/yuri/session-skills/scheduled-tasks';
    const response = await fetch(new URL(endpointPath, origin), {
      method: 'POST',
      redirect: 'error',
      // A waited script run has no fixed deadline; the Host cancels the run if this request drops.
      ...(operation === 'run-script' && waitForScript ? {} : { signal: AbortSignal.timeout(30_000) }),
      headers: {
        'content-type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        ...(binding.assistantID ? { assistantID: binding.assistantID } : { sessionID: binding.sessionID }),
        operation,
        ...(input ? { input, ...(taskID ? { taskID } : {}) } : {}),
      }),
    });
    const result = await response.json();
    if (!response.ok) {
      // Only Host-owned codes cross this boundary. Neither credentials nor raw
      // upstream errors, response bodies or task prompts are printed.
      throw new Error(`Scheduled task API HTTP ${response.status}`);
    }
    if (['create', 'update', 'pause', 'resume'].includes(operation)) {
      if (result.task?.id !== taskID || (input.projectId === '' && result.projectId !== '') || (operation === 'create' && result.created !== true) || typeof result.schedulerSynced !== 'boolean') {
        throw new Error('Incomplete mutation result');
      }
      const { id, name, enabled, schedule, state, execution } = result.task;
      console.log(JSON.stringify({ projectId: result.projectId, task: { id, name, enabled, schedule, ...(execution?.kind === 'script' ? { kind: 'script' } : {}), nextRunAt: state?.nextRunAt ?? null }, schedulerSynced: result.schedulerSynced }));
    } else if (operation === 'list') {
      if (!Array.isArray(result.tasks) || !Array.isArray(result.failedProjectIds)) throw new Error('Incomplete task list');
      console.log(JSON.stringify({
        tasks: result.tasks.map(({ id, projectId, own, currentProject, name, enabled, schedule, state, execution }) => ({
          id, projectId, own, currentProject, name, enabled, schedule, ...(execution?.kind === 'script' ? { kind: 'script' } : {}), nextRunAt: state?.nextRunAt ?? null,
        })),
        failedProjectIds: result.failedProjectIds,
      }));
    } else if (operation === 'get') {
      if (result.task?.id !== taskID) throw new Error('Incomplete task result');
      console.log(JSON.stringify({ projectId: result.projectId, task: result.task }));
    } else if (operation === 'delete') {
      if (result.deleted !== true || result.taskId !== taskID || typeof result.schedulerSynced !== 'boolean') {
        throw new Error('Incomplete mutation result');
      }
      console.log(JSON.stringify({ projectId: result.projectId, taskId: taskID, deleted: true, schedulerSynced: result.schedulerSynced }));
    } else if (operation === 'run-now') {
      if (typeof result.ok !== 'boolean' || !result.run || (typeof result.run.id !== 'string' && typeof result.run.runId !== 'string')) {
        throw new Error('Incomplete mutation result');
      }
      console.log(JSON.stringify({
        ok: result.ok,
        projectId: result.projectId,
        run: result.run,
        sessionId: result.sessionId ?? null,
      }));
    } else if (operation === 'list-runs') {
      if (!Array.isArray(result.runs) || typeof result.complete !== 'boolean') {
        throw new Error('Incomplete task list');
      }
      console.log(JSON.stringify({
        runs: result.runs,
        nextCursor: result.nextCursor ?? null,
        complete: result.complete,
      }));
    } else if (operation === 'run-script') {
      if (typeof result.runId !== 'string' || typeof result.status !== 'string') throw new Error('Incomplete task result');
      console.log(JSON.stringify(result));
    } else if (operation === 'describe') {
      console.log(JSON.stringify({
        ...result,
        commands: Object.fromEntries(operations.map((op) => [op, scheduledTaskSkillCommand(process.execPath, process.argv[1], encoded, op)])),
      }));
    } else {
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    const message = typeof error?.message === 'string' && /^(Scheduled task API HTTP \d+|Incomplete (mutation result|task result|task list)|OpenCode service binding changed|Invalid (operation|Host binding)|Task input exceeds 256 KiB|Script source required|Script file unreadable)$/.test(error.message)
      ? error.message : 'Built-in scheduled task connection failed';
    console.error(JSON.stringify({
      error: message,
      ...(taskID ? { taskID, projectId: input?.projectId, recovery: 'Result not confirmed. Use the bound list/get commands to check this ID; do not blindly retry.' } : {}),
    }));
    process.exitCode = 1;
  }
}

let directEntry = false;
try {
  directEntry = Boolean(process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url);
} catch {
  // Electron launch flags and eval callers need not supply a script filename.
}
if (directEntry) await main();
