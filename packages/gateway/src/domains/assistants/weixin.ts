import { sleep } from 'radashi';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { GatewayConfig } from '../../core/config.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import { openPrivateDb } from './private-db.ts';
import { AssistantsService, SETTLE_ERROR_TEXT, isChannelTurn, type AssistantsServiceShape } from './service.ts';
import { addColumn, createProcessLease, httpError, sha256 } from './support.ts';
import { encodeTOON } from './toon.ts';
import { createWeixinApi, weixinOrigin, type WeixinApi } from './weixin-api.ts';
import { createWeixinTyping } from './weixin-typing.ts';
import { downloadChannelImage, findMarkdownImages, stripMarkdownImages } from './channel-media.ts';

const BACKLOG_MAX = 100;
const LOGIN_TTL_MS = 480_000;
const SEGMENT_CHARS = 3500;

const fail = (code: string) =>
  httpError(
    code === 'channel_disabled'
      ? 403
      : code === 'not_found'
        ? 404
        : ['account_in_use', 'already_bound', 'channel_in_use', 'binding_changed'].includes(code)
          ? 409
          : ['network_error', 'upstream_error', 'invalid_response'].includes(code)
            ? 502
            : 400,
    code,
  );
const errorCode = (error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' ? code : 'channel_error';
};

const FEEDBACK = {
  zh: {
    interrupted: 'Yuri 主机已重启，上一条请求可能未完成。请先检查任务状态，再决定是否重试。',
    failed: '助理未能完成这条请求，请在 Yuri 中查看具体错误后重试。',
    empty: '这条微信消息没有可读取的内容，请重发文字、图片或文章链接。',
  },
  en: {
    interrupted: 'The Yuri host restarted. The previous request may be incomplete. Check its status before retrying.',
    failed: 'The bot could not complete this request. Check the error in Yuri before retrying.',
    empty: 'This WeChat message has no readable content. Please resend text, an image, or an article link.',
  },
};
const feedback = (language: string) => FEEDBACK[language.startsWith('zh') ? 'zh' : 'en'];

export function weixinEnabled(devMode: boolean, configured = process.env.YURI_WEIXIN_ENABLED): boolean {
  const value = String(configured ?? '').trim().toLowerCase();
  return value ? ['1', 'true'].includes(value) : !devMode;
}

interface Binding {
  assistant_id: string;
  epoch: string;
  account_id: string;
  peer_id: string;
  token: string;
  base_url: string;
  language: string;
  cursor: string;
  context_token: string;
  generation: number;
  ordinal: number;
  status: string;
  error: string | null;
}
interface Login {
  status: string;
  qrCode: string | null;
  qrcode: string;
  verifyCode: string;
  language: string;
  expiresAt: number;
  error: string | null;
  controller: AbortController;
}

/** Transport and media fields are never forwarded to the model. */
function projectItem(item: Record<string, unknown>) {
  const kind = ({ 2: 'image', 3: 'voice', 4: 'file', 5: 'video' } as Record<number, string>)[Number(item.type)] ?? 'unknown';
  const file = item.file_item as { file_name?: unknown } | undefined;
  return { type: kind, ...(typeof file?.file_name === 'string' ? { name: file.file_name.slice(0, 120) } : {}), status: 'not downloaded' };
}

