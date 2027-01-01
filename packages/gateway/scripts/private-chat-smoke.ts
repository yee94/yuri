// Explicit opt-in. Runs two real model turns with a synthetic attachment in a disposable workspace.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { strict as assert } from 'node:assert';
import { startGatewayServer } from '../src/server.ts';

const providerID = process.env.YURI_SMOKE_PROVIDER;
const id = process.env.YURI_SMOKE_MODEL;
const plugin = process.env.YURI_SMOKE_PLUGIN?.trim() ?? '';
if (!providerID || !id || !plugin) throw new Error('Set YURI_SMOKE_PROVIDER, YURI_SMOKE_MODEL and YURI_SMOKE_PLUGIN');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'private-chat-'));
process.env.YURI_DISABLE_LOCAL_UPGRADE = '1';
const configDir = path.join(home, 'config');
const dataDir = path.join(home, 'gateway');
const original = JSON.stringify({ plugins: [{ package: plugin }] });
fs.mkdirSync(configDir);
const source = path.join(configDir, 'opencode.jsonc');
fs.writeFileSync(source, original);
const start = () => startGatewayServer({
  host: '127.0.0.1', port: 0, runtime: 'desktop', apiOnly: true, attachSignals: false,
  dataDir, opencodeMode: 'builtin', opencodeWorkspaceDir: home,
  pluginHostOptions: { configLocations: () => ({ configDir, customPath: null }) },
  workspaceOptions: { config: { opencodeConfigDir: configDir, homeDir: home } },
});

async function exercise(restart: boolean) {
  const gateway = await start();
  try {
    const token = await gateway.ensureDesktopLocalClientToken();
    const api = async <T = unknown>(route: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const result = await fetch(`http://127.0.0.1:${gateway.getPort()}/api/${route}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.ok(result.ok, `${route} HTTP ${result.status}`);
      return await result.json() as T;
    };
    const doc = await api<{ fileName: string; content: string }>('config/global/yuri');
    assert.equal(doc.fileName, 'yuri.jsonc');
    assert.ok(doc.content.includes(plugin));
    assert.equal(fs.readFileSync(source, 'utf8'), original);
    if (restart) {
      assert.ok(doc.content.startsWith('// smoke'));
      return;
    }
    const deadline = Date.now() + 45_000;
    while (!(await api<{data: { id: string; providerID: string }[]}>('model')).data.some(model => model.id === id && model.providerID === providerID)) {
      assert.ok(Date.now() < deadline, 'Configured model missing from private runtime');
      await delay(500);
    }
    type Created = { data: { id: string } };
    type Message = { id: string; type: string; error?: { type: string }; time: { completed?: number }; content: { type: string; text: string }[] };
    const session = (await api<Created>('session', { title: 'Private chat smoke', model: { providerID, id }, location: { directory: home } })).data.id;
    const turn = async (text: string, expected: string, files?: { name: string; uri: string }[]) => {
      const sent = (await api<Created>(`session/${session}/prompt`, { text, files })).data.id;
      for (;;) {
        await delay(750);
        const messages = (await api<{ data: Message[] }>(`session/${session}/message`)).data;
        const user = messages.findIndex(m => m.id === sent);
        if (user < 1) continue;
        const reply = messages.slice(0, user).find(m => m.type === 'assistant');
        assert.ok(!reply?.error, `Model failed: ${reply?.error?.type ?? 'unknown'}`);
        if (!reply?.time.completed) continue;
        assert.ok(reply.content.some(c => c.type === 'text' && c.text.toLowerCase().includes(expected)));
        return;
      }
    };
    await turn('Reply only CHAT_OK. Do not use tools.', 'chat_ok');
    // Solid green 64×64 PNG, independent of the desktop or any user files.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PQQkAAAgAsetfWiP4FgYrsJp+ExAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBC4LLjs8OJxKlMxAAAAAElFTkSuQmCC';
    await turn('Name the image color in English. One word. Do not use tools.', 'green', [{ name: 'image-1.png', uri: `data:image/png;base64,${png}` }]);
    await api('config/global/yuri', { content: `// smoke\n${doc.content}` }, 'PUT');
  } finally {
    await gateway.stop();
  }
}

try {
  await exercise(false);
  await exercise(true);
  console.log('Private chat, image, configuration and restart passed');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
