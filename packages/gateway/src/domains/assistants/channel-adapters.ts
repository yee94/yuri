import { randomUUID } from 'node:crypto';
import { sleep } from 'radashi';
import { Effect } from 'effect';
import { GatewayRuntimeError } from '../../core/errors.ts';
import type { ChannelAdapter, YuriChannelInboundMessage } from '../../core/types.ts';

export type EnterpriseProvider = 'wecom' | 'lark' | 'dingtalk';
export const ENTERPRISE_PROVIDERS: ReadonlyArray<EnterpriseProvider> = ['wecom', 'lark', 'dingtalk'];

const CONNECT_TIMEOUT_MS = 20_000;
const MAX_TEXT_CHARS = 20_000;
const WECOM_STREAM_TTL_MS = 5 * 60 * 1000;
const WECOM_MAX_PENDING_FRAMES = 64;

export const channelError = (provider: string, code: string, recoverable = true) =>
  new GatewayRuntimeError({ instanceId: `channel:${provider}`, code, message: code, recoverable });

const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, MAX_TEXT_CHARS) : '');

const credentials = (provider: string, config: Record<string, unknown>) => {
  const { clientID, clientSecret } = config;
  if (typeof clientID !== 'string' || !clientID || typeof clientSecret !== 'string' || !clientSecret) {
    throw channelError(provider, 'validation_error', false);
  }
  return { clientID, clientSecret };
};

/** Vendor logs can contain URLs, IDs and message bodies, so nothing is forwarded. */
const silentLogger = () => {
  const logger = { child: () => logger, debug() {}, info() {}, warn() {}, error() {}, trace() {} };
  return logger;
};

const withTimeout = <T>(promise: Promise<T>, onTimeout: () => Error): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), CONNECT_TIMEOUT_MS);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const attempt = <T>(provider: string, work: () => Promise<T>, fallback = 'network_error') =>
  Effect.tryPromise({
    try: work,
    catch: (error) =>
      error instanceof GatewayRuntimeError ? error : channelError(provider, fallback),
  });

const inbound = (
  provider: EnterpriseProvider,
  config: Record<string, unknown>,
  message: Pick<YuriChannelInboundMessage, 'deliveryId' | 'senderId' | 'chatId' | 'text'> & {
    attachments?: YuriChannelInboundMessage['attachments'];
    raw?: Record<string, unknown>;
  },
): YuriChannelInboundMessage => ({
  provider,
  assistantId: String(config.assistantId ?? ''),
  receivedAt: Date.now(),
  ...message,
});

export interface WecomClientLike {
  on(event: string, handler: (payload: any) => void): unknown;
  connect(): unknown;
  disconnect(): void;
  replyStream?(
    frame: { headers: { req_id: string } },
    streamId: string,
    content: string,
    finish?: boolean,
  ): Promise<{ errcode?: number; headers?: { req_id?: string } }>;
  sendMessage(chatId: string, body: Record<string, unknown>): Promise<{ errcode?: number; headers?: { req_id?: string } }>;
  uploadMedia(buffer: Buffer, options: { type: 'image'; filename: string }): Promise<{ media_id?: string }>;
  sendMediaMessage(chatId: string, type: 'image', mediaId: string): Promise<{ errcode?: number; headers?: { req_id?: string } }>;
}

interface WecomReplyFrame {
  readonly frame: { headers: { req_id: string } };
  readonly streamId: string;
  started: boolean;
  finished: boolean;
  readonly expiresAt: number;
}

async function loadWecomClient() {
  const { WSClient } = await import('@wecom/aibot-node-sdk');
  return (options: { botId: string; secret: string; logger: unknown }) =>
    new WSClient(options as never) as unknown as WecomClientLike;
}

