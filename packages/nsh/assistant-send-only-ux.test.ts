import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assistantReplyExcerpts } from './assistants-presentation';
import { messageFrom } from './model';
import { createNshDesktopRemoteConnectionsAdapter, createNshDesktopRemoteHostsAdapter } from './desktop/local-server.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

it('discovers Relay without exposing credentials and forwards task HTTP through the bound native pairing', async () => {
  const appDataDir = mkdtempSync(path.join(os.tmpdir(), 'relay-hosts-'));
  tempDirs.push(appDataDir);
  const file = path.join(appDataDir, 'connections.json');
  const relay = { id: 'paired', label: 'Box', token: 'fixture-only', relay: { serverId: 'server' }, transportId: 'generation' };
  writeFileSync(file, JSON.stringify({ connections: [relay, { id: 'http', url: 'https://direct.invalid' }] }));
  const call = vi.fn(async () => ({ status: 200, body: Buffer.from('{"ok":true}').toString('base64') }));
  const adapter = createNshDesktopRemoteHostsAdapter({ appDataDir, getSelfPort: () => 0, rpc: { call } });
  const hosts = await adapter.listHosts();
  expect(hosts).toMatchObject([{ id: 'paired', source: 'relay' }, { id: 'http', source: 'direct' }]);
  expect(JSON.stringify(hosts)).not.toContain(relay.token);
  const transport = await adapter.prepareHost('paired');
  const response = await transport.fetch(`${transport.baseUrl}/api/session/s/prompt?directory=%2Fwork`, { method: 'POST', body: '{"text":"hi"}' });
  expect(await response.json()).toEqual({ ok: true });
  expect(call).toHaveBeenCalledWith('relayRequest', expect.objectContaining({ hostId: 'paired', serverId: 'server', transportId: 'generation', verb: 'POST', path: '/api/session/s/prompt?directory=%2Fwork', body: Buffer.from('{"text":"hi"}').toString('base64') }), expect.any(Number));
  await transport.fetch(`${transport.baseUrl}/api/fs/prompt-attachments/att-1?storage=temporary`, {
    method: 'PUT',
    headers: {
      'content-type': 'text/markdown',
      'x-yuri-mime': 'text/markdown',
      'x-yuri-content-length': '5',
      'x-yuri-sha256': 'a'.repeat(64),
      'x-yuri-filename': 'note.md',
      authorization: 'Bearer leak',
      cookie: 'yuri_ui=leak',
    },
    body: '# hi\n',
  });
  expect(call).toHaveBeenLastCalledWith(
    'relayRequest',
    expect.objectContaining({
      verb: 'PUT',
      path: '/api/fs/prompt-attachments/att-1?storage=temporary',
      contentType: 'text/markdown',
      headers: {
        'x-yuri-mime': 'text/markdown',
        'x-yuri-content-length': '5',
        'x-yuri-sha256': 'a'.repeat(64),
        'x-yuri-filename': 'note.md',
      },
    }),
    expect.any(Number),
  );
  await expect(transport.fetch('https://other.invalid/api/session', {})).rejects.toThrow('invalid_relay_target');
  await transport.fetch(`${transport.baseUrl}/api/session/s/generate`, { method: 'POST', body: '{"prompt":"question"}' });
  expect(call).toHaveBeenLastCalledWith('relayRequest', expect.objectContaining({ hostId: 'paired', verb: 'POST', path: '/api/session/s/generate' }), null);
  writeFileSync(file, JSON.stringify({ connections: [] }));
  await expect(adapter.prepareHost('paired')).rejects.toThrow('host_unavailable');
});

