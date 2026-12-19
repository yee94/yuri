import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { GatewayConfig } from '../../core/config.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import type { ChannelAdapter, YuriChannelInboundMessage } from '../../core/types.ts';
import { createDefaultChannelAdapters, ENTERPRISE_PROVIDERS, type EnterpriseProvider } from './channel-adapters.ts';
import { openPrivateDb } from './private-db.ts';
import { AssistantsService, SETTLE_ERROR_TEXT, isChannelTurn, type AssistantsServiceShape } from './service.ts';
import { addColumn, createProcessLease, httpError, invalid, sha256 } from './support.ts';
import { encodeTOON } from './toon.ts';
import { downloadChannelImage, findMarkdownImages, stripMarkdownImages } from './channel-media.ts';

export const OUTBOUND_MAX_IMAGES = 8;
export const OUTBOUND_MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const BACKLOG_MAX = 100;
const MAX_TEXT = 20_000;
const MAX_ACCOUNT_FIELD = 256;
const MAX_ATTEMPTS = 3;
const DISCOVERY_TIMEOUT_MS = 90_000;

const status = (code: string) =>
  code === 'channel_disabled'
    ? 403
    : code === 'not_found'
      ? 404
      : ['account_in_use', 'channel_in_use', 'binding_changed', 'connection_replaced', 'idempotency_conflict'].includes(code)
        ? 409
        : ['network_error', 'upstream_error'].includes(code)
          ? 502
          : 400;
const fail = (code: string) => httpError(status(code), code);
const errorCode = (error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' ? code : 'channel_error';
};

/** Persisted rows and shared UI use `feishu`; the adapter contract calls it `lark`. */
const parseProvider = (value: string): { stored: string; adapter: EnterpriseProvider } => {
  const adapter = (value === 'feishu' ? 'lark' : value) as EnterpriseProvider;
  if (!ENTERPRISE_PROVIDERS.includes(adapter)) throw fail('unsupported_provider');
  return { stored: adapter === 'lark' ? 'feishu' : adapter, adapter };
};

interface ChannelRow {
  assistant_id: string;
  provider: string;
  epoch: string;
  client_id: string;
  client_secret: string;
  owner_id: string;
  language: string;
  target: string;
  generation: number;
  ordinal: number;
  status: string;
  error: string | null;
}
interface InboxRow {
  id: string;
  text: string;
  payload: string;
  target: string;
}
interface OutboxRow {
  id: string;
  target: string;
  text: string;
  image: string;
  state: string;
  attempts: number;
}