export function createWecomAdapter(
  clientFactory?: (options: { botId: string; secret: string; logger: unknown }) => WecomClientLike,
): ChannelAdapter {
  const live = new Map<string, { client: WecomClientLike; ready: boolean; frames: Map<string, WecomReplyFrame> }>();
  return {
    provider: 'wecom',
    connect: (config, onMessage, hooks) =>
      attempt('wecom', async () => {
        const { clientID, clientSecret } = credentials('wecom', config);
        if (live.has(clientID)) throw channelError('wecom', 'channel_in_use');
        const factory = clientFactory ?? (await loadWecomClient());
        const client = factory({ botId: clientID, secret: clientSecret, logger: silentLogger() });
        const entry = { client, ready: false, frames: new Map<string, WecomReplyFrame>() };
        let status = 'connecting';
        let settled = false;
        live.set(clientID, entry);
        const close = () => {
          entry.ready = false;
          entry.frames.clear();
          if (live.get(clientID) === entry) live.delete(clientID);
          client.disconnect();
        };
        const ready = new Promise<void>((resolve, reject) => {
          client.on('authenticated', () => {
            entry.ready = true;
            status = 'connected';
            if (!settled) {
              settled = true;
              resolve();
            }
          });
          client.on('reconnecting', () => {
            entry.ready = false;
            status = 'reconnecting';
          });
          client.on('disconnected', () => {
            entry.ready = false;
            status = 'reconnecting';
          });
          client.on('event.disconnected_event', () => {
            status = 'error';
            close();
            if (!settled) {
              settled = true;
              reject(channelError('wecom', 'connection_replaced', false));
            } else {
              hooks?.onError?.('connection_replaced', true);
            }
          });
          client.on('error', (error: { code?: string; message?: string }) => {
            entry.ready = false;
            if (error?.code === 'WS_AUTH_FAILURE_EXHAUSTED' || /authentication failed/i.test(error?.message ?? '')) {
              status = 'error';
              close();
              if (!settled) {
                settled = true;
                reject(channelError('wecom', 'auth_expired', false));
              } else {
                hooks?.onError?.('auth_expired', true);
              }
            }
          });
        });
        client.on('message', (frame: { headers?: { req_id?: string }; body?: Record<string, any> }) => {
          const body = frame?.body;
          // Group chats are never executed.
          if (!body || body.chattype !== 'single' || !body.msgid || !body.from?.userid) return;
          const deliveryId = String(body.msgid);
          const reqId = typeof frame?.headers?.req_id === 'string' ? frame.headers.req_id : '';
          if (reqId) {
            if (entry.frames.size >= WECOM_MAX_PENDING_FRAMES) {
              const oldest = entry.frames.keys().next().value;
              if (oldest !== undefined) entry.frames.delete(oldest);
            }
            entry.frames.set(deliveryId, {
              frame: { headers: { req_id: reqId } },
              streamId: `yuri_stream_${randomUUID().replace(/-/g, '')}`,
              started: false,
              finished: false,
              expiresAt: Date.now() + WECOM_STREAM_TTL_MS,
            });
          }
          const content =
            body.msgtype === 'text'
              ? body.text?.content
              : body.msgtype === 'voice'
                ? body.voice?.content
                : body.msgtype === 'mixed'
                  ? (body.mixed?.msg_item ?? []).map((item: any) => item?.text?.content).filter(Boolean).join('\n')
                  : '';
          void onMessage(
            inbound('wecom', config, {
              deliveryId,
              senderId: String(body.from.userid),
              chatId: String(body.from.userid),
              text: text(content),
              raw: { chatType: 'private', msgtype: String(body.msgtype ?? '') },
            }),
          ).catch(() => {
            status = 'error';
          });
        });
        try {
          client.connect();
          await withTimeout(ready, () => channelError('wecom', 'network_error'));
        } catch (error) {
          close();
          throw error;
        }
        return { disconnect: () => Effect.sync(close), status: () => status };
      }),
    setTyping: (config, input) =>
      Effect.promise(async () => {
        try {
          const { clientID } = credentials('wecom', config);
          const entry = live.get(clientID);
          if (!entry?.ready || !entry.client.replyStream || !input.replyToId) return;
          const pending = entry.frames.get(input.replyToId);
          if (!pending || pending.finished) return;
          if (Date.now() > pending.expiresAt) {
            entry.frames.delete(input.replyToId);
            return;
          }
          const zh = String(input.language ?? config.language ?? '').startsWith('zh');
          if (input.active) {
            if (pending.started) return;
            pending.started = true;
            const res = await entry.client.replyStream(pending.frame, pending.streamId, zh ? '正在思考…' : 'Thinking…', false);
            if (res && res.errcode !== undefined && res.errcode !== 0) {
              pending.started = false;
              entry.frames.delete(input.replyToId);
            }
          } else if (pending.started) {
            pending.finished = true;
            entry.frames.delete(input.replyToId);
            await entry.client.replyStream(pending.frame, pending.streamId, zh ? '已处理。' : 'Done.', true);
          } else {
            entry.frames.delete(input.replyToId);
          }
        } catch {
          // Presence is best-effort and never blocks contact delivery.
        }
      }),
    send: (config, message) =>
      attempt(
        'wecom',
        async () => {
          const { clientID } = credentials('wecom', config);
          const entry = live.get(clientID);
          if (!entry?.ready) throw channelError('wecom', 'network_error');
          let mediaId: string | undefined;
          const image = message.images?.[0];
          if (image) {
            const uploaded = await entry.client
              .uploadMedia(Buffer.from(image.bytes), { type: 'image', filename: image.name })
              .catch(() => null);
            // Uploading never delivers a chat message, so this failure is definite.
            if (!uploaded?.media_id) throw channelError('wecom', 'delivery_failed');
            mediaId = uploaded.media_id;
          }
          if (!mediaId && message.replyToId && entry.client.replyStream) {
            const pending = entry.frames.get(message.replyToId);
            if (pending && pending.started && !pending.finished && Date.now() <= pending.expiresAt) {
              pending.finished = true;
              entry.frames.delete(message.replyToId);
              let fallback = false;
              const streamFrame = await entry.client
                .replyStream(pending.frame, pending.streamId, message.text, true)
                .catch((error: { errcode?: number }) => {
                  if (Number.isFinite(error?.errcode)) {
                    fallback = true;
                    return null;
                  }
                  throw channelError('wecom', 'delivery_unknown', false);
                });
              if (!fallback && streamFrame && (streamFrame.errcode === undefined || streamFrame.errcode === 0)) {
                return { externalMessageId: streamFrame.headers?.req_id ?? message.deliveryId };
              }
            }
          }
          // Resolves only after the platform ACK.
          const frame = await (mediaId
            ? entry.client.sendMediaMessage(message.chatId, 'image', mediaId)
            : entry.client.sendMessage(message.chatId, { msgtype: 'markdown', markdown: { content: message.text } })
          ).catch((error: { errcode?: number }) => {
            throw channelError('wecom', Number.isFinite(error?.errcode) ? 'delivery_failed' : 'delivery_unknown', false);
          });
          if (frame.errcode !== 0) throw channelError('wecom', 'delivery_failed');
          return { externalMessageId: frame.headers?.req_id ?? message.deliveryId };
        },
        'delivery_unknown',
      ),
  };
}

