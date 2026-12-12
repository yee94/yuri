/** Web Push, APNs and Live Activity registrations, scoped to the registering UI session. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { shake } from 'radashi';
import webPush from 'web-push';
import { writeFileAtomic, type SettingsFile } from '../auth/settings-file.ts';

const MAX_PER_SESSION = 10;

type Entry = Record<string, unknown>;
type BySession = Record<string, Entry[]>;
type Store = { version: number } & Record<string, unknown>;

function createJsonStore(filePath: string, version: number) {
  let queue: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<Store> => {
    try {
      const parsed = JSON.parse(await fs.readFile(filePath, 'utf8')) as Store;
      return parsed && typeof parsed === 'object' ? parsed : { version };
    } catch (error) {
      // An unreadable file must not be overwritten with an empty store.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { version };
    }
  };
  return {
    read,
    /** Replaces one session's list inside `field`; other fields are preserved. */
    update(field: string, mutate: (sessions: BySession) => void) {
      const run = async () => {
        const current = await read();
        const sessions = { ...((current[field] as BySession) ?? {}) };
        mutate(sessions);
        for (const [token, entries] of Object.entries(sessions)) if (!entries.length) delete sessions[token];
        await writeFileAtomic(filePath, JSON.stringify({ ...current, version, [field]: sessions }, null, 2));
      };
      const result = queue.then(run, run);
      queue = result.catch(() => {});
      return result;
    },
  };
}

const entriesOf = (value: unknown): Array<{ session: string; entry: Entry }> =>
  Object.entries((value as BySession | undefined) ?? {}).flatMap(([session, entries]) =>
    Array.isArray(entries) ? entries.map((entry) => ({ session, entry })) : [],
  );

export function createPushStore(dataDir: string, settings: SettingsFile) {
  const web = createJsonStore(path.join(dataDir, 'push-subscriptions.json'), 1);
  const apns = createJsonStore(path.join(dataDir, 'apns-tokens.json'), 2);

  const upsert = (sessions: BySession, token: string, key: string, entry: Entry) => {
    const existing = sessions[token] ?? [];
    const prior = existing.find((item) => item[key] === entry[key]);
    sessions[token] = [
      { createdAt: Date.now(), ...prior, ...entry, lastSeenAt: Date.now() },
      ...existing.filter((item) => item[key] !== entry[key]),
    ].slice(0, MAX_PER_SESSION);
  };
  const drop = (sessions: BySession, token: string, key: string, value: string) => {
    sessions[token] = (sessions[token] ?? []).filter((item) => item[key] !== value);
  };
  const defined = (entry: Entry) => shake(entry);

  const vapidKeys = async (): Promise<{ publicKey: string; privateKey: string }> => {
    const read = (value: Record<string, unknown>) => {
      const keys = value.vapidKeys as { publicKey?: unknown; privateKey?: unknown } | undefined;
      return typeof keys?.publicKey === 'string' && typeof keys.privateKey === 'string'
        ? { publicKey: keys.publicKey, privateKey: keys.privateKey }
        : null;
    };
    const existing = read(await settings.read());
    if (existing) return existing;
    // `update` reads strictly, so a corrupt file cannot cause the keys to be replaced.
    const next = await settings.update((current) =>
      read(current) ? current : { ...current, vapidKeys: webPush.generateVAPIDKeys() },
    );
    return read(next)!;
  };

  return {
    vapidKeys,
    subscribe: (session: string, entry: { endpoint: string; p256dh: string; auth: string; userAgent?: string; platform?: string }) =>
      web.update('subscriptionsBySession', (s) => upsert(s, session, 'endpoint', defined(entry))),
    unsubscribe: (session: string, endpoint: string) =>
      web.update('subscriptionsBySession', (s) => drop(s, session, 'endpoint', endpoint)),
    addApnsToken: (session: string, entry: Entry & { deviceToken: string }) =>
      apns.update('tokensBySession', (s) => upsert(s, session, 'deviceToken', defined(entry))),
    removeApnsToken: (session: string, deviceToken: string) =>
      apns.update('tokensBySession', (s) => drop(s, session, 'deviceToken', deviceToken)),
    addLiveActivityToken: (session: string, entry: Entry & { token: string }) =>
      apns.update('liveActivityTokensBySession', (s) => upsert(s, session, 'token', defined(entry))),
    async removeLiveActivityToken(session: string, token: string) {
      let removed = false;
      await apns.update('liveActivityTokensBySession', (all) => {
        removed = all[session]?.some((entry) => entry.token === token) ?? false;
        drop(all, session, 'token', token);
      });
      return removed;
    },

    /** Every APNs registration with its owning UI session. */
    apnsTokens: async () => entriesOf((await apns.read()).tokensBySession)
      .sort((a, b) => Number(b.entry.lastSeenAt ?? 0) - Number(a.entry.lastSeenAt ?? 0)),
    liveActivityTokens: async () => entriesOf((await apns.read()).liveActivityTokensBySession),
    /** Forgets a token APNs reported as gone, whichever UI session registered it. */
    forgetApnsToken: (deviceToken: string) =>
      apns.update('tokensBySession', (all) => {
        for (const session of Object.keys(all)) drop(all, session, 'deviceToken', deviceToken);
      }),
    forgetLiveActivityToken: (token: string) =>
      apns.update('liveActivityTokensBySession', (all) => {
        for (const session of Object.keys(all)) drop(all, session, 'token', token);
      }),

    async sendToAll(payload: Record<string, unknown>): Promise<void> {
      const sessions = ((await web.read()).subscriptionsBySession as BySession) ?? {};
      const byEndpoint = new Map(Object.values(sessions).flat().map((e) => [String(e.endpoint), e]));
      if (!byEndpoint.size) return;
      const keys = await vapidKeys();
      const origin = (await settings.read()).publicOrigin;
      const subject =
        process.env.YURI_VAPID_SUBJECT?.trim()
        || (typeof origin === 'string' && origin.startsWith('https://') ? origin : 'mailto:yuri@localhost');
      await Promise.all(
        [...byEndpoint].map(async ([endpoint, sub]) => {
          try {
            await webPush.sendNotification(
              { endpoint, keys: { p256dh: String(sub.p256dh), auth: String(sub.auth) } },
              JSON.stringify(payload),
              { vapidDetails: { subject, ...keys } },
            );
          } catch (error) {
            const status = (error as { statusCode?: number }).statusCode;
            if (status === 404 || status === 410) {
              await web.update('subscriptionsBySession', (all) => {
                for (const token of Object.keys(all)) drop(all, token, 'endpoint', endpoint);
              });
              return;
            }
            // The endpoint is a bearer capability, so it stays out of the log.
            console.warn(`[push] delivery failed${status ? ` (${status})` : ''}`);
          }
        }),
      );
    },
  };
}