export interface OutboundImage {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export function assertOutboundLimits(images: ReadonlyArray<{ readonly bytes: Uint8Array }>): void {
  if (images.length > OUTBOUND_MAX_IMAGES) throw httpError(413, 'too_many_images', `At most ${OUTBOUND_MAX_IMAGES} images per batch`);
  if (images.reduce((total, image) => total + image.bytes.byteLength, 0) > OUTBOUND_MAX_IMAGE_BYTES) {
    throw httpError(413, 'images_too_large', 'Images exceed the 50 MiB batch limit');
  }
}

/** Drops credential, media and URL shaped fields before external metadata reaches the model. */
export function projectMetadata(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return /^(?:https?|data|file):/i.test(value) ? '[url omitted]' : value.slice(0, 2000);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4 || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return value.slice(0, 16).map((item) => projectMetadata(item, depth + 1) ?? null);
  const entries = Object.entries(value)
    .filter(([key]) => !/token|secret|key|password|auth|url|cookie|ticket|raw|platform|chatType/i.test(key))
    .slice(0, 32)
    .map(([key, child]) => [key, projectMetadata(child, depth + 1)] as const)
    .filter(([, child]) => child !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

const FEEDBACK = {
  zh: {
    interrupted: 'Yuri 主机已重启，上一条请求可能未完成。请先检查任务状态，再决定是否重试。',
    failed: '助理未能完成这条请求，请在 Yuri 中查看具体错误后重试。',
  },
  en: {
    interrupted: 'The Yuri host restarted. The previous request may be incomplete. Check its status before retrying.',
    failed: 'The bot could not complete this request. Check the error in Yuri before retrying.',
  },
};
const feedback = (language: string) => FEEDBACK[language.startsWith('zh') ? 'zh' : 'en'];

export function channelsEnabled(devMode: boolean, configured = process.env.YURI_CHANNELS_ENABLED): boolean {
  const value = String(configured ?? '').trim().toLowerCase();
  return value ? ['1', 'true'].includes(value) : !devMode;
}

interface Lane {
  epoch: string;
  disconnect?: () => Promise<void>;
  status: () => string;
  proactiveCleared: boolean;
}

export function makeAssistantChannelsService(options: {
  /** `null` disables the runtime: nothing is opened, leased, sent or mutated. */
  db: SqliteDb | null;
  assistants: AssistantsServiceShape;
  adapters: Record<EnterpriseProvider, ChannelAdapter>;
  clock?: () => number;
}) {
  const { db, assistants, adapters, clock = Date.now } = options;

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS channel (
        assistant_id TEXT NOT NULL, provider TEXT NOT NULL, epoch TEXT NOT NULL, client_id TEXT NOT NULL,
        client_secret TEXT NOT NULL DEFAULT '', owner_id TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'en',
        target TEXT NOT NULL DEFAULT '', generation INTEGER NOT NULL DEFAULT 0, ordinal INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'disconnected', error TEXT, updated_at INTEGER NOT NULL,
        PRIMARY KEY (assistant_id, provider), UNIQUE (provider, client_id)
      );
      CREATE TABLE IF NOT EXISTS inbox (
        id TEXT PRIMARY KEY, epoch TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '',
        target TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(epoch, state);
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT NOT NULL UNIQUE, epoch TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', text TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        sequence INTEGER PRIMARY KEY AUTOINCREMENT
      );
      CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(epoch, state, sequence);
    `);
    addColumn(db, 'inbox', 'target', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'outbox', 'image', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'outbox', 'proactive', 'INTEGER NOT NULL DEFAULT 0');
  }
  const lease = db ? createProcessLease(db, 'lease') : null;
  const lanes = new Map<string, Lane>();
  const busy = new Map<string, Promise<void>>();
  const mutations = new Map<string, Promise<unknown>>();
  const pendingAccounts = new Set<string>();
  const discoveryLifetime = new AbortController();
  const typingTurns = new Map<
    string,
    { assistantID: string; provider: string; epoch: string; chatId: string; replyToId: string; ended: boolean }
  >();
  let closed = false;

  const laneKey = (assistantID: string, provider: string) => `${assistantID}\u0000${provider}`;

  const withAccount = async <T>(provider: string, clientID: string, work: () => Promise<T>) => {
    const key = JSON.stringify([provider, clientID]);
    if (pendingAccounts.has(key)) throw fail('account_in_use');
    pendingAccounts.add(key);
    try { return await work(); }
    finally { pendingAccounts.delete(key); }
  };

  const store = (): SqliteDb => {
    if (!db) throw fail('channel_disabled');
    return db;
  };
  const owned = (): SqliteDb => {
    const database = store();
    if (closed || !lease!.acquire(clock())) throw fail('channel_in_use');
    return database;
  };
  const get = (assistantID: string, provider: string) =>
    store().prepare('SELECT * FROM channel WHERE assistant_id=? AND provider=?').get<ChannelRow>(assistantID, provider);
  const current = (row: ChannelRow) =>
    !closed && lease!.owns(clock()) && get(row.assistant_id, row.provider)?.epoch === row.epoch;
  const mark = (row: ChannelRow, state: string, error: string | null) => {
    store().prepare('UPDATE channel SET status=?, error=?, updated_at=? WHERE epoch=?').run(state, error, clock(), row.epoch);
  };
  const enqueue = (epoch: string, id: string, text: string, target: string, image = '', proactive = false) => {
    store()
      .prepare('INSERT OR IGNORE INTO outbox(id,epoch,target,text,image,proactive) VALUES (?,?,?,?,?,?)')
      .run(id, epoch, target, text, image, proactive ? 1 : 0);
  };
  const materializeMarkdownImages = async (assistantID: string, messageID: string, index: number, value: string) => {
    const found = findMarkdownImages(value);
    if (!found.length) return { text: value, images: [] as string[] };
    const images: string[] = [];
    const downloaded = [] as typeof found;
    for (const [imageIndex, image] of found.entries()) {
      try {
        const downloadedImage = await downloadChannelImage(image.url);
        const descriptor = await assistants.putAttachment(assistantID, `channel_md_${sha256(`${messageID}:${index}:${imageIndex}:${image.url}`)}`, {
          bytes: downloadedImage.bytes,
          mime: downloadedImage.mimeType,
          filename: downloadedImage.filename,
        });
        images.push(descriptor.attachmentID);
        downloaded.push(image);
      } catch {
        // Keep the original Markdown when a remote image cannot be fetched.
      }
    }
    return { text: downloaded.length ? stripMarkdownImages(value, downloaded) : value, images };
  };
  const dropQueues = (epoch: string) => {
    store().prepare('DELETE FROM inbox WHERE epoch=?').run(epoch);
    store().prepare('DELETE FROM outbox WHERE epoch=?').run(epoch);
  };
  const adapterConfig = (row: Pick<ChannelRow, 'assistant_id' | 'client_id' | 'client_secret' | 'owner_id' | 'language'>) => ({
    assistantId: row.assistant_id,
    clientID: row.client_id,
    clientSecret: row.client_secret,
    ownerID: row.owner_id,
    language: row.language,
  });

  const locked = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (mutations.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    mutations.set(key, next);
    const release = () => { if (mutations.get(key) === next) mutations.delete(key); };
    void next.then(release, release);
    return next;
  };

  const clearTypingForLane = (assistantID: string, provider: string) => {
    for (const [turnID, entry] of typingTurns) {
      if (entry.assistantID === assistantID && entry.provider === provider) typingTurns.delete(turnID);
    }
  };

  const notifyTyping = (row: ChannelRow, input: { chatId: string; replyToId?: string; active: boolean }) => {
    const adapter = adapters[parseProvider(row.provider).adapter];
    if (!adapter.setTyping) return;
    void Effect.runPromise(
      adapter.setTyping(adapterConfig(row), { ...input, language: row.language }),
    ).catch(() => {});
  };

  const stopLane = async (assistantID: string, provider: string) => {
    const key = laneKey(assistantID, provider);
    const lane = lanes.get(key);
    lanes.delete(key);
    clearTypingForLane(assistantID, provider);
    await lane?.disconnect?.().catch(() => {});
    await busy.get(key);
  };

  /** Commits the durable receipt before the adapter acknowledges the platform. */
  const receive = (binding: ChannelRow, message: YuriChannelInboundMessage): boolean => {
    if (!current(binding)) throw fail('binding_changed');
    const raw = message.raw as { chatType?: string } | undefined;
    if (raw?.chatType === 'group') return false;
    const sender = message.senderId;
    if (!sender || sender.length > MAX_ACCOUNT_FIELD) return false;
    if (binding.owner_id && sender !== binding.owner_id) return false;
    if (!message.deliveryId || message.deliveryId.length > MAX_ACCOUNT_FIELD) return false;
    const id = `channel:${binding.provider}:${sha256(
      JSON.stringify([binding.client_id, binding.owner_id || sender, message.deliveryId]),
    )}`;
    const database = store();
    if (database.prepare('SELECT 1 FROM inbox WHERE id=?').get(id)) return true;
    const backlog = database
      .prepare("SELECT COUNT(*) AS count FROM inbox WHERE epoch=? AND state IN ('pending','admitted')")
      .get<{ count: number }>(binding.epoch);
    if (Number(backlog?.count ?? 0) >= BACKLOG_MAX) throw fail('backlog_full');
    const metadata = projectMetadata({
      ...(message.attachments?.length
        ? { notDownloaded: true, resources: message.attachments.map(({ name, mimeType }) => ({ name, mimeType })) }
        : {}),
    }) as Record<string, unknown> | undefined;
    const channelTarget = JSON.stringify({ userID: sender, chatID: message.chatId });
    const inboxTarget = JSON.stringify({ userID: sender, chatID: message.chatId, replyToId: message.deliveryId });
    database.transaction(() => {
      database
        .prepare('INSERT OR IGNORE INTO inbox(id,epoch,text,payload,target) VALUES (?,?,?,?,?)')
        .run(
          id,
          binding.epoch,
          message.text.slice(0, MAX_TEXT),
          metadata ? `External channel content:\n${encodeTOON(metadata)}` : '',
          inboxTarget,
        );
      database.prepare('UPDATE channel SET target=? WHERE epoch=?').run(channelTarget, binding.epoch);
    });
    return true;
  };

  const connectLane = async (row: ChannelRow) => {
    const key = laneKey(row.assistant_id, row.provider);
    if (lanes.has(key)) return;
    const lane: Lane = { epoch: row.epoch, status: () => 'connecting', proactiveCleared: false };
    lanes.set(key, lane);
    mark(row, 'connecting', null);
    try {
      const handle = await Effect.runPromise(
        adapters[parseProvider(row.provider).adapter].connect(
          adapterConfig(row),
          async (message) => {
            receive(row, message);
          },
          {
            onError: (code, fatal) => {
              if (lanes.get(key) !== lane || !current(row)) return;
              if (fatal) {
                lanes.delete(key);
                clearTypingForLane(row.assistant_id, row.provider);
                mark(row, 'error', code);
              } else {
                mark(row, 'reconnecting', code);
              }
            },
          },
        ),
      );
      if (lanes.get(key) !== lane || !current(row)) {
        await Effect.runPromise(handle.disconnect());
        return;
      }
      lane.disconnect = () => Effect.runPromise(handle.disconnect());
      lane.status = handle.status;
      mark(row, 'connected', null);
    } catch (error) {
      if (lanes.get(key) === lane) lanes.delete(key);
      if (!current(row)) return;
      const code = errorCode(error);
      // Sticky errors wait for an explicit save or retry, so bad credentials cannot hot-loop.
      mark(row, ['auth_expired', 'auth_failed', 'connection_replaced', 'validation_error'].includes(code) ? 'error' : 'reconnecting', code);
    }
  };

  const admit = async (row: ChannelRow) => {
    const pending = store()
      .prepare("SELECT * FROM inbox WHERE epoch=? AND state='pending' ORDER BY rowid LIMIT 20")
      .all<InboxRow>(row.epoch);
    for (const receipt of pending) {
      if (!current(row)) return;
      // Fence the crash gap: admitted tool side effects are never replayed.
      store().prepare("UPDATE inbox SET state='admitted' WHERE id=?").run(receipt.id);
      const parts = [receipt.text, receipt.payload].filter(Boolean).map((text) => ({ type: 'text', text }));
      try {
        if (!parts.length) throw fail('validation_error');
        const result = await assistants.send(row.assistant_id, { messageID: receipt.id, parts });
        if ('replayed' in result && result.replayed) {
          enqueue(row.epoch, `${receipt.id}:interrupted`, feedback(row.language).interrupted, receipt.target);
          store().prepare("UPDATE inbox SET state='done',text='',payload='' WHERE id=?").run(receipt.id);
        }
      } catch {
        if (!current(row)) return;
        enqueue(row.epoch, `${receipt.id}:failed`, feedback(row.language).failed, receipt.target);
        store().prepare("UPDATE inbox SET state='done',text='',payload='' WHERE id=?").run(receipt.id);
      }
    }
  };

  const collect = async (row: ChannelRow, live: boolean) => {
    const page = assistants.channelPage(row.assistant_id, { afterOrdinal: row.ordinal, generation: row.generation });
    const expanded = await Promise.all(page.messages.map(async (message) => ({
      message,
      parts: await Promise.all(message.parts.map(async (part, index) => {
        if (part.type !== 'text' || typeof part.text !== 'string') return { part, images: [] as string[] };
        const result = await materializeMarkdownImages(row.assistant_id, message.messageID, index, part.text);
        return { part: { ...part, text: result.text }, images: result.images };
      })),
    })));
    store().transaction(() => {
      if (page.generation !== row.generation) store().prepare('DELETE FROM outbox WHERE epoch=?').run(row.epoch);
      for (const entry of expanded) {
        const { message } = entry;
        const reply = isChannelTurn(message.turnID);
        let target = get(row.assistant_id, row.provider)?.target ?? '';
        if (reply) {
          const receipt = store()
            .prepare('SELECT target FROM inbox WHERE id=? AND epoch=?')
            .get<{ target: string }>(message.turnID, row.epoch);
          if (!receipt) continue;
          target = receipt.target;
        } else if (!live || !target) {
          continue;
        }
        entry.parts.forEach(({ part, images }, index) => {
          const id = `yuri_${sha256(`${row.epoch}:${page.generation}:${message.messageID}:${index}`)}`;
          if (part.type === 'text' && typeof part.text === 'string') {
            const body = part.text === SETTLE_ERROR_TEXT ? feedback(row.language).failed : part.text;
            if (!body.startsWith('oc.settle.')) enqueue(row.epoch, id, body, target, '', !reply);
          } else if (part.type === 'file' && String(part.mime ?? '').startsWith('image/')) {
            enqueue(row.epoch, id, '', target, JSON.stringify({ attachmentID: part.attachmentID }), !reply);
          }
          images.forEach((attachmentID, imageIndex) => {
            enqueue(row.epoch, `${id}_image_${imageIndex}`, '', target, JSON.stringify({ attachmentID }), !reply);
          });
        });
      }
      store()
        .prepare('UPDATE channel SET generation=?, ordinal=?, updated_at=? WHERE epoch=?')
        .run(page.generation, page.ordinal, clock(), row.epoch);
    });
  };

  const parseTarget = (target: string): { userID?: string; chatID?: string; replyToId?: string } => {
    try {
      const parsed = JSON.parse(target || '{}');
      return parsed && typeof parsed === 'object' ? (parsed as { userID?: string; chatID?: string; replyToId?: string }) : {};
    } catch {
      return {};
    }
  };

  const chatIdOf = (row: ChannelRow, target: string) => {
    const parsed = parseTarget(target);
    // A stored target can never move an owner-bound channel to another recipient.
    return row.owner_id || parsed.userID || '';
  };

  const replyToIdOf = (target: string): string | undefined => {
    const value = parseTarget(target).replyToId;
    return typeof value === 'string' && value ? value : undefined;
  };

  const deliver = async (row: ChannelRow, delivery: OutboxRow) => {
    const database = store();
    const setState = (state: string, attempts = delivery.attempts) =>
      database.prepare('UPDATE outbox SET state=?, attempts=? WHERE id=?').run(state, attempts, delivery.id);
    const chatId = chatIdOf(row, delivery.target);
    if (!chatId) {
      setState('blocked');
      return;
    }
    const replyToId = replyToIdOf(delivery.target);
    let images: OutboundImage[] | undefined;
    if (delivery.image) {
      try {
        const { attachmentID } = JSON.parse(delivery.image) as { attachmentID: string };
        const file = await assistants.getAttachment(row.assistant_id, attachmentID);
        images = [{ name: file.filename ?? 'image', mimeType: file.mime, bytes: file.bytes }];
        assertOutboundLimits(images);
      } catch {
        setState('blocked');
        return;
      }
    }
    if (!current(row)) return;
    setState('sending');
    try {
      await Effect.runPromise(
        adapters[parseProvider(row.provider).adapter].send(adapterConfig(row), {
          deliveryId: delivery.id,
          chatId,
          text: delivery.text,
          images,
          ...(replyToId ? { replyToId } : {}),
        }),
      );
      if (replyToId && !delivery.image) {
        for (const [turnID, entry] of typingTurns) {
          if (entry.epoch === row.epoch && entry.replyToId === replyToId) typingTurns.delete(turnID);
        }
      }
      if (current(row)) database.prepare("UPDATE outbox SET state='sent',text='',target='',image='' WHERE id=?").run(delivery.id);
    } catch (error) {
      if (!current(row)) return;
      const code = errorCode(error);
      if (code === 'delivery_unknown') setState('unknown');
      else {
        const attempts = delivery.attempts + 1;
        setState(attempts >= MAX_ATTEMPTS ? 'blocked' : 'pending', attempts);
      }
      mark(row, 'connected', code);
    }
  };

  const processBinding = async (row: ChannelRow) => {
    const key = laneKey(row.assistant_id, row.provider);
    if (!assistants.hasAssistant(row.assistant_id)) {
      await forget(row.assistant_id);
      return;
    }
    if (row.status === 'paused' || row.status === 'error') return;
    if (!lanes.has(key)) await connectLane(row);
    const lane = lanes.get(key);
    if (!current(row)) return;
    const live = lane?.status() === 'connected';
    if (lane && !live) lane.proactiveCleared = false;
    if (live && lane && !lane.proactiveCleared) {
      // Proactive output is never backfilled after a disconnect.
      store().prepare("DELETE FROM outbox WHERE epoch=? AND proactive=1 AND state IN ('pending','blocked')").run(row.epoch);
      lane.proactiveCleared = true;
    }
    await admit(row);
    if (!current(row)) return;
    const latest = get(row.assistant_id, row.provider)!;
    await collect(latest, live);
    while (live && current(row)) {
      const next = store()
        .prepare("SELECT * FROM outbox WHERE epoch=? AND state='pending' ORDER BY sequence LIMIT 1")
        .get<OutboxRow>(row.epoch);
      if (!next) break;
      await deliver(latest, next);
      const after = store().prepare('SELECT state FROM outbox WHERE id=?').get<{ state: string }>(next.id);
      // A retryable failure waits for the next tick instead of spinning.
      if (after?.state === 'pending') break;
    }
    if (live && current(row)) {
      const pendingTargets = store()
        .prepare("SELECT target FROM outbox WHERE epoch=? AND state='pending' AND image=''")
        .all<{ target: string }>(row.epoch);
      const pendingReplyIds = new Set(pendingTargets.map((item) => replyToIdOf(item.target)).filter(Boolean));
      for (const [turnID, entry] of typingTurns) {
        if (entry.epoch !== latest.epoch || !entry.ended) continue;
        if (pendingReplyIds.has(entry.replyToId)) continue;
        typingTurns.delete(turnID);
        notifyTyping(latest, { chatId: entry.chatId, replyToId: entry.replyToId, active: false });
      }
    }
  };

  /** One pass over every binding; accounts are isolated and never overlap themselves. */
  const tick = async (): Promise<void> => {
    if (!db || closed) return;
    if (!lease!.acquire(clock())) {
      for (const entry of discoveries.values()) if (entry.result.status === 'waiting') entry.controller.abort();
      return;
    }
    for (const [key, entry] of discoveries) {
      if (entry.expiresAt <= clock() && entry.result.status !== 'waiting') discoveries.delete(key);
    }
    const rows = db.prepare('SELECT * FROM channel ORDER BY assistant_id, provider').all<ChannelRow>();
    await Promise.all(
      rows.map((row) => {
        const key = laneKey(row.assistant_id, row.provider);
        if (mutations.has(key)) return;
        const running = busy.get(key);
        if (running) return running;
        const work = processBinding(row)
          .catch((error) => {
            if (current(row)) mark(row, 'reconnecting', errorCode(error));
          })
          .finally(() => busy.delete(key));
        busy.set(key, work);
        return work;
      }),
    );
  };

  // A crash cannot prove whether in-flight work was accepted.
  const recover = () => {
    if (!db || !lease!.acquire(clock())) return;
    for (const row of db.prepare('SELECT * FROM channel').all<ChannelRow>()) {
      for (const receipt of db.prepare("SELECT * FROM inbox WHERE epoch=? AND state='admitted'").all<InboxRow>(row.epoch)) {
        enqueue(row.epoch, `${receipt.id}:interrupted`, feedback(row.language).interrupted, receipt.target);
        db.prepare("UPDATE inbox SET state='done',text='',payload='' WHERE id=?").run(receipt.id);
      }
      db.prepare("UPDATE outbox SET state='unknown' WHERE epoch=? AND state='sending'").run(row.epoch);
    }
  };
  recover();
  const unsubscribeTurns = db
    ? assistants.onTurn(({ turnID, phase }) => {
        if (closed) return;
        if (phase === 'start' && turnID.startsWith('channel:')) {
          const receipt = db.prepare('SELECT epoch, target FROM inbox WHERE id=?').get<{ epoch: string; target: string }>(turnID);
          if (!receipt) return;
          const row = db.prepare('SELECT * FROM channel WHERE epoch=?').get<ChannelRow>(receipt.epoch);
          if (!row || !current(row)) return;
          if (lanes.get(laneKey(row.assistant_id, row.provider))?.status() !== 'connected') return;
          const chatId = chatIdOf(row, receipt.target);
          const replyToId = replyToIdOf(receipt.target);
          if (!chatId || !replyToId) return;
          typingTurns.set(turnID, {
            assistantID: row.assistant_id,
            provider: row.provider,
            epoch: row.epoch,
            chatId,
            replyToId,
            ended: false,
          });
          notifyTyping(row, { chatId, replyToId, active: true });
          return;
        }
        if (phase === 'end') {
          db.prepare("UPDATE inbox SET state='done',text='',payload='' WHERE id=?").run(turnID);
          const active = typingTurns.get(turnID);
          if (active) active.ended = true;
        }
      })
    : () => {};

  const view = (assistantID: string, providerName: string) => {
    const { stored, adapter } = parseProvider(providerName);
    assistants.getAssistant(assistantID);
    if (!db) return { provider: providerName, status: 'disabled', error: null, configured: false, hasSecret: false, transport: 'websocket' };
    const row = get(assistantID, stored);
    if (!row) {
      const transferSources = db
        .prepare('SELECT * FROM channel WHERE provider=? AND assistant_id!=?')
        .all<ChannelRow>(stored, assistantID)
        .filter((source) => assistants.hasAssistant(source.assistant_id))
        .map((source) => ({
          assistantID: source.assistant_id,
          name: assistants.getAssistant(source.assistant_id).name,
          clientID: source.client_id,
          revision: source.epoch,
        }));
      return {
        provider: providerName,
        status: 'disconnected',
        error: null,
        configured: false,
        hasSecret: false,
        transport: 'websocket',
        ...(transferSources.length ? { transferSources } : {}),
      };
    }
    const lane = lanes.get(laneKey(assistantID, stored));
    const unknown = db.prepare("SELECT 1 FROM outbox WHERE epoch=? AND state='unknown' LIMIT 1").get(row.epoch);
    return {
      provider: providerName,
      status: row.status === 'paused' ? 'disconnected' : lane ? lane.status() : row.status,
      error: row.error ?? (unknown ? 'delivery_unknown' : null),
      configured: true,
      clientID: row.client_id,
      ownerID: chatIdOf(row, row.target),
      hasSecret: Boolean(row.client_secret),
      transport: 'websocket',
      adapter,
    };
  };

  const summaries = () => {
    const result = new Map<string, Record<string, { status: string; error: string | null }>>();
    if (!db || closed) return result;
    const rows = db
      .prepare('SELECT assistant_id, provider, epoch, status, error FROM channel')
      .all<Pick<ChannelRow, 'assistant_id' | 'provider' | 'epoch' | 'status' | 'error'>>();
    for (const row of rows) {
      const lane = lanes.get(laneKey(row.assistant_id, row.provider));
      const unknown = db.prepare("SELECT 1 FROM outbox WHERE epoch=? AND state='unknown' LIMIT 1").get(row.epoch);
      const map = result.get(row.assistant_id) ?? {};
      map[row.provider] = {
        status: row.status === 'paused' ? 'disconnected' : lane ? lane.status() : row.status,
        error: row.error ?? (unknown ? 'delivery_unknown' : null),
      };
      result.set(row.assistant_id, map);
    }
    return result;
  };

  const field = (value: unknown, name: string) => {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_ACCOUNT_FIELD) throw invalid(`${name} is invalid`, name);
    return value.trim();
  };
  const readSecret = (existing: ChannelRow | undefined, clientID: string, value: unknown) => {
    if (typeof value === 'string' && value) {
      if (value.length > 4096) throw invalid('clientSecret is invalid', 'clientSecret');
      return value;
    }
    // A new account never inherits the previous account's credential.
    if (existing && existing.client_id === clientID) return existing.client_secret;
    throw invalid('clientSecret is required', 'clientSecret');
  };

  const save = (assistantID: string, providerName: string, input: Record<string, unknown>) => {
    const { stored } = parseProvider(providerName);
    assistants.getAssistant(assistantID);
    store();
    const clientID = field(input.clientID, 'clientID');
    return locked(laneKey(assistantID, stored), () => withAccount(stored, clientID, async () => {
      const database = owned();
      assistants.getAssistant(assistantID);
      if (typeof input.ownerID !== 'string' || !input.ownerID.trim()) throw fail('owner_required');
      const ownerID = field(input.ownerID, 'ownerID');
      const language = typeof input.language === 'string' ? input.language.slice(0, 32) : 'en';
      const account = database
        .prepare('SELECT assistant_id FROM channel WHERE provider=? AND client_id=?')
        .get<{ assistant_id: string }>(stored, clientID);
      if (account && account.assistant_id !== assistantID) throw fail('account_in_use');
      const existing = get(assistantID, stored);
      const secret = readSecret(existing, clientID, input.clientSecret);
      await stopLane(assistantID, stored);
      const epoch = randomUUID();
      const sameIdentity = existing?.client_id === clientID && existing.owner_id === ownerID;
      const page = assistants.channelPage(assistantID);
      database.transaction(() => {
        if (existing && sameIdentity) {
          database.prepare('UPDATE inbox SET epoch=? WHERE epoch=?').run(epoch, existing.epoch);
          database.prepare('UPDATE outbox SET epoch=? WHERE epoch=?').run(epoch, existing.epoch);
        } else if (existing) {
          dropQueues(existing.epoch);
        }
        database
          .prepare(
            `INSERT OR REPLACE INTO channel(assistant_id,provider,epoch,client_id,client_secret,owner_id,language,target,
              generation,ordinal,status,error,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'connecting',NULL,?)`,
          )
          .run(
            assistantID,
            stored,
            epoch,
            clientID,
            secret,
            ownerID,
            language,
            sameIdentity ? existing!.target : JSON.stringify({ userID: ownerID }),
            sameIdentity ? existing!.generation : page.generation,
            sameIdentity ? existing!.ordinal : page.tip,
            clock(),
          );
      });
      await connectLane(get(assistantID, stored)!);
      return view(assistantID, providerName);
    }));
  };

  const connect = (assistantID: string, providerName: string) => {
    const { stored } = parseProvider(providerName);
    store();
    return locked(laneKey(assistantID, stored), async () => {
      owned();
      const row = get(assistantID, stored);
      if (!row) throw fail('not_found');
      await stopLane(assistantID, stored);
      // Reconnects only; unknown deliveries are never resent.
      store().prepare("UPDATE outbox SET state='pending',attempts=0 WHERE epoch=? AND state='blocked'").run(row.epoch);
      await connectLane(row);
      return view(assistantID, providerName);
    });
  };

  const disconnect = (assistantID: string, providerName: string) => {
    const { stored } = parseProvider(providerName);
    store();
    return locked(laneKey(assistantID, stored), async () => {
      owned();
      const row = get(assistantID, stored);
      if (!row) throw fail('not_found');
      await stopLane(assistantID, stored);
      mark(row, 'paused', null);
      return view(assistantID, providerName);
    });
  };

  const remove = (assistantID: string, providerName: string) => {
    const { stored } = parseProvider(providerName);
    store();
    return locked(laneKey(assistantID, stored), async () => {
      const database = owned();
      const row = get(assistantID, stored);
      await stopLane(assistantID, stored);
      if (row) {
        database.transaction(() => {
          dropQueues(row.epoch);
          database.prepare('DELETE FROM channel WHERE assistant_id=? AND provider=?').run(assistantID, stored);
        });
      }
      return view(assistantID, providerName);
    });
  };

  const forget = async (assistantID: string): Promise<void> => {
    if (!db || closed) return;
    for (const provider of ENTERPRISE_PROVIDERS) {
      const key = laneKey(assistantID, parseProvider(provider).stored), entry = discoveries.get(key);
      if (!entry) continue;
      entry.controller.abort();
      await entry.work;
      if (discoveries.get(key) === entry) discoveries.delete(key);
    }
    for (const row of db.prepare('SELECT * FROM channel WHERE assistant_id=?').all<ChannelRow>(assistantID)) {
      const key = laneKey(assistantID, row.provider);
      const lane = lanes.get(key);
      lanes.delete(key);
      await lane?.disconnect?.().catch(() => {});
      db.transaction(() => {
        dropQueues(row.epoch);
        db.prepare('DELETE FROM channel WHERE assistant_id=? AND provider=?').run(assistantID, row.provider);
      });
    }
  };

  const transfer = (assistantID: string, providerName: string, input: Record<string, unknown>) => {
    const { stored } = parseProvider(providerName);
    assistants.getAssistant(assistantID);
    store();
    const sourceID = field(input.sourceAssistantID, 'sourceAssistantID');
    if (sourceID === assistantID) throw fail('binding_changed');
    const [first, second] = [laneKey(sourceID, stored), laneKey(assistantID, stored)].sort();
    return locked(first!, () =>
      locked(second!, async () => {
        const database = owned();
        const source = get(sourceID, stored);
        if (!source || source.epoch !== input.revision || get(assistantID, stored)) throw fail('binding_changed');
        await stopLane(sourceID, stored);
        const epoch = randomUUID();
        const page = assistants.channelPage(assistantID);
        database.transaction(() => {
          // Keep dedup identities; never move the old assistant's work or replies.
          database.prepare("UPDATE inbox SET epoch=?,state='done',text='',payload='',target='' WHERE epoch=?").run(epoch, source.epoch);
          database.prepare('DELETE FROM outbox WHERE epoch=?').run(source.epoch);
          database
            .prepare(
              "UPDATE channel SET assistant_id=?,epoch=?,generation=?,ordinal=?,status='connecting',error=NULL,updated_at=? WHERE epoch=?",
            )
            .run(assistantID, epoch, page.generation, page.tip, clock(), source.epoch);
        });
        await connectLane(get(assistantID, stored)!);
        return view(assistantID, providerName);
      }),
    );
  };

  const discover = async (assistantID: string, providerName: string, input: Record<string, unknown>, signal: AbortSignal) => {
    const { stored, adapter } = parseProvider(providerName);
    assistants.getAssistant(assistantID);
    store();
    const clientID = field(input.clientID, 'clientID');
    const active = AbortSignal.any([signal, discoveryLifetime.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
    const cancelled = () => fail(active.reason?.name === 'TimeoutError' ? 'discovery_timeout' : 'cancelled');
    return locked(laneKey(assistantID, stored), () => withAccount(stored, clientID, async () => {
      if (active.aborted) throw cancelled();
      const database = owned();
      assistants.getAssistant(assistantID);
      const account = database
        .prepare('SELECT assistant_id FROM channel WHERE provider=? AND client_id=?')
        .get<{ assistant_id: string }>(stored, clientID);
      if (account && account.assistant_id !== assistantID) throw fail('account_in_use');
      const secret = readSecret(get(assistantID, stored), clientID, input.clientSecret);
      if (get(assistantID, stored)?.client_id === clientID) await stopLane(assistantID, stored);
      if (active.aborted) throw cancelled();
      let found: (ownerID: string) => void = () => {};
      let abort: (error: Error) => void = () => {};
      const first = new Promise<string>((resolve, reject) => {
        found = resolve;
        abort = reject;
      });
      first.catch(() => {});
      const onAbort = () => abort(cancelled());
      active.addEventListener('abort', onAbort, { once: true });
      let close = async () => {};
      try {
        const handle = await Effect.runPromise(
          adapters[adapter].connect(
            { assistantId: assistantID, clientID, clientSecret: secret, ownerID: '' },
            async (message) => {
              // The discovery message never reaches the assistant pipeline.
              const group = (message.raw as { chatType?: string } | undefined)?.chatType === 'group';
              if (group || !message.senderId.trim() || message.senderId.length > MAX_ACCOUNT_FIELD || active.aborted) return;
              if (!lease!.owns(clock()) || !assistants.hasAssistant(assistantID)) abort(fail('cancelled'));
              else found(message.senderId);
            },
          ),
        );
        close = () => Effect.runPromise(handle.disconnect());
        return { ownerID: await first };
      } finally {
        active.removeEventListener('abort', onAbort);
        await close();
      }
    }));
  };

  type DiscoveryResult = { status: 'waiting' } | { status: 'found'; ownerID: string } | { status: 'error'; error: string };
  type Discovery = { id: string; controller: AbortController; result: DiscoveryResult; expiresAt: number; work: Promise<void> };
  const discoveries = new Map<string, Discovery>();
  const discoveryKey = (assistantID: string, providerName: string) => {
    assistants.getAssistant(assistantID);
    store();
    return laneKey(assistantID, parseProvider(providerName).stored);
  };
  const startDiscovery = (assistantID: string, providerName: string, input: Record<string, unknown>) => {
    const key = discoveryKey(assistantID, providerName);
    owned();
    if (discoveries.get(key)?.result.status === 'waiting') throw fail('channel_in_use');
    const id = randomUUID(), controller = new AbortController();
    const work = discover(assistantID, providerName, input, controller.signal).then(
      ({ ownerID }) => { entry.result = { status: 'found', ownerID }; },
      (error: unknown) => { entry.result = { status: 'error', error: errorCode(error) }; },
    );
    const entry: Discovery = { id, controller, result: { status: 'waiting' }, expiresAt: clock() + 2 * DISCOVERY_TIMEOUT_MS, work };
    discoveries.set(key, entry);
    return { id };
  };
  const discoveryStatus = (assistantID: string, providerName: string, id: string) => {
    const entry = discoveries.get(discoveryKey(assistantID, providerName));
    if (entry?.id !== id || entry.expiresAt <= clock()) throw fail('not_found');
    return entry.result;
  };
  const cancelDiscovery = async (assistantID: string, providerName: string, id: string) => {
    const key = discoveryKey(assistantID, providerName), entry = discoveries.get(key);
    if (entry?.id === id) {
      entry.controller.abort();
      await entry.work;
      if (discoveries.get(key) === entry) discoveries.delete(key);
    }
    return { ok: true };
  };

  /** Explicit outbound batch with a durable receipt per message; a replay never resends. */
  const send = async (
    assistantID: string,
    providerName: string,
    input: { deliveryId: string; text?: string; chatId?: string; images?: ReadonlyArray<OutboundImage> },
  ) => {
    const { stored } = parseProvider(providerName);
    assistants.getAssistant(assistantID);
    const database = owned();
    const images = input.images ?? [];
    assertOutboundLimits(images);
    const text = input.text ?? '';
    if (!text && !images.length) throw invalid('text or images is required');
    if (text.length > MAX_TEXT) throw invalid('text is too long', 'text');
    const row = get(assistantID, stored);
    if (!row) throw fail('not_found');
    const chatId = chatIdOf(row, row.target);
    if (!chatId || (input.chatId && input.chatId !== chatId)) throw invalid('chatId is not an authorized recipient', 'chatId');
    if (lanes.get(laneKey(assistantID, stored))?.status() !== 'connected') throw fail('network_error');
    const deliveryId = field(input.deliveryId, 'deliveryId');
    const items = [
      ...(text ? [{ text, images: undefined as OutboundImage[] | undefined }] : []),
      ...images.map((image) => ({ text: '', images: [image] })),
    ];
    const receipts: Array<{ deliveryId: string; state: string }> = [];
    for (const [index, item] of items.entries()) {
      const id = `manual:${row.epoch}:${deliveryId}:${index}`;
      const existing = database.prepare('SELECT state FROM outbox WHERE id=?').get<{ state: string }>(id);
      if (existing && existing.state !== 'blocked') {
        receipts.push({ deliveryId: id, state: existing.state });
        continue;
      }
      database
        .prepare(
          `INSERT INTO outbox(id,epoch,target,text,state) VALUES (?,?,'','','sending')
           ON CONFLICT(id) DO UPDATE SET state='sending'`,
        )
        .run(id, row.epoch);
      let state = 'sent';
      try {
        await Effect.runPromise(
          adapters[parseProvider(stored).adapter].send(adapterConfig(row), {
            deliveryId: id,
            chatId,
            text: item.text,
            images: item.images,
          }),
        );
      } catch (error) {
        state = errorCode(error) === 'delivery_unknown' ? 'unknown' : 'blocked';
      }
      database.prepare('UPDATE outbox SET state=? WHERE id=?').run(state, id);
      receipts.push({ deliveryId: id, state });
      if (state !== 'sent') break;
    }
    return { receipts, delivered: receipts.length === items.length && receipts.every((r) => r.state === 'sent') };
  };

  const test = async (assistantID: string, providerName: string) => {
    const state = view(assistantID, providerName);
    store();
    const result = state.status === 'connected' ? state : await connect(assistantID, providerName);
    return { ok: result.status === 'connected', status: result.status, error: result.error };
  };

  return {
    enabled: Boolean(db),
    status: view,
    summaries,
    save,
    connect,
    disconnect,
    remove,
    forget,
    transfer,
    discover,
    startDiscovery,
    discoveryStatus,
    cancelDiscovery,
    send,
    test,
    tick,
    close: async () => {
      if (closed) return;
      unsubscribeTurns();
      typingTurns.clear();
      discoveryLifetime.abort();
      const pendingDiscoveries = [...discoveries.values()];
      discoveries.clear();
      await Promise.all(pendingDiscoveries.map((entry) => entry.work));
      const handles = [...lanes.values()];
      lanes.clear();
      await Promise.all(handles.map((lane) => lane.disconnect?.().catch(() => {})));
      await Promise.all(busy.values());
      closed = true;
      lease?.release();
    },
  };
}

export type AssistantChannelsServiceShape = ReturnType<typeof makeAssistantChannelsService>;

export class AssistantChannelsService extends Context.Service<AssistantChannelsService, AssistantChannelsServiceShape>()(
  '@yuriai/gateway/AssistantChannelsService',
) {}

export const AssistantChannelAdapters = Context.Reference<Record<EnterpriseProvider, ChannelAdapter> | null>(
  '@yuriai/gateway/AssistantChannelAdapters',
  { defaultValue: () => null },
);

export const AssistantChannelsServiceLive = Layer.effect(
  AssistantChannelsService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const sqlite = yield* SqliteManager;
    const assistants = yield* AssistantsService;
    const adapters = (yield* AssistantChannelAdapters) ?? createDefaultChannelAdapters();
    const db = channelsEnabled(config.devMode) ? yield* openPrivateDb(sqlite, path.join(config.dataDir, 'channels')) : null;
    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        const service = makeAssistantChannelsService({ db, assistants, adapters });
        const timer = db ? setInterval(() => void service.tick().catch(() => {}), 2000) : null;
        timer?.unref?.();
        return { ...service, close: async () => (timer && clearInterval(timer), service.close()) };
      }),
      (service) => Effect.promise(() => service.close()),
    );
  }),
);