export interface LarkAdapterDeps {
  readonly adapterFactory?: (options: Record<string, unknown>) => any;
  readonly channelFactory?: (options: any) => any;
  readonly normalizeEvent?: (raw: unknown, options: Record<string, unknown>) => Promise<unknown>;
  readonly fetchImpl?: typeof fetch;
}

async function postJson(
  provider: string,
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Record<string, any>> {
  const form = body instanceof FormData;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: form ? headers : { 'Content-Type': 'application/json', ...headers },
    body: form ? body : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw channelError(provider, response.status === 401 || response.status === 403 ? 'auth_expired' : 'delivery_failed');
  }
  return (await response.json()) as Record<string, any>;
}

export function createLarkChannelAdapter(deps: LarkAdapterDeps = {}): ChannelAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = 'https://open.feishu.cn';
  return {
    provider: 'lark',
    connect: (config, onMessage) =>
      attempt('lark', async () => {
        const { clientID, clientSecret } = credentials('lark', config);
        const lark = await import('@larksuite/channel');
        const adapterFactory =
          deps.adapterFactory ?? ((await import('@larksuite/vercel-chat-adapter')).createLarkAdapter as (o: any) => any);
        const channelFactory =
          deps.channelFactory ?? ((options: any) => lark.createLarkChannel({ ...options, retry: { maxAttempts: 1 } }));
        const normalizeEvent = deps.normalizeEvent ?? (lark.normalize as unknown as NonNullable<LarkAdapterDeps['normalizeEvent']>);
        let channel: any;
        let off: (() => void) | undefined;
        let status = 'connecting';
        const adapter = adapterFactory({
          appId: clientID,
          appSecret: clientSecret,
          logger: silentLogger(),
          // The raw handler is installed before connect(); Feishu is ACKed only after it resolves.
          channelFactory: (options: unknown) => {
            channel = channelFactory(options);
            off = channel.onRawEvent('im.message.receive_v1', async (raw: unknown) => {
              const normalized = (await normalizeEvent(raw, {
                botIdentity: channel.getBotIdentity(),
                stripBotMentions: true,
              })) as Record<string, any>;
              const parsed = adapter.parseMessage(normalized);
              const source = parsed?.raw;
              if (!source || source.chatType !== 'p2p' || source.senderType !== 'user') return;
              const senderId = String(parsed.author?.userId ?? source.senderId ?? '');
              const deliveryId = String(parsed.id ?? source.messageId ?? '');
              if (!senderId || !deliveryId) return;
              await onMessage(
                inbound('lark', config, {
                  deliveryId,
                  senderId,
                  chatId: senderId,
                  text: text(parsed.text ?? source.content),
                  raw: { chatType: 'private' },
                }),
              );
            });
            return channel;
          },
        });
        const disconnect = async () => {
          off?.();
          await adapter.disconnect?.();
        };
        try {
          await withTimeout(
            Promise.resolve(
              adapter.initialize({
                getLogger: silentLogger,
                async processMessage() {},
                async processAction() {},
                processReaction() {},
              }),
            ),
            () => channelError('lark', 'network_error'),
          );
        } catch (error) {
          await disconnect().catch(() => {});
          throw error;
        }
        status = 'connected';
        channel?.on?.('reconnecting', () => {
          status = 'reconnecting';
        });
        channel?.on?.('reconnected', () => {
          status = 'connected';
        });
        return {
          disconnect: () => Effect.promise(() => disconnect().catch(() => {})),
          status: () => (channel?.getConnectionStatus?.()?.state === 'failed' ? 'error' : status),
        };
      }),
    // Direct HTTP keeps a stable `uuid` for a single idempotent attempt.
    send: (config, message) =>
      attempt(
        'lark',
        async () => {
          const { clientID, clientSecret } = credentials('lark', config);
          const auth = await postJson('lark', fetchImpl, `${origin}/open-apis/auth/v3/tenant_access_token/internal`, {
            app_id: clientID,
            app_secret: clientSecret,
          });
          if (auth.code !== 0 || !auth.tenant_access_token) throw channelError('lark', 'auth_expired', false);
          const headers = { Authorization: `Bearer ${auth.tenant_access_token}` };
          let imageKey: string | undefined;
          const image = message.images?.[0];
          if (image) {
            const form = new FormData();
            form.append('image_type', 'message');
            form.append('image', new Blob([image.bytes as BlobPart], { type: image.mimeType }), image.name);
            const uploaded = await postJson('lark', fetchImpl, `${origin}/open-apis/im/v1/images`, form, headers);
            imageKey = uploaded.data?.image_key;
            if (uploaded.code !== 0 || !imageKey) throw channelError('lark', 'delivery_failed');
          }
          const sent = await postJson(
            'lark',
            fetchImpl,
            `${origin}/open-apis/im/v1/messages?receive_id_type=open_id`,
            {
              receive_id: message.chatId,
              msg_type: imageKey ? 'image' : 'text',
              content: JSON.stringify(imageKey ? { image_key: imageKey } : { text: message.text }),
              uuid: message.deliveryId.slice(-50),
            },
            headers,
          );
          if (sent.code !== 0) throw channelError('lark', 'delivery_failed');
          return { externalMessageId: String(sent.data?.message_id ?? message.deliveryId) };
        },
        'delivery_unknown',
      ),
  };
}