export function makePersonalWeixinService(options: {
  /** `null` disables the channel: no database, lease, polling, sending or binding changes. */
  db: SqliteDb | null;
  assistants: AssistantsServiceShape;
  api?: WeixinApi;
  clock?: () => number;
  loginPollMs?: number;
}) {
  const { db, assistants, api = createWeixinApi(), clock = Date.now, loginPollMs = 1000 } = options;

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS binding (
        assistant_id TEXT PRIMARY KEY, epoch TEXT NOT NULL, account_id TEXT NOT NULL UNIQUE,
        peer_id TEXT NOT NULL, token TEXT NOT NULL, base_url TEXT NOT NULL,
        language TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '', context_token TEXT NOT NULL DEFAULT '',
        generation INTEGER NOT NULL, ordinal INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'connected',
        error TEXT, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbox (
        id TEXT PRIMARY KEY, epoch TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(epoch, state);
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT NOT NULL UNIQUE, epoch TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        sequence INTEGER PRIMARY KEY AUTOINCREMENT
      );
      CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(epoch, state, sequence);
    `);
    addColumn(db, 'inbox', 'payload', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'outbox', 'image', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'outbox', 'proactive', 'INTEGER NOT NULL DEFAULT 0');
  }
  const lease = db ? createProcessLease(db, 'lease') : null;
  const logins = new Map<string, Login>();
  const loginWork = new Map<string, Promise<void>>();
  const receivers = new Map<string, Promise<void>>();
  const senders = new Map<string, Promise<void>>();
  const lifetime = new AbortController();
  const controllers = new Map<string, AbortController>();
  let closed = false;
  // Work this process is still running; recovery must not treat it as stranded.
  const liveTurns = new Set<string>();
  const liveSends = new Set<string>();

  const store = (): SqliteDb => {
    if (!db) throw fail('channel_disabled');
    return db;
  };
  /** Every unheld → held transition recovers what a previous holder left in flight. Idempotent. */
  const acquire = () => {
    const now = clock();
    const held = lease!.owns(now);
    if (!lease!.acquire(now)) return false;
    if (!held) recover();
    return true;
  };
  const owned = (): SqliteDb => {
    const database = store();
    if (closed || !acquire()) throw fail('channel_in_use');
    return database;
  };
  const get = (assistantID: string) => store().prepare('SELECT * FROM binding WHERE assistant_id=?').get<Binding>(assistantID);
  const current = (binding: Binding) => !closed && lease!.owns(clock()) && get(binding.assistant_id)?.epoch === binding.epoch;
  const patch = (epoch: string, state: string, error: string | null) => {
    store().prepare('UPDATE binding SET status=?, error=?, updated_at=? WHERE epoch=?').run(state, error, clock(), epoch);
  };
  const signalFor = (binding: Binding) => {
    const controller = controllers.get(binding.epoch) ?? new AbortController();
    controllers.set(binding.epoch, controller);
    return AbortSignal.any([lifetime.signal, controller.signal]);
  };
  const typing = createWeixinTyping({
    api,
    getBinding: (assistantID) => (db && !closed ? get(assistantID) : undefined),
    isCurrent: (binding) => current(binding) && get(binding.assistant_id)?.status !== 'expired',
    canCancel: (binding) => Boolean(db && lease!.owns(clock()) && binding.status !== 'expired'),
    clock,
  });
  const retire = async (assistantID: string) => {
    logins.get(assistantID)?.controller.abort();
    logins.delete(assistantID);
    const binding = db ? get(assistantID) : undefined;
    if (binding) controllers.get(binding.epoch)?.abort();
    await Promise.all([receivers.get(assistantID), senders.get(assistantID), loginWork.get(assistantID), typing.forget(assistantID)]);
    if (binding) controllers.delete(binding.epoch);
  };
  const enqueue = (epoch: string, id: string, text: string, image = '', proactive = false) => {
    store()
      .prepare('INSERT OR IGNORE INTO outbox(id,epoch,text,image,proactive) VALUES (?,?,?,?,?)')
      .run(id, epoch, text, image, proactive ? 1 : 0);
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
  const unlink = (assistantID: string) => {
    const database = store();
    const binding = get(assistantID);
    if (!binding) return;
    database.transaction(() => {
      database.prepare('DELETE FROM inbox WHERE epoch=?').run(binding.epoch);
      database.prepare('DELETE FROM outbox WHERE epoch=?').run(binding.epoch);
      database.prepare('DELETE FROM binding WHERE assistant_id=?').run(assistantID);
    });
  };

  const status = (assistantID: string) => {
    assistants.getAssistant(assistantID);
    if (!db) return { status: 'disabled', error: null };
    const login = logins.get(assistantID);
    const binding = get(assistantID);
    const transferSources = binding
      ? []
      : db
          .prepare("SELECT * FROM binding WHERE assistant_id!=? AND status!='expired'")
          .all<Binding>(assistantID)
          .filter((row) => assistants.hasAssistant(row.assistant_id))
          .map((row) => ({ assistantID: row.assistant_id, name: assistants.getAssistant(row.assistant_id).name, revision: row.epoch }));
    const available = transferSources.length ? { transferSources } : {};
    if (login) return { status: login.status === 'pairing' ? 'waiting' : login.status, qrCode: login.qrCode, expiresAt: login.expiresAt, error: login.error, ...available };
    if (!binding) return { status: 'disconnected', error: null, ...available };
    const unknown = db.prepare("SELECT 1 FROM outbox WHERE epoch=? AND state='unknown' LIMIT 1").get(binding.epoch);
    const owns = acquire();
    return {
      status: owns ? binding.status : 'reconnecting',
      error: owns ? (unknown ? 'delivery_unknown' : binding.error) : 'channel_in_use',
    };
  };

  const pollLogin = async (assistantID: string, login: Login) => {
    let origin = weixinOrigin();
    let redirects = 0;
    const live = () => !login.controller.signal.aborted && !closed && logins.get(assistantID) === login;
    while (live() && clock() < login.expiresAt) {
      try {
        const verifyCode = login.verifyCode;
        const response = await api.getQRStatus(origin, login.qrcode, verifyCode, login.controller.signal);
        if (login.verifyCode === verifyCode) login.verifyCode = '';
        if (!live()) return;
        const database = owned();
        if (response.status === 'confirmed') {
          const { bot_token: token, ilink_bot_id: account, ilink_user_id: peer } = response;
          if (![token, account, peer].every((value) => typeof value === 'string' && value.length > 0 && value.length <= 8192)) {
            throw fail('invalid_response');
          }
          const other = database.prepare('SELECT assistant_id FROM binding WHERE account_id=?').get<{ assistant_id: string }>(account);
          if (other && other.assistant_id !== assistantID) throw fail('account_in_use');
          const page = assistants.channelPage(assistantID);
          const baseUrl = weixinOrigin(response.baseurl || origin);
          unlink(assistantID);
          database
            .prepare(
              `INSERT INTO binding(assistant_id,epoch,account_id,peer_id,token,base_url,language,generation,ordinal,updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(assistantID, randomUUID(), account, peer, token, baseUrl, login.language, page.generation, page.tip, clock());
          logins.delete(assistantID);
          return;
        }
        if (response.status === 'scaned_but_redirect' && response.redirect_host && redirects++ < 3) {
          origin = weixinOrigin(response.redirect_host);
        } else if (response.status === 'need_verifycode') {
          login.status = 'verify';
        } else if (response.status === 'scaned') {
          login.status = 'scanned';
        } else if (['expired', 'verify_code_blocked', 'binded_redirect'].includes(response.status)) {
          login.status = 'expired';
          login.error = response.status === 'binded_redirect' ? 'already_bound' : null;
          login.qrCode = null;
          return;
        }
        login.error = null;
      } catch (error) {
        if (!live()) return;
        login.error = errorCode(error);
        if (['account_in_use', 'not_found', 'invalid_response', 'channel_in_use'].includes(login.error)) {
          login.status = 'error';
          login.qrCode = null;
          return;
        }
      }
      await sleep(loginPollMs);
    }
    if (live()) {
      login.status = 'expired';
      login.qrCode = null;
    }
  };

  const startLogin = async (assistantID: string, language: unknown = 'en') => {
    assistants.getAssistant(assistantID);
    owned();
    await retire(assistantID);
    const login: Login = {
      status: 'pairing',
      qrCode: null,
      qrcode: '',
      verifyCode: '',
      language: String(language ?? 'en').slice(0, 32),
      expiresAt: clock() + LOGIN_TTL_MS,
      error: null,
      controller: new AbortController(),
    };
    logins.set(assistantID, login);
    try {
      const data = await api.getQRCode(login.controller.signal);
      if (
        typeof data.qrcode !== 'string' ||
        !data.qrcode ||
        data.qrcode.length > 8192 ||
        typeof data.qrcode_img_content !== 'string' ||
        !data.qrcode_img_content ||
        data.qrcode_img_content.length > 8192
      ) {
        throw fail('invalid_response');
      }
      if (logins.get(assistantID) !== login) return status(assistantID);
      login.qrcode = data.qrcode;
      login.qrCode = data.qrcode_img_content;
      const work = pollLogin(assistantID, login).finally(() => loginWork.delete(assistantID));
      loginWork.set(assistantID, work);
      return status(assistantID);
    } catch (error) {
      login.status = 'error';
      login.error = errorCode(error);
      login.qrCode = null;
      throw fail(login.error);
    }
  };

  const verify = (assistantID: string, code: unknown) => {
    owned();
    const login = logins.get(assistantID);
    if (!login || login.status !== 'verify' || typeof code !== 'string' || !/^\d{4,12}$/.test(code)) throw fail('validation_error');
    login.verifyCode = code;
    login.status = 'pairing';
    return status(assistantID);
  };

  const retry = (assistantID: string) => {
    const database = owned();
    const binding = get(assistantID);
    if (!binding) throw fail('not_found');
    if (binding.status === 'expired') throw fail('auth_expired');
    database.prepare("UPDATE outbox SET state='pending' WHERE epoch=? AND state IN ('unknown','blocked')").run(binding.epoch);
    patch(binding.epoch, 'connected', null);
    return status(assistantID);
  };

  const disconnect = async (assistantID: string) => {
    assistants.getAssistant(assistantID);
    owned();
    await retire(assistantID);
    unlink(assistantID);
    return status(assistantID);
  };

  const cancelLogin = async (assistantID: string) => {
    assistants.getAssistant(assistantID);
    owned();
    if (logins.has(assistantID)) await retire(assistantID);
    return status(assistantID);
  };

  const transfer = async (assistantID: string, input: Record<string, unknown>) => {
    const database = owned();
    const { sourceAssistantID, revision, language = 'en' } = input;
    if (typeof sourceAssistantID !== 'string' || typeof revision !== 'string' || sourceAssistantID === assistantID) {
      throw fail('validation_error');
    }
    assistants.getAssistant(assistantID);
    assistants.getAssistant(sourceAssistantID);
    const matches = () => {
      const source = get(sourceAssistantID);
      return source && source.epoch === revision && source.status !== 'expired' && !get(assistantID) ? source : null;
    };
    if (!matches()) throw fail('binding_changed');
    await Promise.all([retire(sourceAssistantID), retire(assistantID)]);
    if (!matches()) throw fail('binding_changed');
    const page = assistants.channelPage(assistantID);
    const epoch = randomUUID();
    database.transaction(() => {
      // Keep receipt IDs so a replay cannot execute tools in the new assistant.
      database.prepare("UPDATE inbox SET epoch=?,state='done',text='',payload='' WHERE epoch=?").run(epoch, revision);
      database.prepare('DELETE FROM outbox WHERE epoch=?').run(revision);
      database
        .prepare(
          "UPDATE binding SET assistant_id=?,epoch=?,generation=?,ordinal=?,language=?,updated_at=?,status='connected',error=NULL WHERE epoch=?",
        )
        .run(assistantID, epoch, page.generation, page.tip, String(language).slice(0, 32), clock(), revision);
    });
    return status(assistantID);
  };

  const forget = async (assistantID: string) => {
    if (!db || closed) return;
    await retire(assistantID);
    unlink(assistantID);
  };

  /** One long poll. Receipts, reply context and cursor commit together. */
  const receiveOnce = async (initial: Binding) => {
    const database = store();
    const backlog = database
      .prepare("SELECT COUNT(*) AS count FROM inbox WHERE epoch=? AND state IN ('pending','admitted')")
      .get<{ count: number }>(initial.epoch);
    if (Number(backlog?.count ?? 0) >= BACKLOG_MAX) return;
    const signal = signalFor(initial);
    try {
      const response = await api.getUpdates(initial, signal);
      if (signal.aborted || !current(initial)) return;
      const incoming = response.msgs ?? [];
      const cursor = response.get_updates_buf ?? initial.cursor;
      if (!Array.isArray(incoming) || incoming.length > 500 || typeof cursor !== 'string' || cursor.length > 512_000) {
        throw fail('invalid_response');
      }
      database.transaction(() => {
        let context = '';
        for (const message of incoming) {
          if (!message || typeof message !== 'object') continue;
          // The QR-confirmed owner is the only principal allowed to execute tools.
          if (message.message_type !== 1 || message.from_user_id !== initial.peer_id || message.group_id) continue;
          const items: Array<Record<string, any>> = Array.isArray(message.item_list) ? message.item_list.slice(0, 20) : [];
          const platformID =
            typeof message.message_id === 'string' && message.message_id
              ? message.message_id
              : items.find((item) => typeof item?.msg_id === 'string' && item.msg_id)?.msg_id;
          if (!platformID || platformID.length > 256) continue;
          const id = `weixin:${sha256(JSON.stringify([initial.account_id, initial.peer_id, platformID]))}`;
          const text = items
            .map((item) => (item.type === 1 ? item.text_item?.text : item.type === 3 ? item.voice_item?.text : ''))
            .filter((value) => typeof value === 'string' && value)
            .join('\n')
            .slice(0, 20_000);
          const resources = items.filter((item) => item.type !== 1 && !(item.type === 3 && item.voice_item?.text)).map(projectItem);
          const payload = resources.length ? `External WeChat content:\n${encodeTOON({ resources })}` : '';
          database.prepare('INSERT OR IGNORE INTO inbox(id,epoch,text,payload) VALUES (?,?,?,?)').run(id, initial.epoch, text, payload);
          if (typeof message.context_token === 'string' && message.context_token.length <= 65_536 && message.context_token) {
            context = message.context_token;
          }
        }
        if (context) {
          database.prepare('UPDATE binding SET context_token=? WHERE epoch=?').run(context, initial.epoch);
          database.prepare("DELETE FROM outbox WHERE epoch=? AND proactive=1 AND state IN ('pending','blocked')").run(initial.epoch);
          database.prepare("UPDATE outbox SET state='pending' WHERE epoch=? AND state='blocked'").run(initial.epoch);
        }
        database.prepare('UPDATE binding SET cursor=? WHERE epoch=?').run(cursor, initial.epoch);
      });
      patch(initial.epoch, 'connected', null);
    } catch (error) {
      if (signal.aborted || !current(initial)) return;
      const code = errorCode(error);
      patch(initial.epoch, code === 'auth_expired' ? 'expired' : code === 'network_error' ? 'reconnecting' : 'connected', code);
    }
  };

  const deliverBinding = async (initial: Binding) => {
    if (!current(initial)) return;
    const database = store();
    if (!assistants.hasAssistant(initial.assistant_id)) {
      unlink(initial.assistant_id);
      return;
    }
    if (initial.status === 'expired') return;
    const pending = database
      .prepare("SELECT id,text,payload FROM inbox WHERE epoch=? AND state='pending' ORDER BY rowid LIMIT 20")
      .all<{ id: string; text: string; payload: string }>(initial.epoch);
    for (const receipt of pending) {
      if (!current(initial)) return;
      const parts = [receipt.text, receipt.payload].filter(Boolean).map((text) => ({ type: 'text', text }));
      const finish = () => {
        liveTurns.delete(receipt.id);
        database.prepare("UPDATE inbox SET state='done',text='',payload='' WHERE id=?").run(receipt.id);
      };
      if (!parts.length) {
        enqueue(initial.epoch, `${receipt.id}:empty`, feedback(initial.language).empty);
        finish();
        continue;
      }
      // Fence the crash gap: admitted tool side effects are never replayed.
      liveTurns.add(receipt.id);
      database.prepare("UPDATE inbox SET state='admitted' WHERE id=?").run(receipt.id);
      try {
        const result = await assistants.send(initial.assistant_id, { messageID: receipt.id, parts });
        if ('replayed' in result && result.replayed) {
          enqueue(initial.epoch, `${receipt.id}:interrupted`, feedback(initial.language).interrupted);
          finish();
        }
      } catch {
        if (!current(initial)) {
          liveTurns.delete(receipt.id);
          return;
        }
        enqueue(initial.epoch, `${receipt.id}:failed`, feedback(initial.language).failed);
        finish();
      }
    }
    if (!current(initial)) return;
    const binding = get(initial.assistant_id)!;
    const page = assistants.channelPage(binding.assistant_id, { afterOrdinal: binding.ordinal, generation: binding.generation });
    // Proactive output produced while the reply lane is not live is skipped, not backfilled.
    const live =
      binding.status === 'connected' &&
      Boolean(binding.context_token) &&
      !database.prepare("SELECT 1 FROM outbox WHERE epoch=? AND state='blocked' LIMIT 1").get(binding.epoch);
    const expanded = await Promise.all(page.messages.map(async (message) => ({
      message,
      parts: await Promise.all(message.parts.map(async (part, index) => {
        if (part.type !== 'text' || typeof part.text !== 'string') return { part, images: [] as string[] };
        const result = await materializeMarkdownImages(binding.assistant_id, message.messageID, index, part.text);
        return { part: { ...part, text: result.text }, images: result.images };
      })),
    })));
    database.transaction(() => {
      if (page.generation !== binding.generation) database.prepare('DELETE FROM outbox WHERE epoch=?').run(binding.epoch);
      for (const entry of expanded) {
        const { message } = entry;
        const reply = isChannelTurn(message.turnID);
        if (reply && !database.prepare('SELECT 1 FROM inbox WHERE id=? AND epoch=?').get(message.turnID, binding.epoch)) continue;
        if (!reply && !live) continue;
        entry.parts.forEach(({ part, images }, index) => {
          const base = `yuri_${sha256(`${binding.epoch}:${page.generation}:${message.messageID}:${index}`)}`;
          if (part.type === 'text' && typeof part.text === 'string') {
            const body = part.text === SETTLE_ERROR_TEXT ? feedback(binding.language).failed : part.text;
            if (body.startsWith('oc.settle.')) return;
            const chars = Array.from(body);
            for (let offset = 0; offset < chars.length; offset += SEGMENT_CHARS) {
              enqueue(binding.epoch, `${base}_${offset}`, chars.slice(offset, offset + SEGMENT_CHARS).join(''), '', !reply);
            }
          } else if (part.type === 'file' && String(part.mime ?? '').startsWith('image/')) {
            enqueue(binding.epoch, base, '', JSON.stringify({ attachmentID: part.attachmentID }), !reply);
          }
          images.forEach((attachmentID, imageIndex) => {
            enqueue(binding.epoch, `${base}_image_${imageIndex}`, '', JSON.stringify({ attachmentID }), !reply);
          });
        });
      }
      database.prepare('UPDATE binding SET generation=?, ordinal=? WHERE epoch=?').run(page.generation, page.ordinal, binding.epoch);
    });

    while (current(binding)) {
      const latest = get(binding.assistant_id)!;
      // Without a reply context the platform cannot accept a message.
      if (latest.status !== 'connected' || !latest.context_token) return;
      const next = database
        .prepare("SELECT id,text,image FROM outbox WHERE epoch=? AND state='pending' ORDER BY sequence LIMIT 1")
        .get<{ id: string; text: string; image: string }>(binding.epoch);
      if (!next) return;
      const setState = (state: string) => database.prepare('UPDATE outbox SET state=? WHERE id=?').run(state, next.id);
      let bytes: Uint8Array | null = null;
      if (next.image) {
        try {
          bytes = (await assistants.getAttachment(binding.assistant_id, JSON.parse(next.image).attachmentID)).bytes;
        } catch {
          setState('blocked');
          continue;
        }
      }
      if (!current(binding)) return;
      liveSends.add(next.id);
      setState('sending');
      try {
        const signal = signalFor(binding);
        if (bytes) await api.sendImage(latest, { id: next.id, bytes }, signal);
        else await api.sendText(latest, { id: next.id, text: next.text }, signal);
        if (current(binding)) database.prepare("UPDATE outbox SET state='sent',text='',image='' WHERE id=?").run(next.id);
      } catch (error) {
        if (!current(binding)) return;
        const code = errorCode(error);
        setState((error as { ambiguous?: boolean }).ambiguous ? 'unknown' : 'blocked');
        patch(binding.epoch, code === 'auth_expired' ? 'expired' : 'connected', code);
        return;
      } finally {
        liveSends.delete(next.id);
      }
    }
  };

  const single = (map: Map<string, Promise<void>>, binding: Binding, work: (b: Binding) => Promise<void>) => {
    const running = map.get(binding.assistant_id);
    if (running) return running;
    const next = work(binding)
      .catch((error) => {
        if (current(binding)) patch(binding.epoch, 'connected', errorCode(error));
      })
      .finally(() => map.delete(binding.assistant_id));
    map.set(binding.assistant_id, next);
    return next;
  };

  const bindings = () => {
    if (!db || closed || !acquire()) return [];
    return db.prepare('SELECT * FROM binding ORDER BY assistant_id').all<Binding>();
  };

  // A crash cannot prove whether in-flight work was accepted.
  const recover = () => {
    const database = store();
    database.transaction(() => {
      for (const binding of database.prepare('SELECT * FROM binding').all<Binding>()) {
        for (const row of database.prepare("SELECT id FROM inbox WHERE epoch=? AND state='admitted'").all<{ id: string }>(binding.epoch)) {
          if (liveTurns.has(row.id)) continue;
          enqueue(binding.epoch, `${row.id}:interrupted`, feedback(binding.language).interrupted);
          database.prepare("UPDATE inbox SET state='done',text='',payload='' WHERE id=?").run(row.id);
        }
        for (const row of database.prepare("SELECT id FROM outbox WHERE epoch=? AND state='sending'").all<{ id: string }>(binding.epoch)) {
          if (!liveSends.has(row.id)) database.prepare("UPDATE outbox SET state='unknown' WHERE id=?").run(row.id);
        }
      }
    });
  };

  /** Receiving and sending run independently so a long poll never delays replies. */
  const poll = async () => {
    await Promise.all(bindings().filter((b) => b.status !== 'expired').map((b) => single(receivers, b, receiveOnce)));
  };
  const flush = async () => {
    await Promise.all(bindings().map((b) => single(senders, b, deliverBinding)));
  };

  const summaries = () => {
    const result = new Map<string, { status: string; error: string | null }>();
    if (!db || closed) return result;
    const owns = lease!.owns(clock());
    for (const binding of db
      .prepare('SELECT assistant_id, epoch, status, error FROM binding')
      .all<Pick<Binding, 'assistant_id' | 'epoch' | 'status' | 'error'>>()) {
      const unknown = db.prepare("SELECT 1 FROM outbox WHERE epoch=? AND state='unknown' LIMIT 1").get(binding.epoch);
      result.set(binding.assistant_id, {
        status: owns ? binding.status : 'reconnecting',
        error: owns ? (unknown ? 'delivery_unknown' : binding.error) : 'channel_in_use',
      });
    }
    for (const [assistantID, login] of logins) {
      result.set(assistantID, {
        status: login.status === 'pairing' ? 'waiting' : login.status,
        error: login.error,
      });
    }
    return result;
  };

  bindings();
  const unsubscribeTurns = db
    ? assistants.onTurn(({ assistantID, turnID, phase }) => {
        if (closed) return;
        if (phase === 'end') {
          liveTurns.delete(turnID);
          db.prepare("UPDATE inbox SET state='done',text='',payload='' WHERE id=?").run(turnID);
        }
        typing.onTurn({ assistantID, turnID, phase });
      })
    : () => {};

  return {
    enabled: Boolean(db),
    status,
    summaries,
    startLogin,
    cancelLogin,
    verify,
    retry,
    disconnect,
    transfer,
    forget,
    poll,
    flush,
    close: async () => {
      if (closed) return;
      unsubscribeTurns();
      lifetime.abort();
      for (const login of logins.values()) login.controller.abort();
      await Promise.all([...receivers.values(), ...senders.values(), ...loginWork.values(), typing.close()]);
      logins.clear();
      closed = true;
      lease?.release();
    },
  };
}

export type PersonalWeixinServiceShape = ReturnType<typeof makePersonalWeixinService>;

export class PersonalWeixinService extends Context.Service<PersonalWeixinService, PersonalWeixinServiceShape>()(
  '@yuriai/gateway/PersonalWeixinService',
) {}

export const PersonalWeixinApi = Context.Reference<WeixinApi | null>('@yuriai/gateway/PersonalWeixinApi', {
  defaultValue: () => null,
});

export const PersonalWeixinServiceLive = Layer.effect(
  PersonalWeixinService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const sqlite = yield* SqliteManager;
    const assistants = yield* AssistantsService;
    const api = (yield* PersonalWeixinApi) ?? createWeixinApi();
    const db = weixinEnabled(config.devMode) ? yield* openPrivateDb(sqlite, path.join(config.dataDir, 'weixin')) : null;
    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        const service = makePersonalWeixinService({ db, assistants, api });
        const timer = db
          ? setInterval(() => {
              void service.poll().catch(() => {});
              void service.flush().catch(() => {});
            }, 2000)
          : null;
        timer?.unref?.();
        return { ...service, close: async () => (timer && clearInterval(timer), service.close()) };
      }),
      (service) => Effect.promise(() => service.close()),
    );
  }),
);
