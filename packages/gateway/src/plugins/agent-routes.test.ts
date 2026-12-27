import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { startGatewayServer } from '../server.ts';
import { Plugin } from './agent-sdk.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function fixture(listen = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-api-')));
  const directory = path.join(root, 'workspace');
  fs.mkdirSync(directory);
  const dataDir = path.join(root, 'state');
  const native = path.join(root, 'native');
  fs.mkdirSync(native);
  const events: string[] = [];
  const open = () => startGatewayServer({
    runtime: 'test', dataDir, host: '127.0.0.1', port: 0, opencodeWorkspaceDir: directory, attachSignals: false, listen,
    opencodeMode: 'builtin', pluginHostOptions: { configLocations: () => ({ configDir: native, customPath: null }),
      agentDefinitions: [Plugin.define({ id: 'lifecycle', version: '1', name: 'Lifecycle', engines: ['codex'], setup(ctx) {
        events.push('setup');
        ctx.register({ hooks: { 'turn.completed': async () => { events.push('event'); } } });
        return () => { events.push('disposed'); };
      } })],
    },
  });
  let gateway = await open();
  const issue = () => gateway.auth.clients.createClient({ authMethod: 'pairing', pairingId: 'private-test', usesRelay: false });
  let client = await issue();
  cleanups.push(async () => { await gateway.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const call = (action = '', body?: Record<string, unknown>, headers?: Record<string, string>) => gateway.fetch(new Request(
    `http://127.0.0.1/api/yuri/agent-plugins${action}?directory=${encodeURIComponent(directory)}`,
    { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: `Bearer ${client.token}`, ...headers },
      body: body ? JSON.stringify({ directory, ...body }) : undefined }));
  return { call, events, native, root, directory, gateway, restart: async () => { await gateway.stop(); gateway = await open(); client = await issue(); } };
}

const manifest = { apiVersion: 1, id: 'notes', name: 'Notes', version: '1', engines: ['codex'],
  skills: [{ id: 'notes', summary: 'Summarize text', content: 'Private context only' }] };

it('binds built-in references, projects, schedules and Fleet without persistent native instructions', async () => {
  const { gateway, directory, native } = await fixture(true);
  const response = await gateway.fetch(new Request('http://127.0.0.1/api/session', { method: 'POST', body: JSON.stringify({
    location: { directory }, model: { providerID: 'yuri-cli-codex', id: '__default__' },
  }) }));
  const { data: session } = await response.json();
  expect(session.metadata?.yuri?.scheduledTaskSkill).toBeUndefined();
  const registry = gateway.supervisor.agentPlugins!;
  const plugin = registry.list(directory).find(item => item.id === 'yuri-operations')!;
  registry.enable(directory, plugin.id, plugin.revision, true, ['codex']);
  const scope = { directory, instanceID: registry.instanceID, engine: 'codex', sessionID: session.id,
    messageID: 'test', signal: new AbortController().signal, approve: async () => false };
  await registry.run(scope, registry.revision(directory, 'codex'), async ext => {
    expect(typeof await ext.call('skill', 'yuri_skill_load', { id: 'yuri' })).toBe('string');
    expect(typeof await ext.call('reference', 'yuri_reference', { resource: 'references/fleet.md' })).toBe('string');
    for (const [name, operation] of [['yuri_projects_read', 'list'], ['yuri_scheduled_tasks_read', 'describe'], ['yuri_fleet_read', 'describe']]) {
      const value = await ext.call(name, name, { operation });
      expect(typeof value).toBe('object');
      expect(JSON.stringify(value)).not.toMatch(/tokenFile|X-Yuri-Skill-Token|\.skill-bridge-secret/);
    }
    await expect(ext.call('denied', 'yuri_scheduled_tasks_write', { operation: 'create' })).rejects.toThrow('PLUGIN_DENIED');
  });
  expect(fs.readdirSync(native)).toEqual([]);
  expect(fs.readdirSync(directory)).toEqual([]);
});

it('installs and upgrades an inert private manifest and leaves the OpenCode installation alone', async () => {
  const { call, restart, native, events } = await fixture();
  const response = await call('/install', { manifest });
  expect(response.status).toBe(200);
  const row = (await response.json()).data;
  expect(row).toMatchObject({ id: 'notes', enabled: false, source: 'installed' });
  expect(JSON.stringify(row)).not.toContain('Private context only');
  expect((await call('/install', { manifest })).status).toBe(409);
  await restart();
  expect(events).toEqual(['setup', 'disposed', 'setup']);
  const list = (await (await call()).json()).data;
  expect(list.map((item: {id:string}) => item.id)).toEqual(expect.arrayContaining(['yuri-operations', 'yuri-gui', 'yuri-delegate', 'notes', 'lifecycle']));
  expect((await call('/enable', { id: 'notes', revision: 'stale', enabled: true })).status).toBe(409);
  const upgrade = await call('/install', { manifest: { ...manifest, version: '2' }, revision: row.revision });
  const next = (await upgrade.json()).data;
  expect(next.enabled).toBe(false);
  expect(next.revision).not.toBe(row.revision);
  expect((await call('/uninstall', { id: 'notes', revision: row.revision })).status).toBe(409);
  expect((await call('/uninstall', { id: 'notes', revision: next.revision })).status).toBe(200);
  expect(fs.readdirSync(native)).toEqual([]);
});

it('does not accept a foreign instance, undeclared project, code, cross-site request or built-in namespace', async () => {
  const { call, root } = await fixture();
  const capability = await (await call('')).json();
  expect(typeof capability.capabilities.privateOpenCode).toBe('boolean');
  expect(Array.isArray(capability.data)).toBe(true);
  expect((await call('/install', { manifest }, { authorization: '' })).status).toBe(403);
  expect((await call('', undefined, { 'x-yuri-runtime-instance': 'foreign' })).status).toBe(403);
  expect((await call('/install', { manifest, directory: root })).status).toBe(403);
  expect((await call('/install', { manifest }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  expect((await call('/install', { manifest: { ...manifest, setup: 'unsafe' } })).status).toBe(400);
  expect((await call('/install', { manifest: { ...manifest, id: 'yuri-operations' } })).status).toBe(409);
});