export interface DingtalkClientLike {
  registerCallbackListener(topic: string, handler: (frame: any) => unknown): unknown;
  socketCallBackResponse(messageId: string, result: unknown): void;
  connect(): Promise<void>;
  disconnect(): void;
  readonly connected?: boolean;
  readonly registered?: boolean;
}

async function loadDingtalkClient() {
  const { DWClient } = await import('dingtalk-stream');
  return (options: { clientId: string; clientSecret: string }) => new DWClient(options) as unknown as DingtalkClientLike;
}

export function createDingtalkAdapter(
  deps: {
    clientFactory?: (options: { clientId: string; clientSecret: string }) => DingtalkClientLike;
    fetchImpl?: typeof fetch;
  } = {},
): ChannelAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = 'https://api.dingtalk.com';
  // In memory only, keyed by credentials so a rotated secret never reuses the old token.
  const tokens = new Map<string, { expiresAt: number; value: Promise<string> }>();
  const tokenKey = (clientID: string, clientSecret: string) => JSON.stringify([clientID, clientSecret]);
  const accessToken = (clientID: string, clientSecret: string): Promise<string> => {
    const key = tokenKey(clientID, clientSecret);
    const cached = tokens.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    // `Infinity` while in flight, so concurrent sends share this request.
    const entry = { expiresAt: Infinity, value: Promise.resolve('') };
    entry.value = (async () => {
      const auth = await postJson('dingtalk', fetchImpl, `${origin}/v1.0/oauth2/accessToken`, {
        appKey: clientID,
        appSecret: clientSecret,
      });
      if (!auth.accessToken) throw channelError('dingtalk', 'auth_expired', false);
      entry.expiresAt = Date.now() + (Number(auth.expireIn || 0) - 60) * 1000;
      return String(auth.accessToken);
    })().catch((error) => {
      if (tokens.get(key) === entry) tokens.delete(key);
      throw error;
    });
    tokens.set(key, entry);
    return entry.value;
  };
  return {
    provider: 'dingtalk',
    connect: (config, onMessage) =>
      attempt('dingtalk', async () => {
        const { clientID, clientSecret } = credentials('dingtalk', config);
        const factory = deps.clientFactory ?? (await loadDingtalkClient());
        const client = factory({ clientId: clientID, clientSecret });
        let closed = false;
        client.registerCallbackListener('/v1.0/im/bot/messages/get', async (frame) => {
          if (closed) return;
          const acknowledge = () => client.socketCallBackResponse(frame.headers?.messageId, {});
          let body: Record<string, any>;
          try {
            body = JSON.parse(frame.data);
          } catch {
            return acknowledge();
          }
          const senderId = String(body.senderStaffId || body.senderId || '');
          const deliveryId = String(body.msgId || frame.headers?.messageId || '');
          if (body.conversationType !== '1' || !senderId || !deliveryId) return acknowledge();
          try {
            await onMessage(
              inbound('dingtalk', config, {
                deliveryId,
                senderId,
                chatId: senderId,
                text: text(body.text?.content ?? body.content?.recognition),
                raw: { chatType: 'private' },
              }),
            );
            acknowledge();
          } catch {
            // No ACK: the platform redelivers and the durable receipt deduplicates.
          }
        });
        const disconnect = () => {
          closed = true;
          client.disconnect();
        };
        try {
          await withTimeout(client.connect(), () => channelError('dingtalk', 'network_error'));
          // `connect()` swallows endpoint failures; readiness is observed on the client.
          const deadline = Date.now() + CONNECT_TIMEOUT_MS;
          while (client.connected === false) {
            if (Date.now() > deadline) throw channelError('dingtalk', 'network_error');
            await sleep(100);
          }
        } catch (error) {
          disconnect();
          throw error;
        }
        return {
          disconnect: () => Effect.sync(disconnect),
          status: () => (client.connected === false ? 'reconnecting' : 'connected'),
        };
      }),
    send: (config, message) =>
      attempt(
        'dingtalk',
        async () => {
          const { clientID, clientSecret } = credentials('dingtalk', config);
          const token = await accessToken(clientID, clientSecret);
          // A rejected token is dropped so the next send fetches a fresh one.
          const authorized = async (request: Promise<Record<string, any>>) =>
            request.catch((error) => {
              if (error?.code === 'auth_expired') tokens.delete(tokenKey(clientID, clientSecret));
              throw error;
            });
          let mediaId: string | undefined;
          const image = message.images?.[0];
          if (image) {
            const form = new FormData();
            form.append('media', new Blob([image.bytes as BlobPart], { type: image.mimeType }), image.name);
            const query = new URLSearchParams({ access_token: token, type: 'image' });
            const uploaded = await authorized(
              postJson('dingtalk', fetchImpl, `https://oapi.dingtalk.com/media/upload?${query}`, form),
            );
            mediaId = uploaded.media_id;
            if (!mediaId) throw channelError('dingtalk', 'delivery_failed');
          }
          const sent = await authorized(postJson(
            'dingtalk',
            fetchImpl,
            `${origin}/v1.0/robot/oToMessages/batchSend`,
            {
              robotCode: clientID,
              userIds: [message.chatId],
              msgKey: mediaId ? 'sampleImageMsg' : 'sampleText',
              msgParam: JSON.stringify(mediaId ? { photoURL: mediaId } : { content: message.text }),
            },
            { 'x-acs-dingtalk-access-token': token },
          ));
          if (!sent.processQueryKey || sent.invalidStaffIdList?.length) throw channelError('dingtalk', 'delivery_failed');
          return { externalMessageId: String(sent.processQueryKey) };
        },
        'delivery_unknown',
      ),
  };
}

export const createDefaultChannelAdapters = (): Record<EnterpriseProvider, ChannelAdapter> => ({
  wecom: createWecomAdapter(),
  lark: createLarkChannelAdapter(),
  dingtalk: createDingtalkAdapter(),
});
