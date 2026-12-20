import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateSkillBridgeSecret } from './skill-caller.ts';

const dirs: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-skill-secret-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('loadOrCreateSkillBridgeSecret', () => {
  it('keeps the same secret across Gateway restarts so open session helpers stay authorized', () => {
    const dataDir = tempDir();
    const first = loadOrCreateSkillBridgeSecret(dataDir);
    const second = loadOrCreateSkillBridgeSecret(dataDir);
    expect(second).toBe(first);
    const file = path.join(dataDir, 'session-skills', '.skill-bridge-secret');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('replaces a malformed saved secret', () => {
    const dataDir = tempDir();
    const file = path.join(dataDir, 'session-skills', '.skill-bridge-secret');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'short');
    const secret = loadOrCreateSkillBridgeSecret(dataDir);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fs.readFileSync(file, 'utf8')).toBe(secret);
  });

  it('falls back to a process-only secret without a data directory', () => {
    expect(loadOrCreateSkillBridgeSecret(undefined)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('accepts a fork when the source session carries the skill binding', async () => {
    const { isBoundSkillCaller } = await import('./skill-caller.ts');
    const sessions: Record<string, Record<string, unknown>> = {
      fork: { id: 'fork', parentID: 'source', metadata: {} },
      source: { id: 'source', metadata: { yuri: { scheduledTaskSkill: { hostOrigin: 'http://127.0.0.1:3456' } } } },
    };
    const result = await isBoundSkillCaller(
      new Request('http://127.0.0.1:3456/api/yuri/session-skills/fleet'),
      { kind: 'session', id: 'fork' },
      { createClient: () => ({ session: { get: async ({ sessionID }: { sessionID: string }) => sessions[sessionID] } }) },
    );
    expect(result).toBe(true);
  });

  it('authorizes Fleet at Host scope without requiring session metadata', async () => {
    const { isBoundSkillCaller } = await import('./skill-caller.ts');
    const result = await isBoundSkillCaller(
      new Request('http://127.0.0.1:3456/api/yuri/session-skills/fleet'),
      { kind: 'session', id: 'any-session' },
      { createClient: () => ({ session: { get: async () => null } }), scope: 'host' },
    );
    expect(result).toBe(true);
  });
});