describe('Assistant send-only UX contract (Desktop + Mobile + Workspace)', () => {
  it('keeps desktop assistant composer strictly send-only with no stop, abort prompt, escape abort, or queue UI', () => {
    const src = readFileSync(path.join(directory, 'desktop-chat.tsx'), 'utf8');

    // Escape abort and composer abort prompt are explicitly disabled in assistant mode.
    expect(src).toMatch(/const canAbortRun = computed\(\(\) => !assistantSurface\(\) && \(chat\.busy\(\) \|\| chat\.sending\(\) \|\| firstSendPending\(\)\)\);/);
    expect(src).toMatch(/const showComposerAbortPrompt = \(\) =>\s*!assistantSurface\(\) && abortPromptActive\(\) && !showTranscriptAbortPrompt\(\);/);

    // Hotkey handler preserves focus-input and toggle-dictation for assistants, and exits before abort-active-run.
    const shortcutBlock = src.slice(
      src.indexOf("if (cmd === 'focus-input')"),
      src.indexOf("if (cmd === 'toggle-prompt-navigator')"),
    );
    const focusIdx = shortcutBlock.indexOf("cmd === 'focus-input'");
    const dictationIdx = shortcutBlock.indexOf("cmd === 'toggle-dictation'");
    const guardIdx = shortcutBlock.indexOf('if (isAssistant) return;');
    const abortIdx = shortcutBlock.indexOf("cmd === 'abort-active-run'");
    expect(focusIdx).toBeGreaterThanOrEqual(0);
    expect(dictationIdx).toBeGreaterThan(focusIdx);
    expect(guardIdx).toBeGreaterThan(dictationIdx);
    expect(abortIdx).toBeGreaterThan(guardIdx);

    // Queue failures use floating error toasts rather than inline layout-occupying recovery blocks.
    expect(src).not.toContain('NativeQueueEditRecovery');

    // Desktop AssistantTranscriptRow never passes a queued badge prop.
    const rowStart = src.indexOf('<AssistantTranscriptRow');
    const rowEnd = src.indexOf('>', rowStart);
    expect(rowStart).toBeGreaterThan(-1);
    expect(src.slice(rowStart, rowEnd)).not.toContain('queued=');

    // Assistant composer branch renders send-only button without stop button, abort prompt, or queue.
    const assistantBranchStart = src.indexOf('{/* WebView-matched Floating Single-Line Pill Composer for Assistant Contact Mode */}');
    expect(assistantBranchStart).toBeGreaterThan(-1);
    const assistantContainerStart = src.lastIndexOf('<View style={{ width: \'100%\', gap: 8 }}>', assistantBranchStart);
    const assistantBranchEnd = src.indexOf('{/* Centered Attachment / File Preview Modal when in Assistant Contact Mode */}', assistantBranchStart);
    const assistantBranch = src.slice(assistantContainerStart, assistantBranchEnd);
    expect(assistantBranch).toContain('<DesktopComposerSendButton');
    expect(assistantBranch).not.toContain('DesktopComposerStopButton');
    expect(assistantBranch).not.toContain('desktop-composer-abort-prompt');
    expect(assistantBranch).not.toContain('NativeChatQueue');
  });

  it('keeps mobile assistant composer strictly send-only without queue UI or queued badge', () => {
    const src = readFileSync(path.join(directory, 'chat-page.tsx'), 'utf8');

    const rowStart = src.indexOf('<AssistantTranscriptRow');
    const rowEnd = src.indexOf('>', rowStart);
    expect(rowStart).toBeGreaterThan(-1);
    expect(src.slice(rowStart, rowEnd)).not.toContain('queued=');

    const botStart = src.indexOf('<View testID="bot-composer"');
    const botEnd = src.indexOf('</View>', botStart);
    expect(botStart).toBeGreaterThan(-1);
    expect(botEnd).toBeGreaterThan(botStart);
    const botComposer = src.slice(botStart, botEnd);
    expect(botComposer).not.toContain('NativeChatQueue');
    expect(botComposer).toContain('testIDPrefix="bot-"');
    expect(botComposer).toContain('canAbort={false}');
    expect(botComposer).not.toContain('onStop=');
  });

  it('never renders queued micro-label in AssistantTranscriptRow', () => {
    const src = readFileSync(path.join(directory, 'assistants-workspace.tsx'), 'utf8');
    expect(src).not.toContain('assistant-contact-queued');
    expect(src).not.toContain('assistants.contact.turn.queued');
  });
});

