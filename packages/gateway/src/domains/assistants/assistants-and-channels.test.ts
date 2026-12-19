import { makeScheduledTaskTestRunner } from '../automation/scheduled-task-test-runner.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Fiber, Layer, ManagedRuntime, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig, GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { GatewayTargetRejectedError } from '../../core/errors.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { GatewayRouter } from '../../core/router.ts';
import { openSqliteDb, SqliteManagerLive } from '../../core/sqlite.ts';
import type { CanonicalEvent, ChannelAdapter, YuriChannelInboundMessage, YuriChannelOutboundMessage } from '../../core/types.ts';
import {
  AssistantChannelAdapters,
  assertOutboundLimits,
  assistantsAndAutomationServices,
  AssistantsAndAutomationLive,
  AssistantsPorts,
  AutomationPorts,
  computeNextRunAt,
  createDefaultChannelAdapters,
  createDingtalkAdapter,
  createWecomAdapter,
  createWeixinApi,
  makeAssistantChannelsService,
  makePersonalWeixinService,
  makePermissionAutoAccept,
  makeQuestionAutoDelegate,
  makeScheduledTasksService,
  OUTBOUND_MAX_IMAGE_BYTES,
  PersonalWeixinApi,
  QUESTION_AUTO_DELEGATE_ANSWER,
  registerAssistantsAndAutomationRoutes,
  resolveExecutionTarget,
  type AssistantsAndAutomationServices,
  type AutomationPortsData,
  type EnterpriseProvider,
  type UpstreamResult,
  type WeixinApi,
} from './index.ts';
import { createProcessLease } from './support.ts';
import { createWeixinTyping } from './weixin-typing.ts';

let dir: string;
const cleanups: Array<() => Promise<unknown>> = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-assistants-'));
  vi.stubEnv('YURI_CHANNELS_ENABLED', '');
  vi.stubEnv('YURI_WEIXIN_ENABLED', '');
  vi.stubEnv('YURI_SCHEDULER_ENABLED', '');
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const fakeAdapters = () => {
  const inbound = new Map<string, (message: YuriChannelInboundMessage) => Promise<void>>();
  const sent: YuriChannelOutboundMessage[] = [];
  const make = (provider: EnterpriseProvider): ChannelAdapter => ({
    provider,
    connect: (_config, onMessage) =>
      Effect.sync(() => {
        inbound.set(provider, onMessage);
        return { disconnect: () => Effect.void, status: () => 'connected' };
      }),
    send: (_config, message) =>
      Effect.sync(() => {
        sent.push(message);
        return { externalMessageId: `external-${sent.length}` };
      }),
  });
  return { adapters: { wecom: make('wecom'), lark: make('lark'), dingtalk: make('dingtalk') }, inbound, sent };
};

const fakeWeixin = () => {
  const calls: string[] = [];
  const api: WeixinApi = {
    getQRCode: async () => {
      calls.push('qr');
      return { qrcode: 'code', qrcode_img_content: 'image-content' };
    },
    getQRStatus: async () => {
      calls.push('status');
      return { status: 'confirmed', bot_token: 'token', ilink_bot_id: 'bot', ilink_user_id: 'owner' };
    },
    getUpdates: async () => ({ msgs: [] }),
    sendText: async () => ({}),
    sendImage: async () => ({}),
  };
  return { api, calls };
};

