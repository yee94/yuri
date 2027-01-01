import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { openSqliteDb } from '../core/sqlite.ts';
import { privateOpenCodeEnv, importBuiltinSessions, projectPrivateOpenCodeConfig } from './drivers/private-opencode.ts';

it('applies shared options to the exact local plugin and restores local options on detach', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-plugins-'));
  try {
    const file = path.join(dir, 'yuri.jsonc');
    const local = { plugins: [{ package: 'demo@1', options: { apiKey: 'local-fixture' } }, '-off'] };
    fs.writeFileSync(file, JSON.stringify(local));
    const projection = path.join(dir, 'private-opencode/config/opencode/opencode.jsonc');
    const read = () => JSON.parse(fs.readFileSync(projection, 'utf8'));
    const shared = { demo: { package: 'demo@1', options: { apiKey: 'shared-fixture' } }, other: { package: 'unknown' } };
    privateOpenCodeEnv(dir, dir, shared);
    expect(read().plugins).toEqual([shared.demo, '-off']);
    projectPrivateOpenCodeConfig(dir, dir, { demo: { package: 'demo@1', options: { endpoint: 'https://example.invalid' } } });
    expect(read().plugins[0].options).toEqual({ endpoint: 'https://example.invalid' });
    projectPrivateOpenCodeConfig(dir, dir, { demo: { package: 'demo@2', options: { apiKey: 'other-fixture' } } });
    expect(read()).toEqual(local);
    projectPrivateOpenCodeConfig(dir, dir, shared);
    projectPrivateOpenCodeConfig(dir, dir);
    expect(read()).toEqual(local);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(local);
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

it('projects only runtime options into an isolated child and drops removed plugins on restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-runtime-'));
  try {
    const file = path.join(dir, 'yuri.jsonc');
    fs.writeFileSync(file, '{"version":1,"plugins":[{"package":"demo"}],"automations":true}');
    const env = privateOpenCodeEnv(dir, dir);
    expect(env.OPENCODE_CONFIG).toBeUndefined();
    expect(env.XDG_DATA_HOME).toBe(path.join(dir, 'private-opencode', 'data'));
    const projection = path.join(env.XDG_CONFIG_HOME!, 'opencode', 'opencode.jsonc');
    expect(JSON.parse(fs.readFileSync(projection, 'utf8'))).toEqual({ plugins: ['demo'] });
    fs.writeFileSync(file, '{}');
    privateOpenCodeEnv(dir, dir);
    expect(JSON.parse(fs.readFileSync(projection, 'utf8'))).toEqual({});
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

it('preserves the failed image turn and session ID, retries a rejected import and never replays a prompt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-transfer-'));
  const db = await openSqliteDb(path.join(dir, 'opencode-builtin.sqlite'));
  try {
    db.exec('CREATE TABLE builtin_sessions(id TEXT, data TEXT); CREATE TABLE builtin_messages(session_id TEXT, position INTEGER, data TEXT)');
    const info = { id: 'ses_old', location: { directory: '/project' } };
    const bytes = Buffer.from([1, 2, 3]);
    const name = `${createHash('sha256').update(bytes).digest('hex')}.png`;
    const staged = path.join(dir, 'prompt-attachments', name);
    const unrelated = path.join(dir, name);
    fs.mkdirSync(path.dirname(staged));
    fs.writeFileSync(staged, bytes);
    fs.writeFileSync(unrelated, bytes);
    const prompt = { type: 'user', text: 'describe', files: [
      { name: 'image.png', uri: 'data:image/png;base64,AA==' },
      { name: 'image-1.png', uri: pathToFileURL(staged).href },
      { name: 'other.png', uri: pathToFileURL(unrelated).href },
    ] };
    db.prepare('INSERT INTO builtin_sessions VALUES (?, ?)').run(info.id, JSON.stringify(info));
    db.prepare('INSERT INTO builtin_messages VALUES (?, 1, ?)').run(info.id, JSON.stringify(prompt));
    db.prepare('INSERT INTO builtin_messages VALUES (?, 2, ?)').run(info.id, JSON.stringify({ type: 'assistant', error: { type: 'MODEL_EXECUTOR_UNAVAILABLE' } }));
    const sent: unknown[] = [];
    const server = { fetch: async (req: Request) => {
      sent.push([new URL(req.url).pathname, await req.json()]);
      return sent.length === 1 ? new Response(null, { status: 503 }) : Response.json({ data: info });
    } };
    for (let i = 0; i < 3; i++) await importBuiltinSessions(db, server);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject(['/api/experimental/session/import', { info, messages: [
      { text: 'describe', files: [
        { mime: 'image/png', data: 'AA==' },
        { mime: 'image/png', data: bytes.toString('base64') },
        { source: { uri: pathToFileURL(unrelated).href }, data: '' },
      ] },
      { error: { type: 'MODEL_EXECUTOR_UNAVAILABLE' } },
    ] }]);
  } finally {
    db.close();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});