describe('assistantReplyExcerpts background turn compatibility', () => {
  it('excludes scheduled_, resume_, task:, watch_, and project_review_ background turns from reply attribution', () => {
    const assistantID = 'asst_1';
    const backgroundTurns = [
      `scheduled_${assistantID}_run_1`,
      'scheduled_legacy_run_2',
      `resume_${assistantID}_turn_1`,
      'resume_legacy_turn_2',
      'task:daily-digest-1',
      'watch_session_abc',
      'project_review_pr_42',
    ];
    const messages = [
      messageFrom({ id: 'u1', role: 'user', assistantID, turnID: 'turn-1', text: 'First user question' })!,
      // Even if a historical SQLite row somehow carried a matching background turnID on a user row,
      // background assistant turns must never be attributed as replying to an unrelated user message.
      ...backgroundTurns.map((turnID, idx) =>
        messageFrom({ id: `bg-user-${idx}`, role: 'user', assistantID, turnID, text: `Legacy prompt ${idx}` })!,
      ),
      messageFrom({ id: 'u2', role: 'user', assistantID, turnID: 'turn-2', text: 'Second user question' })!,
      messageFrom({ id: 'a-late', role: 'assistant', assistantID, turnID: 'turn-1', text: 'Late reply to first question' })!,
      ...backgroundTurns.map((turnID, idx) =>
        messageFrom({ id: `bg-reply-${idx}`, role: 'assistant', assistantID, turnID, text: `Background output ${idx}` })!,
      ),
    ];

    const excerpts = assistantReplyExcerpts(messages, assistantID);
    expect(excerpts.get('a-late')).toBe('First user question');
    for (let idx = 0; idx < backgroundTurns.length; idx++) {
      expect(excerpts.has(`bg-reply-${idx}`)).toBe(false);
    }
  });
});