async function boot(options: { devMode?: boolean; automation?: AutomationPortsData } = {}) {
  let runner: ReturnType<typeof makeScheduledTaskTestRunner> | null = null;
  const replies: string[] = [];
  const channel = fakeAdapters();
  const weixin = fakeWeixin();
  const config = buildGatewayConfig({ dataDir: dir, devMode: options.devMode ?? false, runtime: 'test' });
  const core = CanonicalEventBusLive.pipe(
    Layer.provideMerge(SqliteManagerLive),
    Layer.provideMerge(Layer.succeed(GatewayConfig, config)),
  );
  const ports = Layer.mergeAll(
    Layer.succeed(AssistantsPorts, {
      executor: {
        reply: async (input) => {
          replies.push(input.turnId);
          return { bubbles: ['done'] };
        },
      },
    }),
    Layer.succeed(AutomationPorts, { ...options.automation, scriptRunner: () => runner }),
    Layer.succeed(AssistantChannelAdapters, channel.adapters),
    Layer.succeed(PersonalWeixinApi, weixin.api),
  );
  const runtime = ManagedRuntime.make(
    AssistantsAndAutomationLive.pipe(Layer.provide(ports), Layer.provideMerge(core)),
  );
  cleanups.push(() => runtime.dispose());
  const services: AssistantsAndAutomationServices = await runtime.runPromise(assistantsAndAutomationServices);
  runner = makeScheduledTaskTestRunner(services.scheduledTasks.scriptRunStore);
  const bus = await runtime.runPromise(
    Effect.gen(function* () {
      return yield* CanonicalEventBus;
    }),
  );
  const router = registerAssistantsAndAutomationRoutes(new GatewayRouter(), services);
  const call = async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
    const response = await runtime.runPromise(
      router.handle(
        new Request(`http://gateway.test${url}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      ),
    );
    const textBody = await response.text();
    return { status: response.status, body: textBody ? JSON.parse(textBody) : null, headers: response.headers };
  };
  const createAssistant = async () =>
    (await call('POST', '/api/yuri/assistants', { name: 'Helper', providerID: 'provider', modelID: 'model' })).body
      .id as string;
  return { config, runtime, services, bus, call, createAssistant, replies, channel, weixin };
}

describe('assistant routes', () => {
  it('pins the first assistant without replacing a manual pin or undoing an unpin', async () => {
    const { call, createAssistant } = await boot();
    const first = await createAssistant();
    const second = await createAssistant();
    const snapshot = async () => (await call('GET', '/api/yuri/assistants/snapshot')).body.assistants;
    const initial = await snapshot();
    expect(initial).toMatchObject([{ id: first, pinnedAt: expect.any(Number) }, { id: second, pinnedAt: null }]);
    const pinned = await call('PATCH', `/api/yuri/assistants/${second}`, { pinned: true, expectedRevision: initial[1].revision });
    await createAssistant();
    expect(await snapshot()).toMatchObject([{ pinnedAt: null }, { id: second, pinnedAt: expect.any(Number) }, { pinnedAt: null }]);
    await call('PATCH', `/api/yuri/assistants/${second}`, { pinned: false, expectedRevision: pinned.body.revision });
    await createAssistant();
    expect(await snapshot()).toMatchObject(Array.from({ length: 4 }, () => ({ pinnedAt: null })));
  });

  it('recreates a missing managed workspace for an assistant without a workspace path (#255)', async () => {
    const { call, createAssistant } = await boot();
    const id = await createAssistant();
    const managed = path.join(dir, 'assistant-workspaces', id);
    fs.rmSync(managed, { recursive: true, force: true });
    expect(fs.existsSync(managed)).toBe(false);
    const snapshot = await call('GET', '/api/yuri/assistants/snapshot');
    expect(snapshot.body.assistants[0].managedWorkspacePath).toBe(managed);
    expect(fs.statSync(managed).isDirectory()).toBe(true);
  });

  it('creates, lists, updates with revision checks and deletes assistants', async () => {
    const { call, createAssistant } = await boot();
    const id = await createAssistant();
    const listed = await call('GET', '/api/yuri/assistants');
    expect(listed.body.assistants).toHaveLength(1);
    const revision = listed.body.assistants[0].revision;

    const stale = await call('PATCH', `/api/yuri/assistants/${id}`, { name: 'No', expectedRevision: revision + 1 });
    expect(stale.status).toBe(409);
    const renamed = await call('PATCH', `/api/yuri/assistants/${id}`, { name: 'Renamed', expectedRevision: revision });
    expect(renamed.body.name).toBe('Renamed');

    const removed = await call('DELETE', `/api/yuri/assistants/${id}`, { expectedRevision: renamed.body.revision });
    expect(removed.status).toBe(200);
    expect((await call('GET', '/api/yuri/assistants/snapshot')).body.assistants).toEqual([]);
  });

  it('admits a message with 202, emits yuri:assistant-message and stores the reply', async () => {
    const { call, createAssistant, bus, services, runtime } = await boot();
    const id = await createAssistant();
    const events: CanonicalEvent[] = [];
    const fiber = runtime.runFork(
      bus.subscribe().pipe(Stream.runForEach((event) => Effect.sync(() => void events.push(event)))),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    const response = await call('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm1', text: 'secret-body' });
    expect(response.status).toBe(202);
    await services.assistants.whenSettled(id);
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === 'yuri:assistant-message').length).toBeGreaterThanOrEqual(2),
    );
    expect(JSON.stringify(events)).not.toContain('secret-body');
    const page = await call('GET', `/api/yuri/assistants/${id}/contact/messages`);
    expect(page.body.messages.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant']);
    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it('delivers a script message under a scheduled_ turn ID and exposes the settled reply', async () => {
    const { createAssistant, services } = await boot();
    const id = await createAssistant();
    const turnID = `scheduled_${id}_run_1_1`;
    const watched = services.assistants.watchTurn(id, turnID);
    await services.assistants.deliverScriptMessage(id, { text: 'from script', turnID });
    await watched;
    expect(services.assistants.turnReply(id, turnID)).toEqual({ replied: true, text: 'done' });
    await expect(services.assistants.deliverScriptMessage(id, { text: 'again', turnID })).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
    const abort = new AbortController();
    const pending = services.assistants.watchTurn(id, 'never', abort.signal);
    abort.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
  });

  it('publishes yuri:assistants-changed when contact read advances and stays quiet on idempotent re-read', async () => {
    const { call, createAssistant, bus, services, runtime } = await boot();
    const id = await createAssistant();
    const response = await call('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm-read-1', text: 'ping' });
    expect(response.status).toBe(202);
    await services.assistants.whenSettled(id);

    const before = (await call('GET', '/api/yuri/assistants/snapshot')).body.assistants[0];
    expect(before.unreadCount).toBeGreaterThan(0);

    const changedEvents: CanonicalEvent[] = [];
    const fiber = runtime.runFork(
      bus.subscribe().pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type === 'yuri:assistants-changed') changedEvents.push(event);
          }),
        ),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    const firstRead = await call('POST', `/api/yuri/assistants/${id}/contact/read`, before.readTip);
    expect(firstRead.status).toBe(200);
    expect(firstRead.body.changed).toBe(true);
    expect(firstRead.body.unreadCount).toBe(0);
    await vi.waitFor(() => expect(changedEvents).toHaveLength(1));
    expect(changedEvents[0]!.properties).toEqual({
      revision: firstRead.body.revision,
      occurredAt: expect.any(Number),
    });

    const repeatRead = await call('POST', `/api/yuri/assistants/${id}/contact/read`, before.readTip);
    expect(repeatRead.status).toBe(200);
    expect(repeatRead.body.changed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(changedEvents).toHaveLength(1);
    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it('answers deprecated topic routes with 410', async () => {
    const { call } = await boot();
    expect((await call('GET', '/api/yuri/assistants/topics')).status).toBe(410);
    expect((await call('POST', '/api/yuri/assistants/any/topics')).status).toBe(410);
  });

  it('rejects missing or malformed remote targets without any local execution', async () => {
    expect(resolveExecutionTarget({ text: 'local' })).toBeUndefined();
    for (const input of [
      { target: null },
      { target: undefined },
      { target: { hubId: 'hub' } },
      { remote: true },
      { hostId: 'host' },
    ]) {
      expect(() => resolveExecutionTarget(input)).toThrow(GatewayTargetRejectedError);
    }
    const { call, createAssistant, replies } = await boot();
    const id = await createAssistant();
    const response = await call('POST', `/api/yuri/assistants/${id}/messages`, { text: 'run', target: null });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('target_invalid');
    expect(replies).toEqual([]);
    expect((await call('GET', `/api/yuri/assistants/${id}/contact/messages`)).body.messages).toEqual([]);
  });
});

describe('enterprise channels', () => {
  const account = { clientID: 'client', clientSecret: 'top-secret', ownerID: 'owner' };
  const message = (deliveryId: string, senderId: string): YuriChannelInboundMessage => ({
    provider: 'wecom',
    assistantId: '',
    deliveryId,
    senderId,
    chatId: senderId,
    text: 'hello',
    receivedAt: Date.now(),
  });

  it('registers WeCom, Lark and DingTalk adapters', () => {
    const adapters = createDefaultChannelAdapters();
    expect(Object.keys(adapters).sort()).toEqual(['dingtalk', 'lark', 'wecom']);
    for (const [name, adapter] of Object.entries(adapters)) expect(adapter.provider).toBe(name);
  });

  it('connects every provider over HTTP and never returns the secret', async () => {
    const { call, createAssistant } = await boot();
    const id = await createAssistant();
    for (const provider of ['wecom', 'feishu', 'dingtalk']) {
      const base = `/api/yuri/assistants/${id}/channels/${provider}`;
      expect((await call('GET', base)).body).toMatchObject({ provider, status: 'disconnected', configured: false, hasSecret: false });
      const saved = await call('PUT', base, {
        ...account,
        clientID: `client-${provider}`,
      });
      expect(saved.status).toBe(200);
      expect(saved.body.status).toBe('connected');
      expect(saved.headers.get('cache-control')).toBe('no-store');
      expect(JSON.stringify(saved.body)).not.toContain('top-secret');
      expect((await call('POST', `${base}/connect`)).body).toMatchObject({ provider, status: 'connected', configured: true });
      expect((await call('POST', `${base}/retry`)).body.status).toBe('connected');
      expect((await call('DELETE', base)).body).toMatchObject({ provider, status: 'disconnected', configured: false });
    }
    await call('PUT', `/api/yuri/assistants/${id}/channels/wecom`, account);
    const paused = await call('POST', `/api/yuri/assistants/${id}/channels/wecom/disconnect`);
    expect(paused.body).toMatchObject({ status: 'disconnected', configured: true, hasSecret: true });
  });

  it('discovers a private sender through short HTTP requests and cancels a second attempt', async () => {
    const { call, createAssistant, channel, replies } = await boot();
    const id = await createAssistant();
    const base = `/api/yuri/assistants/${id}/channels/feishu/discovery`;
    const started = await call('POST', base, account);
    expect(started.status).toBe(200);
    const attempt = `${base}/${started.body.id}`;
    expect((await call('GET', attempt)).body).toEqual({ status: 'waiting' });
    await vi.waitFor(() => expect(channel.inbound.has('lark')).toBe(true));
    const competingID = await createAssistant();
    expect((await call('PUT', `/api/yuri/assistants/${competingID}/channels/feishu`, account)).body.code).toBe('account_in_use');
    await channel.inbound.get('lark')!({ ...message('group', 'owner'), raw: { chatType: 'group' } });
    expect((await call('GET', attempt)).body).toEqual({ status: 'waiting' });
    await channel.inbound.get('lark')!(message('direct', 'owner'));
    await vi.waitFor(async () => expect((await call('GET', attempt)).body).toEqual({ status: 'found', ownerID: 'owner' }));
    expect(replies).toEqual([]);

    const next = `${base}/${(await call('POST', base, account)).body.id}`;
    expect((await call('DELETE', attempt)).status).toBe(200);
    expect((await call('GET', next)).body).toEqual({ status: 'waiting' });
    expect((await call('DELETE', next)).status).toBe(200);
    expect((await call('GET', next)).status).toBe(404);
    expect((await call('PUT', base.slice(0, -'/discovery'.length), account)).body.status).toBe('connected');
  });

  it('moves an enterprise binding only from the confirmed source revision', async () => {
    const { call, createAssistant } = await boot();
    const sourceAssistantID = await createAssistant(), destinationID = await createAssistant();
    const source = `/api/yuri/assistants/${sourceAssistantID}/channels/feishu`;
    const destination = `/api/yuri/assistants/${destinationID}/channels/feishu`;
    await call('PUT', source, account);
    const { revision } = (await call('GET', destination)).body.transferSources[0];
    expect((await call('POST', `${destination}/transfer`, { sourceAssistantID, revision: 'stale' })).body.code).toBe('binding_changed');
    expect((await call('GET', source)).body.status).toBe('connected');
    const moved = await call('POST', `${destination}/transfer`, { sourceAssistantID, revision });
    expect(moved.body).toMatchObject({ status: 'connected', hasSecret: true, clientID: account.clientID, ownerID: account.ownerID });
    expect(JSON.stringify(moved.body)).not.toContain(account.clientSecret);
    expect((await call('GET', source)).body.configured).toBe(false);
  });

  it('runs only the bound sender and deduplicates by deliveryId', async () => {
    const { call, createAssistant, services, channel, replies } = await boot();
    const id = await createAssistant();
    await call('PUT', `/api/yuri/assistants/${id}/channels/wecom`, account);
    const deliver = channel.inbound.get('wecom')!;
    await deliver(message('d1', 'stranger'));
    await deliver(message('d1', 'owner'));
    await deliver(message('d1', 'owner'));
    await services.channels.tick();
    await services.assistants.whenSettled(id);
    await services.channels.tick();
    await deliver(message('d1', 'owner'));
    await services.channels.tick();
    expect(replies).toHaveLength(1);
    expect(channel.sent.map((item) => [item.chatId, item.text])).toEqual([['owner', 'done']]);
  });

  it('keeps a durable receipt for manual sends so a replay does not resend', async () => {
    const { call, createAssistant, channel } = await boot();
    const id = await createAssistant();
    await call('PUT', `/api/yuri/assistants/${id}/channels/dingtalk`, account);
    const url = `/api/yuri/assistants/${id}/channels/dingtalk/send`;
    expect((await call('POST', url, { deliveryId: 'x', text: 'hi' })).body.delivered).toBe(true);
    expect((await call('POST', url, { deliveryId: 'x', text: 'hi' })).body.delivered).toBe(true);
    expect(channel.sent).toHaveLength(1);
    expect((await call('POST', url, { deliveryId: 'y', text: 'hi', chatId: 'someone-else' })).status).toBe(400);

    const images = Array.from({ length: 9 }, () => ({ mimeType: 'image/png', data: 'AAAA' }));
    expect((await call('POST', url, { deliveryId: 'z', images })).status).toBe(413);
    expect(channel.sent).toHaveLength(1);
  });

  it('fetches one DingTalk OAuth token for concurrent and later sends', async () => {
    const urls: string[] = [];
    const dingtalk = createDingtalkAdapter({
      fetchImpl: (async (url: string | URL | Request) => {
        urls.push(String(url));
        return Response.json(
          String(url).endsWith('/oauth2/accessToken') ? { accessToken: 'token', expireIn: 7200 } : { processQueryKey: 'key' },
        );
      }) as typeof fetch,
    });
    const send = () =>
      Effect.runPromise(
        dingtalk.send({ clientID: 'a', clientSecret: 'b' }, { chatId: 'u', text: 'hi' } as YuriChannelOutboundMessage),
      );
    await Promise.all([send(), send()]);
    await send();
    expect(urls.filter((url) => url.endsWith('/oauth2/accessToken'))).toHaveLength(1);
    expect(urls.filter((url) => url.endsWith('/oToMessages/batchSend'))).toHaveLength(3);
  });

  it('enforces the 8 image and 50 MiB batch limits', () => {
    const image = { bytes: new Uint8Array(1) };
    expect(() => assertOutboundLimits(Array.from({ length: 8 }, () => image))).not.toThrow();
    expect(() => assertOutboundLimits(Array.from({ length: 9 }, () => image))).toThrow(/8 images/);
    expect(() => assertOutboundLimits([{ bytes: new Uint8Array(OUTBOUND_MAX_IMAGE_BYTES + 1) }])).toThrow(/50 MiB/);
  });

  it('executes only private chats in the WeCom and DingTalk adapters', async () => {
    const handlers = new Map<string, (payload: any) => void>();
    const wecom = createWecomAdapter(() => ({
      on: (event, handler) => handlers.set(event, handler),
      connect: () => queueMicrotask(() => handlers.get('authenticated')!(undefined)),
      disconnect: () => {},
      sendMessage: async () => ({ errcode: 0 }),
      sendMediaMessage: async () => ({ errcode: 0 }),
      uploadMedia: async () => ({ media_id: 'media' }),
    }));
    const received: string[] = [];
    const record = async (inbound: YuriChannelInboundMessage) => void received.push(inbound.deliveryId);
    const config = { clientID: 'a', clientSecret: 'b' };
    const handle = await Effect.runPromise(wecom.connect(config, record));
    const frame = (msgid: string, chattype: string) => ({
      body: { msgid, chattype, msgtype: 'text', text: { content: 'x' }, from: { userid: 'u' } },
    });
    handlers.get('message')!(frame('group', 'group'));
    handlers.get('message')!(frame('single', 'single'));
    await Effect.runPromise(handle.disconnect());

    let callback: (frame: any) => unknown = () => {};
    const acknowledged: string[] = [];
    const dingtalk = createDingtalkAdapter({
      clientFactory: () => ({
        registerCallbackListener: (_topic, handler) => (callback = handler),
        socketCallBackResponse: (messageId) => acknowledged.push(messageId),
        connect: async () => {},
        disconnect: () => {},
        connected: true,
      }),
    });
    const second = await Effect.runPromise(dingtalk.connect(config, record));
    for (const [id, conversationType] of [['dg', '2'], ['dp', '1']]) {
      await callback({
        headers: { messageId: id },
        data: JSON.stringify({ msgId: id, conversationType, senderStaffId: 'u', text: { content: 'x' } }),
      });
    }
    await Effect.runPromise(second.disconnect());
    expect(received).toEqual(['single', 'dp']);
    expect(acknowledged).toEqual(['dg', 'dp']);
  });

  it('persists runtime connection_replaced after connect and exposes legacy target ownerID and snapshot channel summaries', async () => {
    const handlers = new Map<string, (payload: any) => void>();
    const wecom = createWecomAdapter(() => ({
      on: (event, handler) => handlers.set(event, handler),
      connect: () => queueMicrotask(() => handlers.get('authenticated')!(undefined)),
      disconnect: () => {},
      sendMessage: async () => ({ errcode: 0 }),
      sendMediaMessage: async () => ({ errcode: 0 }),
      uploadMedia: async () => ({ media_id: 'media' }),
    }));
    const db = await openSqliteDb(':memory:');
    cleanups.push(async () => db.close());
    const assistants = {
      getAssistant: () => ({ name: 'Helper' }),
      hasAssistant: () => true,
      onTurn: () => () => {},
      channelPage: () => ({ generation: 0, ordinal: 0, tip: 0, messages: [] }),
    } as never;
    const service = makeAssistantChannelsService({
      db,
      assistants,
      adapters: { wecom, lark: fakeAdapters().adapters.lark, dingtalk: fakeAdapters().adapters.dingtalk },
    });
    cleanups.push(() => service.close());

    const saved = await service.save('a', 'wecom', account);
    expect(saved.status).toBe('connected');
    expect(service.summaries().get('a')?.wecom).toEqual({ status: 'connected', error: null });

    // Simulate another session taking over AFTER the initial authenticated handshake.
    handlers.get('event.disconnected_event')!(undefined);
    expect(service.status('a', 'wecom')).toMatchObject({ status: 'error', error: 'connection_replaced' });
    expect(service.summaries().get('a')?.wecom).toEqual({ status: 'error', error: 'connection_replaced' });

    // Sticky error must survive ticks without silently reconnecting.
    await service.tick();
    expect(service.status('a', 'wecom')).toMatchObject({ status: 'error', error: 'connection_replaced' });

    // Legacy empty owner_id falls back to stored target userID so UI can display and save it.
    db.prepare("UPDATE channel SET owner_id='', target=? WHERE assistant_id='a' AND provider='wecom'").run(
      JSON.stringify({ userID: 'legacy-owner' }),
    );
    expect(service.status('a', 'wecom').ownerID).toBe('legacy-owner');

    // Explicit manual reconnect recovers to connected.
    expect((await service.connect('a', 'wecom')).status).toBe('connected');
    expect(service.status('a', 'wecom').error).toBeNull();
  });

  it('streams WeCom thinking indicator via replyStream and finishes with final reply or silent close', async () => {
    const handlers = new Map<string, (payload: any) => void>();
    const streamCalls: Array<{ reqId: string; streamId: string; content: string; finish: boolean }> = [];
    const sentMessages: Array<{ chatId: string; content: string }> = [];
    const wecom = createWecomAdapter(() => ({
      on: (event, handler) => handlers.set(event, handler),
      connect: () => queueMicrotask(() => handlers.get('authenticated')!(undefined)),
      disconnect: () => {},
      replyStream: async (frame, streamId, content, finish = false) => {
        streamCalls.push({ reqId: frame.headers.req_id, streamId, content, finish });
        return { errcode: 0, headers: { req_id: frame.headers.req_id } };
      },
      sendMessage: async (chatId, body) => {
        sentMessages.push({ chatId, content: String((body.markdown as { content?: string })?.content ?? '') });
        return { errcode: 0 };
      },
      sendMediaMessage: async () => ({ errcode: 0 }),
      uploadMedia: async () => ({ media_id: 'media' }),
    }));

    const db = await openSqliteDb(':memory:');
    cleanups.push(async () => db.close());
    const turnListeners = new Set<(event: { assistantID: string; turnID: string; phase: 'start' | 'end' }) => void>();
    const outMessages: Array<{ turnID: string; messageID: string; parts: Array<{ type: string; text?: string }> }> = [];
    let nextReply: string | null = '最终回复';
    const assistants = {
      getAssistant: () => ({ name: 'Helper' }),
      hasAssistant: () => true,
      onTurn: (fn: (event: { assistantID: string; turnID: string; phase: 'start' | 'end' }) => void) => {
        turnListeners.add(fn);
        return () => turnListeners.delete(fn);
      },
      send: async (assistantID: string, input: { messageID: string }) => {
        for (const fn of turnListeners) fn({ assistantID, turnID: input.messageID, phase: 'start' });
        if (nextReply !== null) {
          outMessages.push({ turnID: input.messageID, messageID: `m_${outMessages.length}`, parts: [{ type: 'text', text: nextReply }] });
        }
        for (const fn of turnListeners) fn({ assistantID, turnID: input.messageID, phase: 'end' });
        return { accepted: true };
      },
      channelPage: (_id: string, opts?: { afterOrdinal?: number }) => {
        const after = opts?.afterOrdinal ?? 0;
        return { generation: 1, ordinal: outMessages.length, tip: outMessages.length, messages: outMessages.slice(after) };
      },
    } as never;

    const service = makeAssistantChannelsService({
      db,
      assistants,
      adapters: { wecom, lark: fakeAdapters().adapters.lark, dingtalk: fakeAdapters().adapters.dingtalk },
    });
    cleanups.push(() => service.close());

    await service.save('a', 'wecom', { ...account, language: 'zh' });
    handlers.get('message')!({
      headers: { req_id: 'req-1' },
      body: { msgid: 'msg-1', chattype: 'single', msgtype: 'text', text: { content: 'hi' }, from: { userid: 'owner' } },
    });
    await vi.waitFor(() => expect(db.prepare('SELECT COUNT(*) AS c FROM inbox').get()).toEqual({ c: 1 }));
    await service.tick();

    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[0]).toMatchObject({ reqId: 'req-1', content: '正在思考…', finish: false });
    expect(streamCalls[1]).toMatchObject({ reqId: 'req-1', streamId: streamCalls[0]!.streamId, content: '最终回复', finish: true });
    expect(sentMessages).toEqual([]);

    // Silent turn (no assistant text emitted) still closes the open stream cleanly.
    nextReply = null;
    handlers.get('message')!({
      headers: { req_id: 'req-2' },
      body: { msgid: 'msg-2', chattype: 'single', msgtype: 'text', text: { content: 'noop' }, from: { userid: 'owner' } },
    });
    await vi.waitFor(() => expect(db.prepare('SELECT COUNT(*) AS c FROM inbox').get()).toEqual({ c: 2 }));
    await service.tick();

    expect(streamCalls).toHaveLength(4);
    expect(streamCalls[2]).toMatchObject({ reqId: 'req-2', content: '正在思考…', finish: false });
    expect(streamCalls[3]).toMatchObject({ reqId: 'req-2', streamId: streamCalls[2]!.streamId, finish: true });
  });

  it('includes configured channel summaries in /api/yuri/assistants/snapshot', async () => {
    const { call, createAssistant } = await boot();
    const id = await createAssistant();
    await call('PUT', `/api/yuri/assistants/${id}/channels/wecom`, account);
    const snap = await call('GET', '/api/yuri/assistants/snapshot');
    const row = (snap.body.assistants as Array<Record<string, any>>).find((entry) => entry.id === id);
    expect(row?.channels).toEqual({ wecom: { status: 'connected', error: null } });
  });
});

describe('personal WeChat typing presence', () => {
  it('sends getconfig and sendtyping wire requests through createWeixinApi', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const api = createWeixinApi((async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json(String(url).endsWith('/getconfig') ? { ret: 0, typing_ticket: 'ticket-123' } : { ret: 0 });
    }) as typeof fetch);
    const binding = { base_url: 'https://ilinkai.weixin.qq.com', token: 'tok', cursor: '', peer_id: 'user-1', context_token: 'ctx-1' };
    const cfg = await api.getConfig!(binding);
    expect(cfg.typing_ticket).toBe('ticket-123');
    await api.sendTyping!(binding, 'ticket-123', 1);
    await api.sendTyping!(binding, 'ticket-123', 2);
    expect(requests.map((r) => [r.url, r.body.ilink_user_id, r.body.typing_ticket, r.body.status, r.body.context_token])).toEqual([
      ['https://ilinkai.weixin.qq.com/ilink/bot/getconfig', 'user-1', undefined, undefined, 'ctx-1'],
      ['https://ilinkai.weixin.qq.com/ilink/bot/sendtyping', 'user-1', 'ticket-123', 1, undefined],
      ['https://ilinkai.weixin.qq.com/ilink/bot/sendtyping', 'user-1', 'ticket-123', 2, undefined],
    ]);
  });

  it('refreshes typing presence during overlapping turns, reuses ticket, and cancels on end and close', async () => {
    let getConfigs = 0;
    const typingEvents: Array<{ ticket: string; status: 1 | 2 }> = [];
    const binding = {
      assistant_id: 'a',
      epoch: 'e1',
      status: 'connected',
      base_url: 'https://ilinkai.weixin.qq.com',
      token: 'tok',
      cursor: '',
      peer_id: 'u1',
      context_token: 'ctx',
    };
    const typing = createWeixinTyping({
      api: {
        ...fakeWeixin().api,
        getConfig: async () => {
          getConfigs++;
          return { ret: 0, typing_ticket: 'tk-1' };
        },
        sendTyping: async (_b, ticket, status) => {
          typingEvents.push({ ticket, status });
          return { ret: 0 };
        },
      },
      getBinding: (id) => (id === 'a' ? binding : undefined),
      isCurrent: () => true,
      canCancel: () => true,
      refreshMs: 15,
    });

    typing.onTurn({ assistantID: 'a', turnID: 't1', phase: 'start' });
    typing.onTurn({ assistantID: 'a', turnID: 't2', phase: 'start' });
    await vi.waitFor(() => expect(typingEvents.filter((e) => e.status === 1).length).toBeGreaterThanOrEqual(2));
    expect(getConfigs).toBe(1);

    // Ending only one of two overlapping turns keeps typing alive.
    typing.onTurn({ assistantID: 'a', turnID: 't1', phase: 'end' });
    expect(typingEvents.some((e) => e.status === 2)).toBe(false);

    // Ending the last turn cancels typing with status=2.
    typing.onTurn({ assistantID: 'a', turnID: 't2', phase: 'end' });
    await vi.waitFor(() => expect(typingEvents.at(-1)).toEqual({ ticket: 'tk-1', status: 2 }));

    // Subsequent turn reuses cached ticket without calling getConfig again, and close cancels cleanly.
    typing.onTurn({ assistantID: 'a', turnID: 't3', phase: 'start' });
    await vi.waitFor(() => expect(typingEvents.at(-1)).toEqual({ ticket: 'tk-1', status: 1 }));
    expect(getConfigs).toBe(1);
    await typing.close();
    expect(typingEvents.at(-1)).toEqual({ ticket: 'tk-1', status: 2 });
  });
});

describe('personal WeChat lease recovery', () => {
  it('recovers stranded records when the lease is acquired after construction', async () => {
    const db = await openSqliteDb(':memory:');
    cleanups.push(async () => db.close());
    let now = 1_000;
    const assistants = { getAssistant: () => ({}), hasAssistant: () => true, onTurn: () => () => {} } as never;
    const holder = createProcessLease(db, 'lease', 'other');
    expect(holder.acquire(now)).toBe(true);
    const service = makePersonalWeixinService({ db, assistants, api: fakeWeixin().api, clock: () => now });
    db.exec(`
      INSERT INTO binding(assistant_id,epoch,account_id,peer_id,token,base_url,language,generation,ordinal,updated_at)
        VALUES ('a','e','bot','owner','token','https://example.test','en',0,0,0);
      INSERT INTO inbox(id,epoch,text,state) VALUES ('in','e','x','admitted');
      INSERT INTO outbox(id,epoch,text,state) VALUES ('out','e','y','sending');
    `);
    const states = () => [
      db.prepare("SELECT state FROM inbox WHERE id='in'").get<{ state: string }>()!.state,
      db.prepare("SELECT state FROM outbox WHERE id='out'").get<{ state: string }>()!.state,
    ];
    expect(service.status('a').error).toBe('channel_in_use');
    expect(states()).toEqual(['admitted', 'sending']);

    now += 24 * 60 * 60 * 1000;
    service.status('a');
    service.status('a');
    expect(states()).toEqual(['done', 'unknown']);
    expect(db.prepare("SELECT COUNT(*) AS count FROM outbox WHERE id='in:interrupted'").get()).toMatchObject({ count: 1 });
    await service.close();
  });
});

describe('personal WeChat dev-mode invariant', () => {
  it('blocks scan, rebind and disconnect in devMode without opening a database', async () => {
    const { call, createAssistant, weixin, services } = await boot({ devMode: true });
    const id = await createAssistant();
    const base = `/api/yuri/assistants/${id}/weixin`;
    expect((await call('GET', base)).body.status).toBe('disabled');
    for (const [method, url] of [
      ['POST', base],
      ['POST', `${base}/login`],
      ['POST', `${base}/verify`],
      ['POST', `${base}/retry`],
      ['POST', `${base}/transfer`],
      ['DELETE', `${base}/login`],
      ['DELETE', base],
    ]) {
      const response = await call(method!, url!, method === 'DELETE' ? undefined : {});
      expect([url, response.status, response.body.code]).toEqual([url, 403, 'channel_disabled']);
    }
    await services.weixin.poll();
    await services.weixin.flush();
    expect(weixin.calls).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'weixin'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'channels'))).toBe(false);
  });

  it('keeps an existing binding untouched across a devMode boot', async () => {
    const production = await boot();
    const id = await production.createAssistant();
    const base = `/api/yuri/assistants/${id}/weixin`;
    expect((await production.call('POST', `${base}/login`, { language: 'zh' })).status).toBe(200);
    await vi.waitFor(async () => expect((await production.call('GET', base)).body.status).toBe('connected'));
    await cleanups.pop()!();

    const development = await boot({ devMode: true });
    expect((await development.call('DELETE', base)).status).toBe(403);
    await cleanups.pop()!();

    const db = await openSqliteDb(path.join(dir, 'weixin', 'channel.sqlite'));
    expect(db.prepare('SELECT assistant_id FROM binding').all()).toEqual([{ assistant_id: id }]);
    db.close();
  });

  it('moves and disconnects a WeChat binding in production', async () => {
    const { call, createAssistant } = await boot();
    const id = await createAssistant();
    const base = `/api/yuri/assistants/${id}/weixin`;
    await call('POST', base, {});
    await vi.waitFor(async () => expect((await call('GET', base)).body.status).toBe('connected'));
    const target = `/api/yuri/assistants/${await createAssistant()}/weixin`;
    const { assistantID, revision } = (await call('GET', target)).body.transferSources[0];
    expect((await call('POST', `${target}/transfer`, { sourceAssistantID: assistantID, revision })).body.status).toBe('connected');
    expect((await call('GET', base)).body.status).toBe('disconnected');
    expect((await call('DELETE', target)).body.status).toBe('disconnected');
  });

  it('cancels a WeChat QR renewal without deleting its existing binding', async () => {
    const { call, createAssistant, weixin } = await boot();
    const id = await createAssistant();
    const base = `/api/yuri/assistants/${id}/weixin`;
    await call('POST', `${base}/login`, {});
    await vi.waitFor(async () => expect((await call('GET', base)).body.status).toBe('connected'));
    weixin.api.getQRStatus = async (_origin, _qrcode, _code, signal) => {
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { status: 'wait' };
    };
    expect((await call('POST', `${base}/login`, {})).body).toMatchObject({ status: 'waiting', qrCode: 'image-content' });
    expect((await call('DELETE', `${base}/login`)).body.status).toBe('connected');
    expect((await call('GET', base)).body.status).toBe('connected');
  });
});

const task = {
  name: 'Daily report',
  schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' },
  execution: { prompt: 'private prompt', providerID: 'provider', modelID: 'model' },
};

describe('scheduled tasks', () => {
  const automation: AutomationPortsData = {
    listProjects: async () => [{ id: 'p1', paths: ['/work/p1'] }],
  };

  it('supports CRUD, pause and resume over HTTP', async () => {
    const { call } = await boot({ automation });
    const created = await call('POST', '/api/projects/p1/scheduled-tasks', { task });
    expect(created.status).toBe(201);
    const id = created.body.task.id;
    expect(created.body.task.state.nextRunAt).toBeGreaterThan(Date.now());
    expect((await call('GET', '/api/yuri/scheduled-tasks')).body.tasks).toHaveLength(1);
    expect((await call('PATCH', `/api/yuri/scheduled-tasks/${id}`, { name: 'Renamed' })).body.task.name).toBe('Renamed');
    expect((await call('POST', `/api/yuri/scheduled-tasks/${id}/pause`)).body.task.state.nextRunAt).toBeNull();
    expect((await call('POST', `/api/yuri/scheduled-tasks/${id}/resume`)).body.task.enabled).toBe(true);
    expect((await call('DELETE', `/api/yuri/scheduled-tasks/${id}`)).body.deleted).toBe(true);
    expect((await call('GET', `/api/yuri/scheduled-tasks/${id}`)).status).toBe(404);
    expect((await call('POST', '/api/projects/missing/scheduled-tasks', { task })).status).toBe(404);
  });

  it('supports project-scoped PUT/PATCH/GET/DELETE/run/pause/resume routes used by NSH', async () => {
    const { call } = await boot({ automation });
    const created = await call('PUT', '/api/projects/p1/scheduled-tasks', {
      task: {
        id: 'task_nsh_1',
        name: 'Nightly audit',
        enabled: true,
        schedule: { kind: 'daily', times: ['21:00'], timezone: 'Asia/Shanghai' },
        execution: {
          prompt: '  Inspect memory  ',
          providerID: 'provider',
          modelID: 'model',
          agent: 'build',
          variant: 'high',
          goalEnabled: true,
        },
      },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      created: true,
      schedulerSynced: true,
      task: {
        id: 'task_nsh_1',
        name: 'Nightly audit',
        enabled: true,
        execution: {
          prompt: 'Inspect memory',
          providerID: 'provider',
          modelID: 'model',
          agent: 'build',
          variant: 'high',
          goalEnabled: true,
        },
      },
    });
    expect(created.body.tasks).toHaveLength(1);

    // Full edit via PATCH /api/projects/:projectId/scheduled-tasks (NSH TaskEditor.save)
    const edited = await call('PATCH', '/api/projects/p1/scheduled-tasks', {
      task: {
        id: 'task_nsh_1',
        name: 'Nightly audit updated',
        enabled: true,
        schedule: { kind: 'weekly', times: ['22:30'], weekdays: [1, 5], timezone: 'Asia/Shanghai' },
        execution: {
          prompt: 'Updated prompt',
          providerID: 'provider',
          modelID: 'model-2',
          agent: '',
          variant: '',
          goalEnabled: false,
        },
      },
    });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({
      schedulerSynced: true,
      task: {
        id: 'task_nsh_1',
        name: 'Nightly audit updated',
        schedule: { kind: 'weekly', times: ['22:30'], weekdays: [1, 5], timezone: 'Asia/Shanghai' },
        execution: { prompt: 'Updated prompt', providerID: 'provider', modelID: 'model-2' },
      },
    });
    expect(edited.body.task.execution.agent).toBeUndefined();
    expect(edited.body.task.execution.variant).toBeUndefined();
    expect(edited.body.task.execution.goalEnabled).toBeUndefined();

    // Toggle via PATCH /api/projects/:projectId/scheduled-tasks (NSH catalog.mutate & TaskEditor.taskAction)
    const toggled = await call('PATCH', '/api/projects/p1/scheduled-tasks', {
      task: { id: 'task_nsh_1', enabled: false },
    });
    expect(toggled.status).toBe(200);
    expect(toggled.body).toMatchObject({
      schedulerSynced: true,
      task: { id: 'task_nsh_1', enabled: false },
    });
    expect(toggled.body.tasks).toHaveLength(1);

    // PATCH with missing task id returns 404, missing id field returns 400
    expect((await call('PATCH', '/api/projects/p1/scheduled-tasks', { task: { id: 'missing', enabled: true } })).status).toBe(404);
    expect((await call('PATCH', '/api/projects/p1/scheduled-tasks', { task: { enabled: true } })).status).toBe(400);

    // Project-scoped single-item GET / PATCH / pause / resume / run / DELETE
    expect((await call('GET', '/api/projects/p1/scheduled-tasks/task_nsh_1')).body.task.name).toBe('Nightly audit updated');
    const patchedById = await call('PATCH', '/api/projects/p1/scheduled-tasks/task_nsh_1', {
      task: { name: 'Patched by id' },
    });
    expect(patchedById.status).toBe(200);
    expect(patchedById.body).toMatchObject({ schedulerSynced: true, task: { name: 'Patched by id' } });

    const resumed = await call('POST', '/api/projects/p1/scheduled-tasks/task_nsh_1/resume');
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ schedulerSynced: true, task: { enabled: true } });

    const ran = await call('POST', '/api/projects/p1/scheduled-tasks/task_nsh_1/run');
    expect(ran.status).toBe(200);
    expect(ran.body).toMatchObject({ ok: true, projectId: 'p1', task: { id: 'task_nsh_1' } });
    expect(typeof ran.body.sessionId).toBe('string');

    const paused = await call('POST', '/api/projects/p1/scheduled-tasks/task_nsh_1/pause');
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ schedulerSynced: true, task: { enabled: false } });

    const deleted = await call('DELETE', '/api/projects/p1/scheduled-tasks/task_nsh_1');
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ deleted: true, projectId: 'p1', tasks: [], schedulerSynced: true });
    expect((await call('GET', '/api/projects/p1/scheduled-tasks/task_nsh_1')).status).toBe(404);
  });

  it('pages run history by keyset, exposing prompts only to pending results', async () => {
    const { call } = await boot({ automation });
    const id = (await call('POST', '/api/yuri/scheduled-tasks', { projectId: 'p1', task })).body.task.id;
    for (let index = 0; index < 23; index += 1) {
      expect((await call('POST', `/api/yuri/scheduled-tasks/${id}/run`)).status).toBe(200);
    }
    const first = await call('GET', '/api/yuri/scheduled-task-runs');
    expect(first.body.runs).toHaveLength(20);
    expect(JSON.stringify(first.body)).not.toContain('private prompt');
    const second = await call('GET', `/api/yuri/scheduled-task-runs?before=${first.body.nextCursor}`);
    expect(second.body).toMatchObject({ complete: true, nextCursor: null });
    expect(new Set([...first.body.runs, ...second.body.runs].map((run: { id: string }) => run.id)).size).toBe(23);
    const pending = await call('GET', '/api/yuri/scheduled-task-runs/pending');
    expect(pending.body.runs).toHaveLength(20);
    expect(pending.body.runs[0].prompt).toBe('private prompt');
  });

  it('hands a linked result to the assistant and clears result_pending', async () => {
    const { call, createAssistant, services, replies } = await boot({ automation });
    const assistantID = await createAssistant();
    const id = (await call('POST', '/api/yuri/scheduled-tasks', { projectId: 'p1', task: { ...task, assistantID } }))
      .body.task.id;
    const linked = await call('GET', `/api/yuri/assistants/${assistantID}/scheduled-tasks`);
    expect(linked.body).toMatchObject({
      complete: true,
      tasks: [{ assistantID, projectID: 'p1', taskID: id, task: { id, name: task.name, enabled: true } }],
    });
    await call('POST', `/api/yuri/scheduled-tasks/${id}/run`);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    await services.assistants.whenSettled(assistantID);
    expect((await call('GET', '/api/yuri/scheduled-task-runs/pending')).body.runs).toEqual([]);
  });

  it('deduplicates wake-only success per recipient but delivers additional results and errors once', async () => {
    const { createAssistant, services, replies } = await boot({ automation });
    const first = await createAssistant();
    const second = await createAssistant();
    const { assistants } = services;
    const { task: saved } = await services.scheduledTasks.upsert('p1', { ...task, assistantID: first });
    assistants.linkScheduledTask(second, 'p1', saved.id);
    for (const [index, status] of ['success', 'success', 'error'].entries()) {
      const id = `run_delivery_${index}`;
      await assistants.deliverScriptMessage(first, { text: 'check', turnID: `scheduled_${first}_${id}_1`, taskRunID: id, background: true });
      const report = { id, projectId: 'p1', taskId: saved.id, taskName: saved.name, status, prompt: null,
        error: status === 'error' ? 'failed' : null, outputSummary: index === 1 ? 'additional result' : undefined };
      await assistants.reportScheduledTaskResult(report);
      await assistants.reportScheduledTaskResult(report);
      await assistants.whenSettled();
      expect(replies).toHaveLength(2 + index * 3);
    }
  });

  it('unlinks a deleted project task from every assistant and leaves tasks when deleting their owner', async () => {
    const { call, createAssistant, services } = await boot({ automation });
    const first = await createAssistant();
    const second = await createAssistant();
    const created = await call('POST', '/api/projects/p1/scheduled-tasks', { task: { ...task, assistantID: first } });
    const id = created.body.task.id;
    services.assistants.linkScheduledTask(second, 'p1', id);
    expect((await call('DELETE', `/api/projects/p1/scheduled-tasks/${id}`)).status).toBe(200);
    expect(services.assistants.listScheduledTaskLinks(first)).toEqual([]);
    expect(services.assistants.listScheduledTaskLinks(second)).toEqual([]);
    const remaining = await call('POST', '/api/projects/p1/scheduled-tasks', { task: { ...task, assistantID: first } });
    const row = services.assistants.snapshot().assistants.find((entry) => entry.id === first);
    expect((await call('DELETE', `/api/yuri/assistants/${first}`, { expectedRevision: row?.revision })).status).toBe(200);
    expect((await call('GET', `/api/projects/p1/scheduled-tasks/${remaining.body.task.id}`)).status).toBe(200);
  });

  it('fires a due slot once in production and never in devMode', async () => {
    const run = async (devMode: boolean) => {
      let now = Date.UTC(2026, 0, 1, 8, 0);
      const starts: string[] = [];
      const config: GatewayConfigData = buildGatewayConfig({ dataDir: dir, devMode });
      const db = await openSqliteDb(':memory:');
      let release!: () => void;
      const settled = new Promise<void>((resolve) => { release = resolve; });
      let runner: ReturnType<typeof makeScheduledTaskTestRunner>;
      const service = makeScheduledTasksService({
        config,
        db,
        bus: { publish: () => Effect.succeed({}) } as never,
        clock: () => now,
        ports: {
          listProjects: async () => [{ id: 'p1', paths: ['/work/p1'] }],
          scriptRunner: () => runner,
        },
      });
      runner = makeScheduledTaskTestRunner(service.scriptRunStore, async () => {
        starts.push('ses');
        return 'ses';
      }, () => settled);
      await service.upsert('p1', task);
      now = Date.UTC(2026, 0, 1, 9, 0, 1);
      await Promise.all([service.tick(), service.tick()]);
      const before = service.listRuns().runs.map((item) => item.status);
      release();
      await vi.waitFor(() => expect(service.listRuns().runs.every((run) => run.status === 'success')).toBe(true));
      const after = service.listRuns().runs.map((item) => item.status);
      const tasks = service.list();
      db.close();
      return { starts: starts.length, before, after, tasks: tasks.length, enabled: service.schedulerEnabled };
    };
    expect(await run(false)).toEqual({ starts: 1, before: ['running'], after: ['success'], tasks: 1, enabled: true });
    expect(await run(true)).toEqual({ starts: 0, before: [], after: [], tasks: 1, enabled: false });
    vi.stubEnv('YURI_SCHEDULER_ENABLED', '1');
    expect(await run(true)).toEqual({ starts: 1, before: ['running'], after: ['success'], tasks: 1, enabled: true });
    vi.stubEnv('YURI_SCHEDULER_ENABLED', '0');
    expect(await run(false)).toEqual({ starts: 0, before: [], after: [], tasks: 1, enabled: false });
  });

  it('does not fire a slot another process advanced first', async () => {
    let now = Date.UTC(2026, 0, 1, 8, 0);
    const starts: string[] = [];
    const db = await openSqliteDb(':memory:');
    cleanups.push(async () => db.close());
    // Simulates a second process winning between this tick's read and its compare-and-set.
    const contended = {
      ...db,
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        if (!sql.includes('next_run_at<=?')) return statement;
        return {
          ...statement,
          all: (...params: unknown[]) => {
            const rows = statement.all(...params);
            db.exec('UPDATE scheduled_task SET next_run_at=next_run_at+86400000');
            return rows;
          },
        };
      },
    } as typeof db;
    const service: ReturnType<typeof makeScheduledTasksService> = makeScheduledTasksService({
      config: buildGatewayConfig({ dataDir: dir }),
      db: contended,
      bus: { publish: () => Effect.succeed({}) } as never,
      clock: () => now,
      ports: {
        ...automation,
        scriptRunner: () => makeScheduledTaskTestRunner(service.scriptRunStore, async () => {
          starts.push('ses');
          return 'ses';
        }),
      },
    });
    await service.upsert('p1', task);
    now = Date.UTC(2026, 0, 1, 9, 0, 1);
    await service.tick();
    expect(starts).toEqual([]);
    expect(service.listRuns().runs).toEqual([]);
  });

  it('computes cron, weekly and one-off occurrences', () => {
    const after = Date.UTC(2026, 0, 1, 0, 0); // Thursday
    expect(computeNextRunAt({ kind: 'cron', cron: '30 2 * * *', timezone: 'UTC' }, after)).toBe(Date.UTC(2026, 0, 1, 2, 30));
    expect(computeNextRunAt({ kind: 'weekly', times: ['10:00'], weekdays: [1], timezone: 'UTC' }, after)).toBe(
      Date.UTC(2026, 0, 5, 10, 0),
    );
    expect(computeNextRunAt({ kind: 'once', date: '2026-02-03', time: '04:05', timezone: 'UTC' }, after)).toBe(
      Date.UTC(2026, 1, 3, 4, 5),
    );
    expect(computeNextRunAt({ kind: 'once', date: '2025-02-03', time: '04:05', timezone: 'UTC' }, after)).toBeNull();
  });

  it('fails closed on the managed tool route without a valid token', async () => {
    const { call } = await boot({ automation: { ...automation, managedToolToken: 'expected-token' } });
    const url = '/api/internal/managed-opencode/scheduled-task';
    expect((await call('POST', url, { operation: 'list' })).status).toBe(403);
    expect((await call('POST', url, { operation: 'list' }, { 'x-yuri-scheduled-task-token': 'wrong' })).status).toBe(403);
  });

  it('normalizes managed OpenCode prompt writes through the same script generator', async () => {
    const { call } = await boot({ automation: {
      ...automation,
      managedToolToken: 'expected-token',
      upstream: async (url) => ({ ok: true, status: 200, body: url.endsWith('/message')
        ? [{ id: 'msg_a', model: { providerID: 'p', id: 'm' } }] : { id: 'ses_a', directory: '/work/p1' } }),
    } });
    const headers = { 'x-yuri-scheduled-task-token': 'expected-token' };
    const url = '/api/internal/managed-opencode/scheduled-task';
    const context = { sessionID: 'ses_a', messageID: 'msg_a', directory: '/work/p1' };
    const created = await call('POST', url, { operation: 'create', context, input: { ...task, execution: { prompt: 'Managed prompt' } } }, headers);
    expect(created.body.task.execution).toMatchObject({ kind: 'script', prompt: 'Managed prompt', source: expect.stringContaining('Managed prompt') });
    const updated = await call('POST', url, { operation: 'update', context, input: { taskId: created.body.task.id, execution: { prompt: '/status' } } }, headers);
    expect(updated.body.task.execution).toMatchObject({ kind: 'script', source: expect.stringContaining('"name":"status"') });
  });
});

describe('automatic policies', () => {
  const bus = { publish: () => Effect.succeed({}) } as never;
  const event = (type: string, properties: Record<string, unknown>) =>
    ({ type, properties, directory: '/work' }) as unknown as CanonicalEvent;

  it('auto-accepts by default and respects the nearest explicit session value', async () => {
    const posts: string[] = [];
    const policy = makePermissionAutoAccept({
      config: buildGatewayConfig({ dataDir: dir }),
      bus,
      retryDelaysMs: [0],
      ports: {
        upstream: async (url, options) => {
          if (options?.method === 'POST') posts.push(url);
          return { ok: true, status: 200, body: { data: [] } };
        },
      },
    });
    await policy.handleEvent(event('session.created', { info: { id: 'child', parentID: 'root' } }));
    await policy.handleEvent(event('permission.asked', { id: 'one', sessionID: 'child' }));
    await policy.setSessionPolicy('root', false);
    await policy.handleEvent(event('permission.asked', { id: 'two', sessionID: 'child' }));
    expect(posts).toEqual(['/session/child/permission/one/reply']);
    expect((await policy.snapshot()).sessions).toEqual({ root: false });
  });

  it('approves nothing when the stored policy cannot be read', async () => {
    const config = buildGatewayConfig({ dataDir: dir });
    fs.writeFileSync(config.settingsPath, '{broken');
    const upstream = vi.fn(async () => ({ ok: true, status: 200, body: null }));
    const policy = makePermissionAutoAccept({ config, bus, retryDelaysMs: [0], ports: { upstream } });
    await policy.handleEvent(event('permission.asked', { id: 'one', sessionID: 's' }));
    expect(upstream).not.toHaveBeenCalled();
  });

  const form = {
    id: 'q1',
    sessionID: 's1',
    metadata: { kind: 'question' },
    fields: [{ key: 'choice', type: 'string' }],
  };
  const questionHarness = async () => {
    const posts: unknown[] = [];
    const published: Array<{ type: string; properties: Record<string, unknown> }> = [];
    const trackingBus = {
      publish: (ev: { type: string; properties?: Record<string, unknown> }) => {
        published.push({ type: ev.type, properties: ev.properties ?? {} });
        return Effect.succeed({});
      },
    } as never;
    const upstream = async (_url: string, options?: { method?: string; body?: unknown }): Promise<UpstreamResult> => {
      if (options?.method === 'POST') posts.push(options.body);
      return { ok: true, status: 200, body: { data: form } };
    };
    const question = makeQuestionAutoDelegate({
      config: buildGatewayConfig({ dataDir: dir, runtime: 'test' }),
      bus: trackingBus,
      ports: { upstream },
    });
    cleanups.push(async () => question.dispose());
    await question.load();
    return { question, posts, published };
  };

  it('replies automatically after 30 seconds and populates full snapshot contract fields', async () => {
    const { question, posts, published } = await questionHarness();
    vi.useFakeTimers();
    try {
      await question.handleEvent(event('form.created', { form }));
      const counting = question.snapshot();
      expect(typeof counting.epoch).toBe('string');
      expect(counting.epoch.length).toBeGreaterThan(0);
      expect(counting.coverage).toEqual({ state: 'ready', failedDirectories: [] });
      expect(counting.requests[0]).toMatchObject({
        requestID: 'q1',
        state: 'counting',
        pauseReason: null,
        submittedBy: null,
        resolution: null,
      });
      expect(published.at(-1)).toMatchObject({
        type: 'yuri:question-auto-delegate-changed',
        properties: { epoch: counting.epoch, revision: counting.revision },
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(posts).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(posts).toEqual([{ answer: { choice: QUESTION_AUTO_DELEGATE_ANSWER } }]);
      expect(question.snapshot().requests[0]).toMatchObject({
        state: 'settled',
        submittedBy: 'auto',
        resolution: 'replied',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses a counting question on interaction and prevents automatic reply', async () => {
    const { question, posts } = await questionHarness();
    vi.useFakeTimers();
    try {
      expect(question.pause({ requestID: 'missing', reason: 'interaction' }).outcome).toBe('not_found');
      await question.handleEvent(event('form.created', { form }));
      const paused = question.pause({ requestID: 'q1', sessionID: 's1', directory: '/repo', reason: 'interaction' });
      expect(paused.outcome).toBe('paused');
      expect(paused.snapshot.requests[0]).toMatchObject({
        requestID: 'q1',
        state: 'paused',
        deadlineAt: null,
        pauseReason: 'interaction',
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(posts).toEqual([]);
      question.syncEnabled(false);
      expect(question.snapshot().enabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets only one submission claim a question', async () => {
    const { question, posts } = await questionHarness();
    await question.handleEvent(event('form.created', { form }));
    const submit = () => question.submit({ requestID: 'q1', kind: 'reply', authority: 'manual', answers: [['yes']] });
    const [first, second] = await Promise.all([submit(), submit()]);
    expect(first.status).toBe(200);
    expect(second).toMatchObject({ status: 409, body: { code: 'question_submission_claimed' } });
    expect(posts).toEqual([{ answer: { choice: 'yes' } }]);
  });

  it('recovers an untracked question from the pending list before a manual reply', async () => {
    const posts: string[] = [];
    const question = makeQuestionAutoDelegate({
      config: buildGatewayConfig({ dataDir: dir, runtime: 'test' }),
      bus,
      ports: {
        upstream: async (url, options) => {
          if (options?.method === 'POST') posts.push(url);
          return { ok: true, status: 200, body: { data: url === '/form' ? [form] : form } };
        },
      },
    });
    cleanups.push(async () => question.dispose());
    const reply = (requestID: string) =>
      question.submit({ requestID, kind: 'reply', authority: 'manual', answers: [['yes']] });
    expect((await reply('unknown')).status).toBe(404);
    expect((await reply('q1')).status).toBe(200);
    expect(posts).toEqual(['/session/s1/form/q1/reply']);
  });

  it('serves both policies over HTTP', async () => {
    const { call } = await boot();
    expect((await call('PUT', '/api/permission-auto-accept/sessions/s1', { enabled: false })).body.sessions).toEqual({
      s1: false,
    });
    expect((await call('GET', '/api/question-auto-delegate')).body).toMatchObject({
      enabled: true,
      delayMs: 30_000,
      coverage: { state: 'ready', failedDirectories: [] },
    });
    expect(typeof (await call('GET', '/api/question-auto-delegate')).body.epoch).toBe('string');
    expect((await call('POST', '/api/question-auto-delegate/requests/q1/pause', { reason: 'interaction' })).body).toMatchObject({
      outcome: 'not_found',
      snapshot: { enabled: true, delayMs: 30_000 },
    });
    expect((await call('PUT', '/api/question-auto-delegate', { enabled: false })).body.enabled).toBe(false);
    expect((await call('GET', '/api/question-auto-delegate/requests')).body.requests).toEqual([]);
    expect((await call('POST', '/api/question/q1/reply', {})).status).toBe(400);
  });

  it('registers only one gateway as the auto-delegate owner on a shared OpenCode service and honors pauses across gateways', async () => {
    const sharedStateDir = path.join(dir, 'shared-auto-policies');
    const dirA = path.join(dir, 'gw-a');
    const dirB = path.join(dir, 'gw-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const postsA: unknown[] = [];
    const postsB: unknown[] = [];
    const makeUpstream = (bucket: unknown[]) => async (_url: string, options?: { method?: string; body?: unknown }): Promise<UpstreamResult> => {
      if (options?.method === 'POST') bucket.push(options.body);
      return { ok: true, status: 200, body: { data: form } };
    };

    const gwA = makeQuestionAutoDelegate({
      config: buildGatewayConfig({ dataDir: dirA, devMode: false, autoPolicyStateDir: sharedStateDir }),
      bus,
      ports: { upstream: makeUpstream(postsA) },
    });
    const gwB = makeQuestionAutoDelegate({
      config: buildGatewayConfig({ dataDir: dirB, devMode: true, autoPolicyStateDir: sharedStateDir }),
      bus,
      ports: { upstream: makeUpstream(postsB) },
    });
    cleanups.push(async () => {
      gwB.dispose();
      gwA.dispose();
    });
    await gwA.load();
    await gwB.load();

    vi.useFakeTimers();
    try {
      // 1. Both gateways see the same question, user pauses on Owner (gwA): neither auto-replies.
      await gwA.handleEvent(event('form.created', { form }));
      await gwB.handleEvent(event('form.created', { form }));
      expect(gwA.pause({ requestID: 'q1', sessionID: 's1', directory: '/work', reason: 'interaction' }).outcome).toBe('paused');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(postsA).toEqual([]);
      expect(postsB).toEqual([]);

      // 2. Next question, neither pauses: only Owner (gwA) submits ONE auto-reply (standby gwB does not arm a timer).
      const form2 = { ...form, id: 'q2' };
      const postsA2: unknown[] = [];
      const postsB2: unknown[] = [];
      const gwA2 = makeQuestionAutoDelegate({
        config: buildGatewayConfig({ dataDir: dirA, devMode: false, autoPolicyStateDir: sharedStateDir + '-2' }),
        bus,
        ports: {
          upstream: async (_url, options) => {
            if (options?.method === 'POST') postsA2.push(options.body);
            return { ok: true, status: 200, body: { data: form2 } };
          },
        },
      });
      const gwB2 = makeQuestionAutoDelegate({
        config: buildGatewayConfig({ dataDir: dirB, devMode: true, autoPolicyStateDir: sharedStateDir + '-2' }),
        bus,
        ports: {
          upstream: async (_url, options) => {
            if (options?.method === 'POST') postsB2.push(options.body);
            return { ok: true, status: 200, body: { data: form2 } };
          },
        },
      });
      cleanups.push(async () => {
        gwB2.dispose();
        gwA2.dispose();
      });
      await gwA2.load();
      await gwB2.load();
      await gwA2.handleEvent(event('form.created', { form: form2 }));
      await gwB2.handleEvent(event('form.created', { form: form2 }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(postsA2).toHaveLength(1);
      expect(postsB2).toHaveLength(0);

      // 3. User clicks option in Standby (gwB2): Owner (gwA2) must NOT auto-reply.
      const form3 = { ...form, id: 'q3' };
      await gwA2.handleEvent(event('form.created', { form: form3 }));
      await gwB2.handleEvent(event('form.created', { form: form3 }));
      expect(gwB2.pause({ requestID: 'q3', sessionID: 's1', directory: '/work', reason: 'interaction' }).outcome).toBe('paused');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(postsA2).toHaveLength(1);
      expect(postsB2).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preempts a dev owner when a non-dev gateway starts and fails over when the owner disposes', async () => {
    const sharedStateDir = path.join(dir, 'shared-preempt');
    const dirDev = path.join(dir, 'gw-dev');
    const dirProd = path.join(dir, 'gw-prod');
    fs.mkdirSync(dirDev, { recursive: true });
    fs.mkdirSync(dirProd, { recursive: true });
    const devPosts: unknown[] = [];
    const prodPosts: unknown[] = [];
    const devForm = { ...form, id: 'q_dev' };

    const devGw = makeQuestionAutoDelegate({
      config: buildGatewayConfig({ dataDir: dirDev, devMode: true, autoPolicyStateDir: sharedStateDir }),
      bus,
      ports: {
        upstream: async (_url, options) => {
          if (options?.method === 'POST') devPosts.push(options.body);
          return { ok: true, status: 200, body: { data: devForm } };
        },
      },
    });
    const prodGw = makeQuestionAutoDelegate({
      config: buildGatewayConfig({ dataDir: dirProd, devMode: false, autoPolicyStateDir: sharedStateDir }),
      bus,
      ports: {
        upstream: async (_url, options) => {
          if (options?.method === 'POST') prodPosts.push(options.body);
          return { ok: true, status: 200, body: { data: devForm } };
        },
      },
    });
    cleanups.push(async () => {
      prodGw.dispose();
      devGw.dispose();
    });

    vi.useFakeTimers();
    try {
      await devGw.load();
      await devGw.handleEvent(event('form.created', { form: devForm }));
      // Production starts while dev is counting: production preempts ownership, so dev's timer yields.
      await prodGw.load();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(devPosts).toEqual([]);

      // After production disposes, dev can reclaim ownership for a new question.
      prodGw.dispose();
      const afterForm = { ...form, id: 'q_after' };
      const devPostsAfter: unknown[] = [];
      const devGw2 = makeQuestionAutoDelegate({
        config: buildGatewayConfig({ dataDir: dirDev, devMode: true, autoPolicyStateDir: sharedStateDir }),
        bus,
        ports: {
          upstream: async (_url, options) => {
            if (options?.method === 'POST') devPostsAfter.push(options.body);
            return { ok: true, status: 200, body: { data: afterForm } };
          },
        },
      });
      cleanups.push(async () => devGw2.dispose());
      await devGw2.load();
      await devGw2.handleEvent(event('form.created', { form: afterForm }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(devPostsAfter).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps pause state when interaction arrives before form.created and isolates permission auto-accept to the single owner', async () => {
    const sharedStateDir = path.join(dir, 'shared-early-pause');
    const dirA = path.join(dir, 'perm-a');
    const dirB = path.join(dir, 'perm-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    // Early pause before form.created prevents arming when form.created arrives.
    const earlyForm = { ...form, id: 'q_early' };
    const earlyPosts: unknown[] = [];
    const q = makeQuestionAutoDelegate({
      config: buildGatewayConfig({ dataDir: dirA, devMode: false, autoPolicyStateDir: sharedStateDir }),
      bus,
      ports: {
        upstream: async (_url, options) => {
          if (options?.method === 'POST') earlyPosts.push(options.body);
          return { ok: true, status: 200, body: { data: earlyForm } };
        },
      },
    });
    cleanups.push(async () => q.dispose());
    await q.load();
    vi.useFakeTimers();
    try {
      expect(q.pause({ requestID: 'q_early', reason: 'interaction' }).outcome).toBe('not_found');
      await q.handleEvent(event('form.created', { form: earlyForm }));
      expect(q.snapshot().requests.find((r) => r.requestID === 'q_early')).toMatchObject({
        state: 'paused',
        pauseReason: 'interaction',
        deadlineAt: null,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(earlyPosts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }

    // Permission auto-accept: Owner disables session s1; Standby (default allow) must NOT auto-accept.
    const permStateDir = path.join(dir, 'shared-perm-owner');
    const postsA: string[] = [];
    const postsB: string[] = [];
    const permA = makePermissionAutoAccept({
      config: buildGatewayConfig({ dataDir: dirA, devMode: false, autoPolicyStateDir: permStateDir }),
      bus,
      retryDelaysMs: [0],
      ports: {
        upstream: async (url, options) => {
          if (options?.method === 'POST') postsA.push(url);
          return { ok: true, status: 200, body: { data: [] } };
        },
      },
    });
    const permB = makePermissionAutoAccept({
      config: buildGatewayConfig({ dataDir: dirB, devMode: true, autoPolicyStateDir: permStateDir }),
      bus,
      retryDelaysMs: [0],
      ports: {
        upstream: async (url, options) => {
          if (options?.method === 'POST') postsB.push(url);
          return { ok: true, status: 200, body: { data: [] } };
        },
      },
    });
    cleanups.push(async () => {
      permB.dispose();
      permA.dispose();
    });
    await permA.setSessionPolicy('s_perm', false);
    await permA.handleEvent(event('permission.asked', { id: 'p1', sessionID: 's_perm' }));
    await permB.handleEvent(event('permission.asked', { id: 'p1', sessionID: 's_perm' }));
    expect(postsA).toEqual([]);
    expect(postsB).toEqual([]);
  });
});
