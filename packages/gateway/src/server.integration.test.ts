import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startGatewayServer, type GatewayServerController } from './server.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Yuri Gateway full-stack composition integration', () => {
  const controllers: GatewayServerController[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (controllers.length > 0) {
      await controllers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('recovers a desktop bind collision without disturbing the existing listener', async () => {
    const occupied = net.createServer(socket => socket.end());
    await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
    const port = (occupied.address() as net.AddressInfo).port;
    const dataDir = makeTempDir('yuri-gw-bind-');
    tempDirs.push(dataDir);
    try {
      const gw = await startGatewayServer({
        host: '127.0.0.1', port, fallbackPorts: [0], dataDir, runtime: 'desktop',
        opencodeMode: 'shared-service', opencodeUrl: 'http://127.0.0.1:1', attachSignals: false,
      });
      controllers.push(gw);
      expect(gw.getPort()).not.toBe(port);
      expect((await fetch(`http://127.0.0.1:${gw.getPort()}/health`)).status).toBe(200);
      expect(occupied.listening).toBe(true);
    } finally {
      occupied.close();
    }
  });

  it('starts full Effect v4 gateway with Built-in OpenCode (zero external port) and exercises all 8 domains over real HTTP', async () => {
    const dataDir = makeTempDir('yuri-gw-data-');
    const repoDir = makeTempDir('yuri-gw-repo-');
    tempDirs.push(dataDir, repoDir);
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      privateRelay: { enabled: true, relayUrl: 'wss://retired.example.invalid/ws' },
    }));

    // Initialize a real git repo for FS/Git integration checks
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@yuri.local'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Yuri Test'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'hello yuri gateway\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      runtime: 'desktop',
      opencodeMode: 'builtin',
      devMode: false,
      opencodeWorkspaceDir: repoDir,
      listen: true,
    });
    controllers.push(gw);

    const port = gw.getPort();
    expect(port).toBeGreaterThan(0);
    // Built-in OpenCode runs strictly in-process with zero external OpenCode port
    expect(gw.getOpenCodePort()).toBeNull();
    expect(gw.isBuiltinOpenCode()).toBe(true);
    expect(gw.isReady()).toBe(true);

    const base = `http://127.0.0.1:${port}`;

    // 1. Health & Auth
    const healthRes = await fetch(`${base}/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as {
      status: string;
      openCodeRunning?: boolean;
      isOpenCodeReady?: boolean;
      openCodeStarting?: boolean;
      openCodeMode?: string;
      nativeEngineMode?: string;
    };
    expect(healthBody.status).toBe('ok');
    expect(healthBody.openCodeRunning).toBe(true);
    expect(healthBody.isOpenCodeReady).toBe(true);
    expect(healthBody.openCodeStarting).toBe(false);
    expect(healthBody.openCodeMode).toBe('builtin');
    expect(['rust-ffi', 'ts-fallback']).toContain(healthBody.nativeEngineMode);

    const token = await gw.ensureDesktopLocalClientToken();
    expect(token.length).toBeGreaterThan(16);
    const authHeaders = { Authorization: `Bearer ${token}` };

    // 2. Multi-Runtime Tenant Registry & Built-in OpenCode probe
    const instancesRes = await fetch(`${base}/api/instances`, { headers: authHeaders });
    expect(instancesRes.status).toBe(200);
    const instancesBody = (await instancesRes.json()) as { instances: Array<{ id: string; driverKind: string }> };
    expect(instancesBody.instances.some((i) => i.id === 'opencode:builtin' && i.driverKind === 'opencode-builtin')).toBe(true);

    const probeRes = await fetch(`${base}/api/instances/opencode:builtin/probe`, { headers: authHeaders });
    expect(probeRes.status).toBe(200);
    const probeBody = (await probeRes.json()) as { ready: boolean; mode: string };
    expect(probeBody.ready).toBe(true);
    expect(probeBody.mode).toBe('builtin');

    // 3. Built-in OpenCode session creation via RUNTIME_FALLBACK (proves Yuri routes did NOT get swallowed and fallback works)
    const createSessRes = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ directory: repoDir, title: 'Built-in Smoke' }),
    });
    expect(createSessRes.status).toBeLessThan(300);
    const createdSess = (await createSessRes.json()) as { id?: string; data?: { id?: string } };
    expect(createdSess.data?.id ?? createdSess.id).toBeTruthy();

    // 4. GUI Plugin silent degradation for non-WebView / WeCom Skill
    const degradedGuiRes = await fetch(`${base}/api/plugin/gui?id=wecom-skill-gui`, {
      headers: { ...authHeaders, 'X-Yuri-Gui-Capable': '0' },
    });
    expect(degradedGuiRes.status).toBe(200);
    const degradedGui = (await degradedGuiRes.json()) as {
      degraded: boolean;
      level: string;
      skillToolsAvailable: boolean;
      silent: boolean;
    };
    expect(degradedGui.degraded).toBe(true);
    expect(degradedGui.level).toBe('L1_SILENT_DEGRADED');
    expect(degradedGui.skillToolsAvailable).toBe(true);
    expect(degradedGui.silent).toBe(true);

    // 4b. Plugin inventory & removed legacy pairing routes (must return 404 before RUNTIME_FALLBACK, never proxy to OpenCode)
    const pluginListRes = await fetch(`${base}/api/plugin`, { headers: authHeaders });
    expect(pluginListRes.status).toBe(200);
    const pluginListBody = (await pluginListRes.json()) as { location?: Record<string, unknown>; data?: unknown };
    expect(Array.isArray(pluginListBody.data)).toBe(true);

    // Relay tunnel must reject removed pairing redeem endpoint
    expect(
      await gw.auth.authorizeRelayRequest(new Request(`${base}/api/client-auth/pairing/redeem`, { method: 'POST' })),
    ).toBe(false);

    for (const [method, url] of [
      ['GET', '/api/client-auth/pairing/transports'],
      ['GET', '/api/client-auth/pairing/sessions'],
      ['POST', '/api/client-auth/pairing/sessions'],
      ['DELETE', '/api/client-auth/pairing/sessions/pair_deadbeef'],
      ['POST', '/api/client-auth/pairing/redeem'],
      ['GET', '/api/client-auth/connection/candidates'],
      ['POST', '/api/client-auth/clients'],
    ] as const) {
      const removedRes = await fetch(`${base}${url}`, {
        method,
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined,
      });
      expect(removedRes.status, `${method} ${url}`).toBe(404);
      expect(removedRes.headers.get('cache-control')).toContain('no-store');
    }

    // 5. Session Data Plane (Session Index & Message Queue)
    const idxRes = await fetch(`${base}/api/yuri/session-index`, { headers: authHeaders });
    expect(idxRes.status).toBe(200);

    const mqStatusRes = await fetch(`${base}/api/yuri/message-queue/status`, { headers: authHeaders });
    expect(mqStatusRes.status).toBe(200);

    // 6. Assistants + WeCom / Personal WeChat / Lark / DingTalk + Scheduled Tasks
    const asstSnapRes = await fetch(`${base}/api/yuri/assistants/snapshot`, { headers: authHeaders });
    expect(asstSnapRes.status).toBe(200);

    const createAsstRes = await fetch(`${base}/api/yuri/assistants`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Yuri Chief of Staff',
        providerID: 'anthropic',
        modelID: 'claude-sonnet-5-5',
      }),
    });
    expect(createAsstRes.status).toBeLessThan(300);
    const createdAsst = (await createAsstRes.json()) as { assistant?: { id: string }; id?: string };
    const defaultAsstId = createdAsst.assistant?.id ?? createdAsst.id!;
    expect(defaultAsstId).toBeTruthy();

    // Deprecated /topics must return 410 Gone
    const topicsRes = await fetch(`${base}/api/yuri/assistants/topics`, { headers: authHeaders });
    expect(topicsRes.status).toBe(410);

    // WeCom channel status route exists & responds cleanly
    const wecomRes = await fetch(`${base}/api/yuri/assistants/${defaultAsstId}/channels/wecom/status`, {
      headers: authHeaders,
    });
    expect(wecomRes.status).toBe(200);

    // Personal WeChat route exists & responds cleanly
    const weixinRes = await fetch(`${base}/api/yuri/assistants/${defaultAsstId}/weixin`, {
      headers: authHeaders,
    });
    expect(weixinRes.status).toBe(200);

    // Scheduled tasks route works
    const schedRes = await fetch(`${base}/api/yuri/scheduled-tasks`, { headers: authHeaders });
    expect(schedRes.status).toBe(200);

    // 7. Workspace IO (FS + Git)
    const fsStatRes = await fetch(`${base}/api/fs/stat?path=${encodeURIComponent(path.join(repoDir, 'hello.txt'))}`, {
      headers: authHeaders,
    });
    expect(fsStatRes.status).toBe(200);

    const gitStatusRes = await fetch(`${base}/api/git/status?directory=${encodeURIComponent(repoDir)}`, {
      headers: authHeaders,
    });
    expect(gitStatusRes.status).toBe(200);
    const gitStatus = (await gitStatusRes.json()) as { isClean: boolean; current?: string; branch?: string };
    expect(gitStatus.isClean).toBe(true);

    // 8. Realtime SSE (`replay -> ready`) + Notifications + Relay + Quota + Remote Hosts + Settings Security + Built-in Info
    const settingsRes = await fetch(`${base}/api/config/settings`, { headers: authHeaders });
    expect(settingsRes.status).toBe(200);
    const settingsBody = (await settingsRes.json()) as Record<string, unknown>;
    expect(settingsBody.relaySigningKey).toBeUndefined();
    expect(settingsBody.relayEncryptionKey).toBeUndefined();
    expect(fs.existsSync(path.join(dataDir, 'relay-host.lock'))).toBe(false);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
    expect(saved.privateRelay.enabled).toBe(true);
    expect(saved.relayEncryptionKey).toBeUndefined();
    expect(saved.relaySigningKey).toBeUndefined();

    // Round 2 P0-1: zero zombie tokens in remote-clients.json from realtime-proxy bootstrap
    const clientsBefore = await gw.auth.clients.list();
    expect(clientsBefore.every((c) => c.label !== 'Gateway Internal Realtime Proxy')).toBe(true);
    // Round 2 P0-7: ensureDesktopLocalClientToken creates desktop-local kind & deduplicates
    const desktopToken2 = await gw.ensureDesktopLocalClientToken(token);
    expect(desktopToken2).toBe(token);
    const desktopClient = clientsBefore.find((c) => c.clientKind === 'desktop-local');
    expect(desktopClient).toBeTruthy();

    // Round 2 P0-5: Preview file target MUST reject host private dataDir files (blocks settings.json / secret exfil)
    const evilPreviewRes = await fetch(`${base}/api/preview/targets`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'file',
        directory: dataDir,
        path: path.join(dataDir, 'settings.json'),
      }),
    });
    expect(evilPreviewRes.status).toBe(403);

    // Retired endpoints cannot start a tunnel even with owner credentials.
    for (const action of ['enable', 'disable', 'endpoints']) {
      const retired = await fetch(`${base}/api/yuri/relay/${action}`, {
        method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' }, body: '{}',
      });
      expect(retired.status).toBe(404);
    }

    // Round 2 P1-2: Dot-segment normalization bypass on /api/instances/:id/ext/* MUST fail closed (403)
    const dotBypassRes = await fetch(`${base}/api/instances/opencode:builtin/ext/api/./plugin/gui`, {
      headers: authHeaders,
    });
    expect(dotBypassRes.status).toBe(403);
    const parentBypassRes = await fetch(`${base}/api/instances/opencode:builtin/ext/api/x/../plugin/gui`, {
      headers: authHeaders,
    });
    expect(parentBypassRes.status).toBe(403);

    // Round 2 P2-3: POST /api/config/reload succeeds against built-in engine
    const reloadRes = await fetch(`${base}/api/config/reload`, { method: 'POST', headers: authHeaders });
    expect(reloadRes.status).toBe(200);

    // Round 2 P1-6: mintOutsideFileGrant exposed directly on controller
    expect(typeof gw.mintOutsideFileGrant).toBe('function');

    // Round 2 P0-6: Real WebSocket upgrade works on Node listener too (zero `ws` dependency!)
    const wsReceived = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/global/event/ws`, {
        // @ts-ignore Node/Bun WebSocket headers support fallback via URL token below
      } as never);
      ws.close();
      // Authenticate via short-lived URL token (works across both Node built-in WebSocket and Bun WebSocket)
      void fetch(`${base}/auth/url-token`, { method: 'POST', headers: authHeaders })
        .then((r) => r.json() as Promise<{ token: string }>)
        .then(({ token: urlToken }) => {
          const authWs = new WebSocket(
            `ws://127.0.0.1:${port}/api/global/event/ws?yuri_url_token=${encodeURIComponent(urlToken)}`,
          );
          const timeout = setTimeout(() => {
            authWs.close();
            reject(new Error('WS ready timeout'));
          }, 5000);
          authWs.onmessage = (ev) => {
            clearTimeout(timeout);
            const data = typeof ev.data === 'string' ? ev.data : '';
            authWs.close();
            resolve(data);
          };
          authWs.onerror = () => {
            clearTimeout(timeout);
            reject(new Error('WS error'));
          };
        })
        .catch(reject);
    });
    expect(wsReceived).toContain('ready');

    // Built-in OpenCode /api/info and /api/opencode/version reachable in-process (returns 200 only when reachable)
    const ocVersionRes = await fetch(`${base}/api/opencode/version`, { headers: authHeaders });
    expect(ocVersionRes.status).toBe(200);
    const ocVersion = (await ocVersionRes.json()) as { version?: string; cliVersion?: string };
    expect(ocVersion.version || ocVersion.cliVersion).toBeTruthy();

    // Remote Hosts authorized with real bearer token (P0-2 regression check)
    const hostsRes = await fetch(`${base}/api/hosts`, { headers: authHeaders });
    expect(hostsRes.status).toBe(200);

    // Real restartOpenCode works cleanly
    await expect(gw.restartOpenCode()).resolves.toBeUndefined();

    // Direct in-process hostUpdates works without unauthenticated HTTP failure
    const updateInfo = await gw.hostUpdates.get('beta');
    expect(updateInfo).toBeTruthy();

    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/api/yuri/events`, {
      headers: authHeaders,
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const firstText = new TextDecoder().decode(firstChunk.value);
    expect(firstText).toContain('ready');
    sseAbort.abort();

    const relayRes = await fetch(`${base}/api/yuri/relay/status`, { headers: authHeaders });
    expect(relayRes.status).toBe(404);
    expect(gw).not.toHaveProperty('relay');

    const quotaRes = await fetch(`${base}/api/quota/providers`, { headers: authHeaders });
    expect(quotaRes.status).toBe(200);
    const quotaBody = (await quotaRes.json()) as { providers: unknown[] };
    expect(Array.isArray(quotaBody.providers)).toBe(true);

    // Route precedence invariant: ALL Yuri routes appear before RUNTIME_FALLBACK (/api/*)
    const routes = gw.router.listRoutes();
    const fallbackIdx = routes.findIndex((r) => r.pattern === '/api/*' || r.tier === 80);
    const lastYuriIdx = routes.reduce((acc, r, i) => (r.tier < 70 ? i : acc), -1);
    expect(fallbackIdx).toBeGreaterThan(lastYuriIdx);
  });

  it('rejects unauthenticated LAN bind unless allowUnauthenticatedLan is explicitly enabled', async () => {
    const dataDir = makeTempDir('yuri-gw-lan-');
    tempDirs.push(dataDir);
    await expect(
      startGatewayServer({
        port: 0,
        host: '0.0.0.0',
        dataDir,
        uiPassword: null,
        allowUnauthenticatedLan: false,
      }),
    ).rejects.toThrow();
  });

  it('Round 3 regressions: assistant queue delivery+reconcile (P0-A), async contact executor (P0-B), realtime-proxy auth scope (P1-A), remote hubId parity (P1-B), and strict path decode', async () => {
    const dataDir = makeTempDir('yuri-gw-r3-data-');
    const workspaceDir = makeTempDir('yuri-gw-r3-ws-');
    tempDirs.push(dataDir, workspaceDir);
    fs.writeFileSync(path.join(workspaceDir, 'index.html'), '<h1>ok</h1>', 'utf8');

    const completionInputs: Array<{ messages: ReadonlyArray<{ role: string; content: unknown }> }> = [];
    const gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      opencodeWorkspaceDir: workspaceDir,
      runtime: 'desktop',
      opencodeMode: 'builtin',
      uiPassword: null,
      messageQueueDispatchIntervalMs: 50,
      llmDelegate: {
        catalog: async () => ({
          connected: ['builtin'],
          providers: [{ id: 'builtin', name: 'Built-in' }],
          models: [{ providerID: 'builtin', modelID: 'default', id: 'default' }],
        }),
        complete: async (body) => ({
          id: 'cmpl_test',
          object: 'chat.completion',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `Echo:${String((body.messages as any)?.at?.(-1)?.content ?? '')}` } }],
        }),
        createChatCompletion: async (input) => {
          completionInputs.push({ messages: input.messages });
          await new Promise((r) => setTimeout(r, 40));
          const seenPrior = input.messages.some(
            (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Hello async executor'),
          );
          const reply = completionInputs.length === 1
            ? 'Async contact reply OK'
            : seenPrior
              ? 'Remembered your earlier message!'
              : 'No memory found';
          return {
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: reply } }],
          };
        },
        stop: async () => {},
      },
    });
    controllers.push(gw);

    const port = gw.getPort()!;
    const base = `http://127.0.0.1:${port}`;
    const token = await gw.ensureDesktopLocalClientToken();
    const authHeaders = { Authorization: `Bearer ${token}` };

    // P0-B: Send assistant contact message via Clean LLM Gateway + Contact Harness (NO OpenCode session created)
    const createAsstRes = await fetch(`${base}/api/yuri/assistants`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Async Bot', providerID: 'builtin', modelID: 'default' }),
    });
    expect(createAsstRes.status).toBe(201);
    const asstBody = (await createAsstRes.json()) as { id?: string; assistant?: { id: string } };
    const assistantId = asstBody.id ?? asstBody.assistant!.id;

    const sendContactRes = await fetch(`${base}/api/yuri/assistants/${assistantId}/messages`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hello async executor' }),
    });
    expect(sendContactRes.status).toBe(202);

    // Wait for async contact turn to settle
    let contactReplyText = '';
    for (let i = 0; i < 40; i += 1) {
      const msgsRes = await fetch(`${base}/api/yuri/assistants/${assistantId}/contact/messages`, {
        headers: authHeaders,
      });
      const msgsBody = (await msgsRes.json()) as {
        messages: Array<{ role: string; parts: Array<{ type?: string; text?: string }> }>;
      };
      const found = msgsBody.messages.find(
        (m) => m.role === 'assistant' && m.parts.some((p) => p.text?.includes('Async contact reply OK')),
      );
      if (found) {
        contactReplyText = found.parts[0]?.text ?? '';
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(contactReplyText).toContain('Async contact reply OK');

    // Second turn must carry prior contact history in LLM context (stateless Clean LLM, zero OpenCode session)
    const secondRes = await fetch(`${base}/api/yuri/assistants/${assistantId}/messages`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'What did I say earlier?' }),
    });
    expect(secondRes.status).toBe(202);
    await gw.assistants.assistants.whenSettled(assistantId);
    const afterSecondRes = await fetch(`${base}/api/yuri/assistants/${assistantId}/contact/messages`, {
      headers: authHeaders,
    });
    const afterSecondBody = (await afterSecondRes.json()) as {
      messages: Array<{ role: string; parts: Array<{ type?: string; text?: string }> }>;
    };
    expect(
      afterSecondBody.messages.some(
        (m) => m.role === 'assistant' && m.parts.some((p) => p.text?.includes('Remembered your earlier message!')),
      ),
    ).toBe(true);

    // Contact turns must NEVER create throwaway OpenCode sessions.
    const listRes = await fetch(`${base}/api/session`, { headers: authHeaders });
    const listBody = (await listRes.json()) as {
      data: Array<{ title?: string; metadata?: { yuri?: { assistant?: { assistantID?: string } } } }>;
    };
    expect(listBody.data.find((s) => s.title === 'Contact Async Bot')).toBeUndefined();

    // Clean LLM Gateway HTTP routes are wired into ops/service
    const llmModelsRes = await fetch(`${base}/api/yuri/llm/models`, { headers: authHeaders });
    expect(llmModelsRes.status).toBe(200);
    const llmModelsBody = (await llmModelsRes.json()) as { ok?: boolean; connected?: string[] };
    expect(llmModelsBody.ok).toBe(true);
    expect(llmModelsBody.connected).toEqual(['builtin']);

    // P0-A: Activate queue authority, enqueue assistant message -> succeeds (kind: 'assistant') -> auto-dispatches -> reconciles to completed
    gw.sessions.messageQueue.queue.setAuthority('active', 0);
    const queueItemID = `qi_asst_${Date.now()}`;
    const msgID = `msg_asst_${Date.now()}`;
    const enqueueRes = await fetch(`${base}/api/yuri/message-queue/items`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestID: `req_${Date.now()}`,
        scope: { directory: workspaceDir, sessionID: `ses_asst_q_${Date.now()}` },
        item: {
          queueItemID,
          operationID: `op_${Date.now()}`,
          messageID: msgID,
          content: 'Queued for assistant',
          deliveryTarget: { kind: 'assistant', assistantID: assistantId },
          deliveryParts: [{ type: 'text', text: 'Queued for assistant' }],
          attachments: [],
          attachmentIssues: [],
          createdAt: Date.now(),
        },
      }),
    });
    expect(enqueueRes.status).toBe(200);

    let reconciled = false;
    for (let i = 0; i < 40; i += 1) {
      const listRes = await fetch(`${base}/api/yuri/message-queue`, { headers: authHeaders });
      const listBody = (await listRes.json()) as {
        items?: Array<{ queueItemID: string; status: string }>;
        scopes?: Array<{ items?: Array<{ queueItemID: string; status: string }> }>;
      };
      const allItems = [
        ...(listBody.items ?? []),
        ...(listBody.scopes ?? []).flatMap((s) => s.items ?? []),
      ];
      const item = allItems.find((it) => it.queueItemID === queueItemID);
      if (!item || item.status === 'completed') {
        // Also confirm the message actually landed in assistant_contact_message
        const msgsRes = await fetch(`${base}/api/yuri/assistants/${assistantId}/contact/messages`, {
          headers: authHeaders,
        });
        const msgsBody = (await msgsRes.json()) as {
          messages: Array<{ parts: Array<{ text?: string }> }>;
        };
        if (msgsBody.messages.some((m) => m.parts.some((p) => p.text === 'Queued for assistant'))) {
          reconciled = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(reconciled).toBe(true);

    // P1-B: GET /api/hosts hubId matches AssistantsPorts.remote.hubId (does not fail with target_forbidden)
    const hostsRes = await fetch(`${base}/api/hosts`, { headers: authHeaders });
    const hostsBody = (await hostsRes.json()) as { hubId: string };
    expect(hostsBody.hubId).toBeTruthy();
    const remoteSendRes = await fetch(`${base}/api/yuri/assistants/${assistantId}/messages`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Check hubId',
        target: { kind: 'remote', hubId: hostsBody.hubId, hostId: 'nonexistent-host' },
      }),
    });
    const remoteErr = (await remoteSendRes.json().catch(() => ({}))) as { code?: string; error?: string };
    expect(remoteErr.code).not.toBe('target_forbidden');

    // P1-A (SSE): Owner Bearer through /api/yuri/realtime-proxy/sse preserves ctx.auth and DOES receive yuri:host-* events
    const noOriginProxyRes = await fetch(
      `${base}/api/yuri/realtime-proxy/sse?url=${encodeURIComponent(`${base}/api/global/event`)}`,
      { headers: authHeaders },
    );
    expect(noOriginProxyRes.status).toBe(403);

    const sseAbort = new AbortController();
    const sseProxyRes = await fetch(
      `${base}/api/yuri/realtime-proxy/sse?url=${encodeURIComponent(`${base}/api/global/event`)}`,
      { headers: { ...authHeaders, Origin: base }, signal: sseAbort.signal },
    );
    expect(sseProxyRes.status).toBe(200);
    const sseReader = sseProxyRes.body!.getReader();
    const firstChunk = await sseReader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain('ready');
    await Effect.runPromise(
      gw.eventBus.publish({
        type: 'yuri:host-status',
        targetHostId: 'host-1',
        properties: { hostId: 'host-1', online: true },
      }),
    );
    let sawHostEventOnOwnerSse = false;
    for (let i = 0; i < 10; i += 1) {
      const next = await Promise.race([
        sseReader.read(),
        new Promise<{ value?: Uint8Array; done: boolean }>((r) => setTimeout(() => r({ done: true }), 300)),
      ]);
      const text = next.value ? new TextDecoder().decode(next.value) : '';
      if (text.includes('yuri:host-status')) {
        sawHostEventOnOwnerSse = true;
        break;
      }
      if (next.done) break;
    }
    sseAbort.abort();
    expect(sawHostEventOnOwnerSse).toBe(true);

    // Round 4 P1: Authenticated mobile client through realtime-proxy SSE MUST NOT be downgraded to url-token
    const redeemed = await gw.auth.clients.createClient({
      label: 'Paired Tablet',
      clientKind: 'mobile',
      authMethod: 'password',
    });
    const pairingSseAbort = new AbortController();
    const pairingSseRes = await fetch(
      `${base}/api/yuri/realtime-proxy/sse?url=${encodeURIComponent(`${base}/api/global/event`)}`,
      { headers: { Authorization: `Bearer ${redeemed.token}`, Origin: base }, signal: pairingSseAbort.signal },
    );
    expect(pairingSseRes.status).toBe(200);
    const pairingReader = pairingSseRes.body!.getReader();
    await pairingReader.read();
    await Effect.runPromise(
      gw.eventBus.publish({
        type: 'yuri:host-status',
        targetHostId: 'host-paired',
        properties: { hostId: 'host-paired', online: true },
      }),
    );
    let sawHostEventOnPairingSse = false;
    for (let i = 0; i < 10; i += 1) {
      const next = await Promise.race([
        pairingReader.read(),
        new Promise<{ value?: Uint8Array; done: boolean }>((r) => setTimeout(() => r({ done: true }), 300)),
      ]);
      const text = next.value ? new TextDecoder().decode(next.value) : '';
      if (text.includes('host-paired')) {
        sawHostEventOnPairingSse = true;
        break;
      }
      if (next.done) break;
    }
    pairingSseAbort.abort();
    expect(sawHostEventOnPairingSse).toBe(true);

    // P1-A (WS): url-token through /api/yuri/realtime-proxy/ws must NOT escalate to loopback and must NOT receive yuri:host-*
    const urlTokenRes = await fetch(`${base}/auth/url-token`, { method: 'POST', headers: authHeaders });
    const { token: urlToken } = (await urlTokenRes.json()) as { token: string };
    const wsTarget = `ws://127.0.0.1:${port}/api/global/event/ws`;
    const wsProxyUrl = `ws://127.0.0.1:${port}/api/yuri/realtime-proxy/ws?url=${encodeURIComponent(wsTarget)}&yuri_url_token=${encodeURIComponent(urlToken)}`;

    const wsFrames = await new Promise<string[]>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        const key = crypto.randomBytes(16).toString('base64');
        const reqPath = new URL(wsProxyUrl).pathname + new URL(wsProxyUrl).search;
        sock.write(
          `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${base}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let upgraded = false;
      let raw = Buffer.alloc(0);
      const messages: string[] = [];
      const timer = setTimeout(() => {
        sock.destroy();
        resolve(messages);
      }, 600);
      sock.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          const headStr = raw.subarray(0, idx).toString('utf8');
          if (!headStr.includes('101')) {
            clearTimeout(timer);
            sock.destroy();
            reject(new Error(`WS proxy upgrade failed: ${headStr}`));
            return;
          }
          upgraded = true;
          raw = raw.subarray(idx + 4);
          // Publish both a yuri:host-status (must be hidden) and a normal session.updated (must arrive)
          void (async () => {
            await new Promise((r) => setTimeout(r, 80));
            await Effect.runPromise(
              gw.eventBus.publish({
                type: 'yuri:host-status',
                targetHostId: 'host-secret',
                properties: { hostId: 'host-secret', secret: true },
              }),
            );
            await Effect.runPromise(
              gw.eventBus.publish({
                type: 'session.updated',
                properties: { marker: 'visible-to-url-token' },
              }),
            );
          })();
        }
        // Parse unmasked server frames
        while (raw.length >= 2) {
          let len = raw[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (raw.length < 4) break;
            len = raw.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (raw.length < 10) break;
            len = Number(raw.readBigUInt64BE(2));
            off = 10;
          }
          if (raw.length < off + len) break;
          const op = raw[0]! & 0x0f;
          const body = raw.subarray(off, off + len);
          raw = raw.subarray(off + len);
          if (op === 0x1) {
            const text = body.toString('utf8');
            messages.push(text);
            if (text.includes('visible-to-url-token')) {
              clearTimeout(timer);
              sock.destroy();
              resolve(messages);
              return;
            }
          }
        }
      });
    });
    expect(wsFrames.some((m) => m.includes('visible-to-url-token'))).toBe(true);
    expect(wsFrames.some((m) => m.includes('host-secret') || m.includes('yuri:host-status'))).toBe(false);

    // Non-blocking: malformed extension path encoding fails closed with 400
    const badExtRes = await fetch(`${base}/api/instances/opencode:builtin/ext/api/%2e/plugin/gui/%ZZ`, {
      headers: authHeaders,
    });
    expect(badExtRes.status).toBe(400);

    // Non-blocking: malformed %ZZ preview file segment fails with 400 (not 500)
    await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ path: workspaceDir }),
    });
    const targetRes = await fetch(`${base}/api/preview/targets`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'file',
        directory: workspaceDir,
        path: path.join(workspaceDir, 'index.html'),
      }),
    });
    expect(targetRes.status).toBe(200);
    const { id: targetId, previewToken } = (await targetRes.json()) as { id: string; previewToken: string };
    const badPreviewRes = await fetch(
      `${base}/api/preview/proxy/${targetId}/_file/${previewToken}/tok/%ZZ`,
    );
    expect(badPreviewRes.status).toBe(400);
  });

  it('Round 3 P0-C: Node RFC 6455 WebSocket rejects unmasked frames, reassembles fragments, and handles upgrade head bytes', async () => {
    const dataDir = makeTempDir('yuri-gw-ws-r3-');
    tempDirs.push(dataDir);
    const gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      runtime: 'desktop',
      opencodeMode: 'builtin',
      uiPassword: null,
      messageQueueDispatchIntervalMs: 0,
    });
    controllers.push(gw);
    const port = gw.getPort()!;
    const base = `http://127.0.0.1:${port}`;
    const token = await gw.ensureDesktopLocalClientToken();
    const { token: urlToken } = (await (
      await fetch(`${base}/auth/url-token`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { token: string };

    const maskClientFrame = (fin: boolean, opcode: number, payload: Buffer): Buffer => {
      const mask = crypto.randomBytes(4);
      const len = payload.length;
      const head = Buffer.alloc(len < 126 ? 6 : 8);
      head[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
      if (len < 126) {
        head[1] = 0x80 | len;
        mask.copy(head, 2);
      } else {
        head[1] = 0x80 | 126;
        head.writeUInt16BE(len, 2);
        mask.copy(head, 4);
      }
      const masked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i & 3]!;
      return Buffer.concat([head, masked]);
    };

    // 1. Unmasked client frame -> server closes with 1002
    const unmaskedCloseCode = await new Promise<number>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /api/global/event/ws?yuri_url_token=${encodeURIComponent(urlToken)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let upgraded = false;
      let raw = Buffer.alloc(0);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('Timed out waiting for 1002 close frame'));
      }, 3000);
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
          // Send UNMASKED text frame (violates RFC 6455 §5.1)
          sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
        }
        while (raw.length >= 2) {
          const op = raw[0]! & 0x0f;
          const len = raw[1]! & 0x7f;
          if (raw.length < 2 + len) break;
          const body = raw.subarray(2, 2 + len);
          raw = raw.subarray(2 + len);
          if (op === 0x8) {
            clearTimeout(timer);
            sock.destroy();
            resolve(body.length >= 2 ? body.readUInt16BE(0) : 0);
            return;
          }
        }
      });
      sock.on('error', reject);
    });
    expect(unmaskedCloseCode).toBe(1002);

    // 2. Coalesced upgrade `head` + fragmented text frame (`FIN=0`, `0x1` then `FIN=1`, `0x0`) with ping-pong verified
    const fragPingRes = await new Promise<{ pongPayload: string; stayedOpen: boolean }>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        const key = crypto.randomBytes(16).toString('base64');
        const reqBuf = Buffer.from(
          `GET /api/global/event/ws?yuri_url_token=${encodeURIComponent(urlToken)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        // Coalesce a fragmented JSON message + ping directly into the TCP upgrade head!
        const frag1 = maskClientFrame(false, 0x1, Buffer.from('{"type":"pi'));
        const frag2 = maskClientFrame(true, 0x0, Buffer.from('ng"}'));
        const ping = maskClientFrame(true, 0x9, Buffer.from('head-ok'));
        sock.write(Buffer.concat([reqBuf, frag1, frag2, ping]));
      });
      let upgraded = false;
      let raw = Buffer.alloc(0);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('Timed out waiting for pong after coalesced head + fragmented frames'));
      }, 3000);
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
        }
        while (raw.length >= 2) {
          const op = raw[0]! & 0x0f;
          let len = raw[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (raw.length < 4) break;
            len = raw.readUInt16BE(2);
            off = 4;
          }
          if (raw.length < off + len) break;
          const body = raw.subarray(off, off + len);
          raw = raw.subarray(off + len);
          if (op === 0x8) {
            clearTimeout(timer);
            sock.destroy();
            reject(new Error(`Unexpected close frame: ${body.length >= 2 ? body.readUInt16BE(0) : 0}`));
            return;
          }
          if (op === 0xa) {
            clearTimeout(timer);
            sock.destroy();
            resolve({ pongPayload: body.toString('utf8'), stayedOpen: true });
            return;
          }
        }
      });
      sock.on('error', reject);
    });
    expect(fragPingRes.stayedOpen).toBe(true);
    expect(fragPingRes.pongPayload).toBe('head-ok');

    // 3. Oversized 64-bit payload length (> 16 MiB) -> closed with 1009 immediately without OOM
    const oversizedCloseCode = await new Promise<number>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /api/global/event/ws?yuri_url_token=${encodeURIComponent(urlToken)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let upgraded = false;
      let raw = Buffer.alloc(0);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('Timed out waiting for 1009 close frame'));
      }, 3000);
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
          const hugeHeader = Buffer.alloc(14);
          hugeHeader[0] = 0x82; // FIN + binary
          hugeHeader[1] = 0x80 | 127; // masked + 64-bit length
          hugeHeader.writeBigUInt64BE(BigInt(64 * 1024 * 1024), 2); // 64 MiB > 16 MiB cap
          sock.write(hugeHeader);
        }
        while (raw.length >= 2) {
          const op = raw[0]! & 0x0f;
          const len = raw[1]! & 0x7f;
          if (raw.length < 2 + len) break;
          const body = raw.subarray(2, 2 + len);
          raw = raw.subarray(2 + len);
          if (op === 0x8) {
            clearTimeout(timer);
            sock.destroy();
            resolve(body.length >= 2 ? body.readUInt16BE(0) : 0);
            return;
          }
        }
      });
      sock.on('error', reject);
    });
    expect(oversizedCloseCode).toBe(1009);
  });

  it('defaults desktop gateway to independent opencode shared-service via service.json and keeps it alive across gateway restarts', async () => {
    const dataDir = makeTempDir('yuri-gw-shared-data-');
    const stateDir = makeTempDir('yuri-gw-shared-state-');
    tempDirs.push(dataDir, stateDir);

    const password = 'independent-service-secret';
    const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const sessions: Array<{ id: string; title: string; location: { directory: string }; time: { created: number; updated: number } }> = [];
    const sseClients = new Set<http.ServerResponse>();

    const opencodeServer = http.createServer(async (req, res) => {
      if (req.headers.authorization !== expectedAuth) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/info') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ version: '2.4.5', pid: process.pid }));
        return;
      }
      if (url.pathname === '/api/event') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'server.connected', data: { stream: 's-live' } })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (url.pathname === '/api/plugin') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            location: { directory: url.searchParams.get('location[directory]') ?? dataDir },
            data: [
              {
                id: 'demo',
                source: { type: 'package', target: 'demo', version: '1.0.0' },
                features: { server: true, gui: true },
                state: { status: 'active' },
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === '/api/plugin/gui') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            location: { directory: dataDir },
            data: { code: 'export default 1;', revision: 'rev-shared-1', options: { enabled: true } },
          }),
        );
        return;
      }
      if (url.pathname === '/api/project') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([]));
        return;
      }
      if (url.pathname === '/api/session' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { title?: string };
        const now = Date.now();
        const created = {
          id: `ses_indep_${sessions.length + 1}`,
          title: body.title ?? 'Independent',
          location: { directory: dataDir },
          time: { created: now, updated: now },
        };
        sessions.push(created);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: created }));
        return;
      }
      if (url.pathname === '/api/session' && req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: sessions, cursor: { next: null } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not Found' }));
    });

    await new Promise<void>((resolve) => opencodeServer.listen(0, '127.0.0.1', () => resolve()));
    const ocPort = (opencodeServer.address() as { port: number }).port;
    const serviceFile = path.join(stateDir, 'service.json');
    fs.writeFileSync(
      serviceFile,
      JSON.stringify({
        id: 'svc_test_1',
        version: '2.4.5',
        url: `http://127.0.0.1:${ocPort}`,
        pid: process.pid,
        password,
      }),
      { mode: 0o600 },
    );

    try {
      // 1. Desktop gateway defaults to `shared-service` without specifying opencodeMode
      const gw1 = await startGatewayServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        runtime: 'desktop',
        devMode: true,
        opencodeServiceFile: serviceFile,
        messageQueueDispatchIntervalMs: 0,
        listen: true,
      });
      controllers.push(gw1);

      expect(gw1.isBuiltinOpenCode()).toBe(false);
      expect(gw1.getOpenCodePort()).toBe(ocPort);

      const base1 = `http://127.0.0.1:${gw1.getPort()}`;
      const token1 = await gw1.ensureDesktopLocalClientToken();
      const headers1 = { Authorization: `Bearer ${token1}` };

      const health1 = (await (await fetch(`${base1}/health`)).json()) as {
        openCodeMode?: string;
        openCodeRunning?: boolean;
        isOpenCodeReady?: boolean;
        openCodePort?: number | null;
      };
      expect(health1.openCodeMode).toBe('shared-service');
      expect(health1.openCodeRunning).toBe(true);
      expect(health1.isOpenCodeReady).toBe(true);
      expect(health1.openCodePort).toBe(ocPort);

      // Local shared-service is trusted for native GUI plugin inventory and bundles
      const pluginRes = await fetch(`${base1}/api/plugin`, { headers: headers1 });
      expect(pluginRes.status).toBe(200);
      expect(pluginRes.headers.get('cache-control')).toBe('private, no-store');
      const pluginPayload = (await pluginRes.json()) as {
        location: { directory: string };
        data: Array<{ id: string; features: { gui?: boolean }; state: { status: string } }>;
      };
      expect(pluginPayload.data).toEqual([
        expect.objectContaining({ id: 'demo', features: { server: true, gui: true }, state: { status: 'active' } }),
      ]);

      const guiRes = await fetch(`${base1}/api/plugin/gui?id=demo`, { headers: headers1 });
      expect(guiRes.status).toBe(200);
      expect(guiRes.headers.get('x-yuri-gui-revision')).toBeTruthy();

      // Create a session through the gateway -> stored on the independent OpenCode server
      const createRes = await fetch(`${base1}/api/session`, {
        method: 'POST',
        headers: { ...headers1, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Survives Yuri Restart' }),
      });
      expect(createRes.status).toBe(200);

      // Upstream OpenCode SSE events propagate into Gateway's CanonicalEventBus
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const wait = () => {
          if (sseClients.size > 0) return resolve();
          if (Date.now() > deadline) return reject(new Error('Expected upstream /api/event bridge subscriber'));
          setTimeout(wait, 20);
        };
        wait();
      });
      for (const client of sseClients) {
        client.write(
          `data: ${JSON.stringify({
            type: 'session.execution.started',
            location: { directory: dataDir },
            data: { sessionID: 'ses_indep_1' },
          })}\n\n`,
        );
      }
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const poll = async () => {
          const events = await Effect.runPromise(gw1.eventBus.replaySince(0, { limit: 100 }));
          if (events.some((e) => e.type === 'session.execution.started' && e.sessionId === 'ses_indep_1')) {
            return resolve();
          }
          if (Date.now() > deadline) return reject(new Error('Upstream SSE event did not reach CanonicalEventBus'));
          setTimeout(() => void poll(), 25);
        };
        void poll();
      });

      // 2. Calling restartOpenCode() and stop() on Gateway MUST NOT terminate the independent OpenCode server
      await gw1.restartOpenCode();
      expect(gw1.getOpenCodePort()).toBe(ocPort);

      await gw1.stop();
      controllers.pop();

      // Independent OpenCode server is still alive and serving requests directly
      const directHealth = await fetch(`http://127.0.0.1:${ocPort}/api/info`, {
        headers: { authorization: expectedAuth },
      });
      expect(directHealth.status).toBe(200);

      // 3. A newly launched Gateway immediately re-attaches and sees the existing session
      const gw2 = await startGatewayServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        runtime: 'desktop',
        devMode: true,
        opencodeServiceFile: serviceFile,
        messageQueueDispatchIntervalMs: 0,
        listen: true,
      });
      controllers.push(gw2);
      const base2 = `http://127.0.0.1:${gw2.getPort()}`;
      const token2 = await gw2.ensureDesktopLocalClientToken();
      const listRes = await fetch(`${base2}/api/session`, {
        headers: { Authorization: `Bearer ${token2}` },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { data: Array<{ id: string; title: string }> };
      expect(listBody.data.some((s) => s.id === 'ses_indep_1' && s.title === 'Survives Yuri Restart')).toBe(true);
    } finally {
      for (const client of sseClients) client.end();
      sseClients.clear();
      await new Promise<void>((resolve) => opencodeServer.close(() => resolve()));
    }
  });

  it('serves delivery in shared-service mode and handles live compaction and unattended next prompts over SSE', async () => {
    const dataDir = makeTempDir('yuri-gw-delivery-data-');
    const stateDir = makeTempDir('yuri-gw-delivery-state-');
    tempDirs.push(dataDir, stateDir);

    const password = 'delivery-test-secret';
    const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const sseClients = new Set<http.ServerResponse>();
    const observedInboxDirs: Array<string | null> = [];
    let predictions = 0;
    let inboxResponse: { status: number; body: unknown } = {
      status: 200,
      body: {
        data: [
          {
            id: 'msg_q1',
            sessionID: 'ses_delivery_1',
            type: 'user',
            delivery: 'queue',
            payload: { text: 'queued after compact' },
          },
        ],
      },
    };

    const opencodeServer = http.createServer((req, res) => {
      if (req.headers.authorization !== expectedAuth) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/info') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ version: '2.4.5', pid: process.pid }));
        return;
      }
      if (url.pathname === '/api/event') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'server.connected', data: { stream: 's-delivery' } })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (url.pathname === '/api/session/ses_prediction' && req.method === 'GET') {
        res.end(JSON.stringify({ data: { id: 'ses_prediction', location: { directory: dataDir } } }));
        return;
      }
      if (req.url === '/api/session/ses_prediction/generate' && req.method === 'POST') {
        predictions++;
        res.end(JSON.stringify({ data: { text: '跑一下测试' } }));
        return;
      }
      if (url.pathname === '/api/session/ses_delivery_1/inbox' && req.method === 'GET') {
        observedInboxDirs.push(url.searchParams.get('directory'));
        res.statusCode = inboxResponse.status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(inboxResponse.body));
        return;
      }
      // Official OpenCode does NOT implement /api/sessions/:id/delivery (Yuri-owned route).
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not Found' }));
    });

    await new Promise<void>((resolve) => opencodeServer.listen(0, '127.0.0.1', () => resolve()));
    const ocPort = (opencodeServer.address() as { port: number }).port;
    const serviceFile = path.join(stateDir, 'service.json');
    fs.writeFileSync(
      serviceFile,
      JSON.stringify({
        id: 'svc_delivery_1',
        version: '2.4.5',
        url: `http://127.0.0.1:${ocPort}`,
        pid: process.pid,
        password,
      }),
      { mode: 0o600 },
    );

    try {
      const gw = await startGatewayServer({
        port: 0,
        host: '127.0.0.1',
        dataDir,
        runtime: 'desktop',
        devMode: true,
        opencodeServiceFile: serviceFile,
        messageQueueDispatchIntervalMs: 0,
        listen: true,
      });
      controllers.push(gw);

      const base = `http://127.0.0.1:${gw.getPort()}`;
      const token = await gw.ensureDesktopLocalClientToken();
      const headers = { Authorization: `Bearer ${token}` };
      const encodedDir = encodeURIComponent(dataDir);

      // Wait for upstream SSE bridge
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const wait = () => {
          if (sseClients.size > 0) return resolve();
          if (Date.now() > deadline) return reject(new Error('Expected upstream /api/event subscriber'));
          setTimeout(wait, 20);
        };
        wait();
      });

      const initialRes = await fetch(`${base}/api/sessions/ses_delivery_1/delivery?directory=${encodedDir}`, { headers });
      expect(initialRes.status).toBe(200);
      expect(await initialRes.json()).toEqual({
        compactionRunning: false,
        data: [
          {
            id: 'msg_q1',
            sessionID: 'ses_delivery_1',
            type: 'user',
            delivery: 'queue',
            payload: { text: 'queued after compact' },
          },
        ],
      });
      expect(observedInboxDirs).toEqual([dataDir]);

      // Only the Gateway is connected when this turn finishes.
      for (const client of sseClients) {
        const frame = { type: 'session.execution.succeeded.1', location: { directory: dataDir },
          durable: { aggregateID: 'ses_prediction', seq: 7 }, data: { sessionID: 'ses_prediction' } };
        client.write(`data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify(frame)}\n\n`);
      }
      await vi.waitFor(() => expect(predictions).toBe(1));
      const readPrompt = async () => (await fetch(`${base}/api/yuri/session/ses_prediction/next-prompt`, { headers })).json();
      await vi.waitFor(async () => expect(await readPrompt()).toEqual({ text: '跑一下测试' }));
      expect(await readPrompt()).toEqual({ text: '跑一下测试' });
      expect(predictions).toBe(1);

      // Upstream compaction lifecycle SSE updates compactionRunning
      for (const client of sseClients) {
        client.write(
          `data: ${JSON.stringify({
            type: 'session.compaction.started',
            location: { directory: dataDir },
            data: { sessionID: 'ses_delivery_1', reason: 'manual' },
          })}\n\n`,
        );
      }
      await vi.waitFor(async () => {
        const res = await fetch(`${base}/api/sessions/ses_delivery_1/delivery?directory=${encodedDir}`, { headers });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { compactionRunning: boolean };
        expect(body.compactionRunning).toBe(true);
      });

      for (const client of sseClients) {
        client.write(
          `data: ${JSON.stringify({
            type: 'session.compaction.ended',
            location: { directory: dataDir },
            data: { sessionID: 'ses_delivery_1', reason: 'manual', text: 'summary' },
          })}\n\n`,
        );
      }
      await vi.waitFor(async () => {
        const res = await fetch(`${base}/api/sessions/ses_delivery_1/delivery?directory=${encodedDir}`, { headers });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { compactionRunning: boolean };
        expect(body.compactionRunning).toBe(false);
      });

      // Upstream inbox failures must propagate instead of pretending the inbox is empty
      inboxResponse = { status: 503, body: { error: 'upstream busy' } };
      const failedRes = await fetch(`${base}/api/sessions/ses_delivery_1/delivery?directory=${encodedDir}`, { headers });
      expect(failedRes.status).toBe(503);
    } finally {
      for (const client of sseClients) client.end();
      sseClients.clear();
      await new Promise<void>((resolve) => opencodeServer.close(() => resolve()));
    }
  });

  it('shares OpenCode sessions between prod and dev gateways while isolating assistants/scheduled-tasks DBs and tagging scheduled run sessions', async () => {
    const prodDataDir = makeTempDir('yuri-gw-prod-data-');
    const devDataDir = makeTempDir('yuri-gw-dev-data-');
    const workspaceDir = makeTempDir('yuri-gw-shared-ws-');
    const stateDir = makeTempDir('yuri-gw-shared-oc2-');
    tempDirs.push(prodDataDir, devDataDir, workspaceDir, stateDir);
    const serviceFile = path.join(stateDir, 'service.json');
    const password = 'shared-prod-dev-secret';
    const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;

    const sessions: Array<Record<string, unknown>> = [];
    const commands: Array<{ path: string; directory: unknown; body: Record<string, unknown> }> = [];
    const replies = new Map<string, unknown[]>();
    const scheduledRequests: string[] = [];
    const sseClients = new Set<http.ServerResponse>();

    const opencodeServer = http.createServer((req, res) => {
      if (req.headers.authorization !== expectedAuth) {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      scheduledRequests.push(`${req.method} ${reqUrl.pathname}`);
      if (reqUrl.pathname === '/api/info') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ version: '2.4.5', pid: process.pid }));
        return;
      }
      if (reqUrl.pathname === '/api/event') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (reqUrl.pathname === '/api/session' && req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: sessions, cursor: { next: null } }));
        return;
      }
      if (reqUrl.pathname === '/api/session' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c.toString(); });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
          const created = {
            id: `ses_shared_${sessions.length + 1}`,
            title: parsed.title ?? 'Untitled',
            directory: (parsed.location as { directory?: string } | undefined)?.directory ?? parsed.directory ?? workspaceDir,
            ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
            time: { created: Date.now(), updated: Date.now() },
          };
          sessions.push(created);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ data: created }));
        });
        return;
      }
      if (reqUrl.pathname.endsWith('/command') && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c.toString(); });
        req.on('end', () => {
          const sessionID = reqUrl.pathname.split('/')[3]!;
          commands.push({
            path: reqUrl.pathname,
            directory: sessions.find((entry) => entry.id === sessionID)?.directory,
            body: JSON.parse(body || '{}') as Record<string, unknown>,
          });
          replies.set(sessionID, [{ id: 'assistant_command', type: 'assistant', time: { completed: 1 }, finish: 'stop' }]);
          res.statusCode = 204;
          res.end();
        });
        return;
      }
      if (reqUrl.pathname.endsWith('/prompt') && req.method === 'POST') {
        let body = '';
        req.on('data', (part) => { body += part.toString(); });
        req.on('end', () => {
          const prompt = JSON.parse(body || '{}');
          replies.set(reqUrl.pathname.split('/')[3]!, [
            { id: 'assistant_prompt', type: 'assistant', time: { created: 2, completed: 3 }, finish: 'stop' },
            { id: prompt.id, type: 'user', time: { created: 1 } },
          ]);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ data: null }));
        });
        return;
      }
      const sessionRoute = /^\/api\/session\/([^/]+)(\/message)?$/.exec(reqUrl.pathname);
      if (sessionRoute && req.method === 'GET') {
        const session = sessions.find((entry) => entry.id === sessionRoute[1]);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: sessionRoute[2] ? replies.get(sessionRoute[1]!) ?? [] : session }));
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [] }));
    });

    await new Promise<void>((resolve) => opencodeServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = opencodeServer.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
    fs.writeFileSync(
      serviceFile,
      JSON.stringify({
        id: 'svc_test_shared_2',
        version: '2.4.5',
        url: `http://127.0.0.1:${addr.port}`,
        pid: process.pid,
        password,
      }),
      { mode: 0o600 },
    );

    try {
      const prodGw = await startGatewayServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: prodDataDir,
        runtime: 'desktop',
        devMode: false,
        opencodeServiceFile: serviceFile,
        messageQueueDispatchIntervalMs: 0,
        listen: true,
      });
      controllers.push(prodGw);
      const devGw = await startGatewayServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: devDataDir,
        runtime: 'desktop',
        devMode: true,
        opencodeServiceFile: serviceFile,
        messageQueueDispatchIntervalMs: 0,
        listen: true,
      });
      controllers.push(devGw);

      const prodBase = `http://127.0.0.1:${prodGw.getPort()}`;
      const devBase = `http://127.0.0.1:${devGw.getPort()}`;
      const prodHeaders = { Authorization: `Bearer ${await prodGw.ensureDesktopLocalClientToken()}`, 'content-type': 'application/json' };
      const devHeaders = { Authorization: `Bearer ${await devGw.ensureDesktopLocalClientToken()}`, 'content-type': 'application/json' };

      // 1. Register the same project in both prod and dev
      const projectId = 'proj_shared';
      await fetch(`${prodBase}/api/config/settings`, {
        method: 'PUT',
        headers: prodHeaders,
        body: JSON.stringify({ projects: [{ id: projectId, path: workspaceDir, label: 'shared' }] }),
      });
      await fetch(`${devBase}/api/config/settings`, {
        method: 'PUT',
        headers: devHeaders,
        body: JSON.stringify({ projects: [{ id: projectId, path: workspaceDir, label: 'shared' }] }),
      });

      // 2. OpenCode sessions are shared across prod and dev
      const createdChatRes = await fetch(`${prodBase}/api/session`, {
        method: 'POST',
        headers: prodHeaders,
        body: JSON.stringify({ location: { directory: workspaceDir }, title: 'Shared Prod Chat' }),
      });
      expect(createdChatRes.status).toBe(200);
      const devListRes = await fetch(`${devBase}/api/session`, { headers: devHeaders });
      const devList = (await devListRes.json()) as { data: Array<{ title: string }> };
      expect(devList.data.some((s) => s.title === 'Shared Prod Chat')).toBe(true);

      // 3. Assistants DB is strictly isolated
      const prodAsstRes = await fetch(`${prodBase}/api/yuri/assistants`, {
        method: 'POST',
        headers: prodHeaders,
        body: JSON.stringify({ name: 'Prod Only Bot', providerID: 'openai', modelID: 'gpt-5' }),
      });
      expect(prodAsstRes.status).toBe(201);
      const devAssts = (await (await fetch(`${devBase}/api/yuri/assistants`, { headers: devHeaders })).json()) as {
        assistants: Array<{ name: string }>;
      };
      expect(devAssts.assistants.some((a) => a.name === 'Prod Only Bot')).toBe(false);

      // 4. Scheduled tasks DB is strictly isolated, and manual dev run tags session metadata so prod sidebar hides it
      const devTaskRes = await fetch(`${devBase}/api/projects/${projectId}/scheduled-tasks`, {
        method: 'POST',
        headers: devHeaders,
        body: JSON.stringify({
          task: {
            name: 'Dev Only Cron',
            enabled: true,
            schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' },
            execution: { prompt: 'Run check', providerID: 'openai', modelID: 'gpt-5' },
          },
        }),
      });
      expect(devTaskRes.status).toBe(201);
      const devTaskId = ((await devTaskRes.json()) as { task: { id: string } }).task.id;

      const prodTasks = (await (await fetch(`${prodBase}/api/yuri/scheduled-tasks`, { headers: prodHeaders })).json()) as {
        tasks: Array<{ task: { id: string } }>;
      };
      expect(prodTasks.tasks.some((t) => t.task.id === devTaskId)).toBe(false);

      const runRes = await fetch(`${devBase}/api/yuri/scheduled-tasks/${devTaskId}/run`, {
        method: 'POST',
        headers: devHeaders,
      });
      expect(runRes.status).toBe(200);
      const waitForScheduledResult = async (response: Response) => {
        const { run } = await response.json() as { run: { id: string } };
        await vi.waitFor(async () => {
          const { run: recorded } = await (await fetch(`${devBase}/api/yuri/scripts/runs/${run.id}`, { headers: devHeaders })).json() as { run: { error?: string; status: string } };
          expect(recorded.error, scheduledRequests.join(', ')).toBeNull();
          expect(recorded, scheduledRequests.join(', ')).toMatchObject({ status: 'success', sessionId: expect.any(String) });
        }, { timeout: 4500 });
      };
      await waitForScheduledResult(runRes);
      const scheduledSession = sessions.find((s) => typeof s.title === 'string' && s.title.startsWith('[Scheduled] Dev Only Cron ')) as
        | { title?: string; metadata?: { yuri?: { scheduledTask?: { taskID?: string } } } }
        | undefined;
      expect(scheduledSession?.title).toMatch(/^\[Scheduled\] Dev Only Cron \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
      expect(scheduledSession?.metadata?.yuri?.scheduledTask?.taskID).toBe(devTaskId);

      // 5. Project-scoped PUT/PATCH/run/DELETE routes used by NSH work end-to-end without falling through to OpenCode
      const nshPutRes = await fetch(`${devBase}/api/projects/${projectId}/scheduled-tasks`, {
        method: 'PUT',
        headers: devHeaders,
        body: JSON.stringify({
          task: {
            id: 'task_nsh_e2e',
            name: 'NSH E2E Goal Task',
            enabled: true,
            schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' },
            execution: { prompt: 'Ship goal check', providerID: 'openai', modelID: 'gpt-5', goalEnabled: true },
          },
        }),
      });
      expect(nshPutRes.status).toBe(201);
      const nshPutBody = (await nshPutRes.json()) as { task: { id: string; execution: { goalEnabled?: boolean } }; schedulerSynced: boolean };
      expect(nshPutBody.task.id).toBe('task_nsh_e2e');
      expect(nshPutBody.task.execution.goalEnabled).toBe(true);
      expect(nshPutBody.schedulerSynced).toBe(true);

      const nshPatchRes = await fetch(`${devBase}/api/projects/${projectId}/scheduled-tasks`, {
        method: 'PATCH',
        headers: devHeaders,
        body: JSON.stringify({
          task: {
            id: 'task_nsh_e2e',
            name: 'NSH E2E Goal Task Updated',
            enabled: true,
            schedule: { kind: 'daily', times: ['10:30'], timezone: 'UTC' },
            execution: { prompt: 'Ship updated goal check', providerID: 'openai', modelID: 'gpt-5', goalEnabled: true },
          },
        }),
      });
      expect(nshPatchRes.status).toBe(200);
      expect(((await nshPatchRes.json()) as { task: { name: string } }).task.name).toBe('NSH E2E Goal Task Updated');

      const nshRunRes = await fetch(`${devBase}/api/projects/${projectId}/scheduled-tasks/task_nsh_e2e/run`, {
        method: 'POST',
        headers: devHeaders,
      });
      expect(nshRunRes.status).toBe(200);
      await waitForScheduledResult(nshRunRes);
      expect(commands.at(-1)).toMatchObject({
        directory: fs.realpathSync(workspaceDir),
        body: { name: 'goal', text: 'Ship updated goal check' },
      });

      const nshDeleteRes = await fetch(`${devBase}/api/projects/${projectId}/scheduled-tasks/task_nsh_e2e`, {
        method: 'DELETE',
        headers: devHeaders,
      });
      expect(nshDeleteRes.status).toBe(200);
      expect(((await nshDeleteRes.json()) as { deleted: boolean; schedulerSynced: boolean })).toMatchObject({
        deleted: true,
        schedulerSynced: true,
      });
    } finally {
      while (controllers.length > 0) {
        await controllers.pop()!.stop();
      }
      for (const client of sseClients) client.end();
      sseClients.clear();
      opencodeServer.closeAllConnections();
      await new Promise<void>((resolve) => opencodeServer.close(() => resolve()));
    }
  });

  it('gzips direct JSON responses >1KB when Accept-Encoding includes gzip, without compressing Relay loopback or SSE', async () => {
    const http = await import('node:http');
    const zlib = await import('node:zlib');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-gw-gzip-'));
    tempDirs.push(dataDir);

    const gw = await startGatewayServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      runtime: 'desktop',
      opencodeMode: 'builtin',
      messageQueueDispatchIntervalMs: 0,
      listen: true,
    });
    try {
      const token = await gw.ensureDesktopLocalClientToken();
      const port = gw.getPort();

      // Seed >1KB settings JSON payload so /api/config/settings exceeds the 1024B gzip threshold.
      const largeProjects = Array.from({ length: 40 }, (_, i) => ({
        id: `proj_${i}`,
        path: `/tmp/workspace-gzip-project-entry-${i}-long-segment`,
        label: `Project ${i}`,
      }));
      const putRes = await fetch(`http://127.0.0.1:${port}/api/config/settings`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ projects: largeProjects }),
      });
      expect(putRes.status).toBe(200);

      const rawHttpGet = (reqPath: string, headers: Record<string, string>) =>
        new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
          });
          req.on('error', reject);
          req.end();
        });

      const plain = await rawHttpGet('/api/config/settings', { Authorization: `Bearer ${token}` });
      expect(plain.status).toBe(200);
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.body.byteLength).toBeGreaterThan(1024);

      const gzipped = await rawHttpGet('/api/config/settings', {
        Authorization: `Bearer ${token}`,
        'Accept-Encoding': 'gzip, deflate',
      });
      expect(gzipped.status).toBe(200);
      expect(gzipped.headers['content-encoding']).toBe('gzip');
      expect(String(gzipped.headers.vary || '')).toContain('Accept-Encoding');
      expect(gzipped.body.byteLength).toBeLessThan(plain.body.byteLength);
      expect(zlib.gunzipSync(gzipped.body).toString('utf8')).toBe(plain.body.toString('utf8'));

      // Relay loopback requests carry x-yuri-relay-connection and rely on tunnel-host gzip instead.
      const relayLoopback = await rawHttpGet('/api/config/settings', {
        Authorization: `Bearer ${token}`,
        'Accept-Encoding': 'gzip',
        'x-yuri-relay-connection': 'conn_test',
      });
      expect(relayLoopback.status).toBe(200);
      expect(relayLoopback.headers['content-encoding']).toBeUndefined();
      expect(relayLoopback.body.toString('utf8')).toBe(plain.body.toString('utf8'));
    } finally {
      await gw.stop();
    }
  });
});