describe('NSH desktop remoteConnectionsAdapter', () => {
  function setupTempAppData(hosts: unknown[]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nsh-remote-conn-'));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'ssh-hosts.json'), JSON.stringify({ hosts }), 'utf8');
    return dir;
  }

  it('lists saved SSH hosts from ssh-hosts.json with destination and nickname', async () => {
    const appDataDir = setupTempAppData([
      { id: 'ssh-dev', label: 'Build Box', host: 'dev.example.com', user: 'alice', port: 2222 },
      { id: 'ssh-bare', host: 'box.internal' },
    ]);
    const adapter = createNshDesktopRemoteConnectionsAdapter({
      appDataDir,
      getLocalHost: () => ({ apiUrl: 'http://127.0.0.1:3456', clientToken: 'local-tok' }),
      rpc: { call: vi.fn() },
    });

    const result = await adapter.list();
    expect(result).toEqual({
      instances: [
        { id: 'ssh-dev', phase: 'idle', running: false, nickname: 'Build Box', destination: 'alice@dev.example.com', warnings: [] },
        { id: 'ssh-bare', phase: 'idle', running: false, destination: 'box.internal', warnings: [] },
      ],
    });
  });

  it('rejects automated sshCommand provisioning with 501 unsupported and never fakes success', async () => {
    const appDataDir = setupTempAppData([]);
    const rpcCall = vi.fn();
    const adapter = createNshDesktopRemoteConnectionsAdapter({
      appDataDir,
      getLocalHost: () => ({ apiUrl: 'http://127.0.0.1:3456', clientToken: 'local-tok' }),
      rpc: { call: rpcCall },
    });

    await expect(adapter.setup({ sshCommand: 'ssh user@new-host' })).rejects.toMatchObject({
      code: 'unsupported',
      status: 501,
    });
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('connects saved SSH host via prepareSshHost RPC and runs config sync push when source config exists', async () => {
    const appDataDir = setupTempAppData([
      { id: 'ssh-1', label: 'Dev', host: 'dev.internal', user: 'ops' },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const rpcCall = vi.fn(async () => {
      await gate;
      return { ok: true, baseUrl: 'http://127.0.0.1:4567', token: 'remote-secret' };
    });
    const fetchImpl = vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith('/inspect')) {
        return Response.json({
          sourceInventory: {
            files: [{ path: 'opencode.jsonc', bytes: 120 }],
            directories: [{ path: 'skills', fileCount: 2, bytes: 400 }],
            agentsRoot: null,
            providerCredentials: { count: 1, providers: ['openai'] },
            magpie: null,
          },
        });
      }
      if (url.pathname.endsWith('/apply')) {
        const body = JSON.parse(String(init.body));
        expect(body).toMatchObject({
          direction: 'push',
          instanceId: 'ssh:ssh-1',
          selections: {
            files: ['opencode.jsonc'],
            directories: ['skills'],
            agentsRoot: false,
            providerCredentials: true,
            magpie: false,
          },
        });
        return Response.json({ ok: true, syncRunId: 'run-1', runs: [] });
      }
      throw new Error(`unexpected fetch ${url.pathname}`);
    });
    const adapter = createNshDesktopRemoteConnectionsAdapter({
      appDataDir,
      getLocalHost: () => ({ apiUrl: 'http://127.0.0.1:3456', clientToken: 'local-tok' }),
      rpc: { call: rpcCall },
      fetchImpl,
    });

    await expect(adapter.setup({ id: 'missing-id' })).rejects.toMatchObject({ code: 'instance_not_found', status: 404 });

    const started = await adapter.setup({ id: 'ssh-1' });
    expect(started).toMatchObject({ id: 'ssh-1', phase: 'connecting', running: true });
    // Duplicate setup joins the active job rather than launching a second RPC.
    const joined = await adapter.setup({ id: 'ssh-1' });
    expect(joined.running).toBe(true);
    expect(rpcCall).toHaveBeenCalledTimes(1);

    release();
    await vi.waitFor(async () => {
      const rows = (await adapter.list()).instances;
      expect(rows[0]?.running).toBe(false);
    });
    const finalRow = (await adapter.list()).instances[0];
    expect(finalRow).toMatchObject({
      id: 'ssh-1',
      phase: 'ready',
      running: false,
      sync: 'complete',
      warnings: [],
    });
    expect(JSON.stringify(finalRow)).not.toContain('remote-secret');
  });

  it('creates v2 Relay pairing links for both local desktop and ready SSH hosts', async () => {
    const appDataDir = setupTempAppData([
      { id: 'ssh-1', label: 'Remote', host: 'remote.internal' },
    ]);
    const rpcCall = vi.fn(async (method: string, payload: { hostId: string }) => {
      expect(method).toBe('prepareSshHost');
      expect(payload).toEqual({ hostId: 'ssh-1' });
      return { ok: true, baseUrl: 'http://127.0.0.1:4999', token: 'ssh-bearer' };
    });
    const fetchImpl = vi.fn(async (_url: URL, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toMatchObject({ includeRelay: true, includeDirect: false });
      return Response.json({
        pairing: { id: 'pair_1', secret: 'sec_1', expiresAt: '2099-01-01T00:00:00Z', fingerprint: 'FP123' },
        server: {
          label: 'Test Host',
          candidates: [{ type: 'relay', serverId: 'srv_1', relayUrl: 'wss://relay.example.invalid/ws', hostEncPubJwk: {} }],
        },
      });
    });
    const adapter = createNshDesktopRemoteConnectionsAdapter({
      appDataDir,
      getLocalHost: () => ({ apiUrl: 'http://127.0.0.1:3456', clientToken: 'local-bearer' }),
      rpc: { call: rpcCall },
      fetchImpl,
    });

    const localPair = await adapter.pair({ label: 'Phone' });
    expect(localPair.fingerprint).toBe('FP123');
    const localPayload = JSON.parse(
      Buffer.from(new URL(localPair.url).searchParams.get('p')!, 'base64url').toString('utf8'),
    );
    expect(localPayload).toMatchObject({ v: 2, pairingId: 'pair_1', secret: 'sec_1', fingerprint: 'FP123' });
    expect(fetchImpl.mock.calls[0]?.[0]?.origin).toBe('http://127.0.0.1:3456');
    expect((fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization).toBe('Bearer local-bearer');

    const remotePair = await adapter.pair({ id: 'ssh-1', relayUrl: 'wss://relay.example.invalid/ws' });
    expect(remotePair.url).toMatch(/^yuri:\/\/connect\?v=2&p=/);
    expect(fetchImpl.mock.calls[1]?.[0]?.origin).toBe('http://127.0.0.1:4999');
    expect((fetchImpl.mock.calls[1]?.[1]?.headers as Record<string, string>).Authorization).toBe('Bearer ssh-bearer');

    await expect(adapter.pair({ id: 'unknown' })).rejects.toMatchObject({ code: 'instance_not_found', status: 404 });
  });
});
