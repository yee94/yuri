import { record } from './model';

const path = '/api/yuri/session-index', maxOwners = 8;

export const sessionIndexPath = (tag?: string) => tag ? `${path}?contentTag=${encodeURIComponent(tag)}` : path;

/**
 * Content-tag revalidation for `/api/yuri/session-index`. The Host digests the exact
 * projected body; when the client presents the digest of its last complete copy and
 * nothing changed, the Host answers with a tiny `unchanged` receipt and the caller
 * receives that same copy. Hosts without tag support keep returning the full body.
 */
export function createSessionIndexReader() {
  const copies = new Map<string, { tag: string; raw: unknown }>();
  const adopt = (owner: string, raw: unknown) => {
    const body = record(raw), tag = body.contentTag;
    copies.delete(owner);
    if (body.available === true && typeof tag === 'string' && tag) {
      copies.set(owner, { tag, raw });
      if (copies.size > maxOwners) copies.delete(copies.keys().next().value!);
    }
    return raw;
  };
  return {
    async read(request: (path: string) => Promise<unknown>, owner: string): Promise<unknown> {
      const known = copies.get(owner);
      const raw = await request(sessionIndexPath(known?.tag));
      const body = record(raw);
      if (!known || body.unchanged !== true) return adopt(owner, raw);
      if (body.contentTag === known.tag) return known.raw;
      // A receipt for a copy this client does not hold is never data.
      return adopt(owner, await request(path));
    },
    clear() { copies.clear(); },
  };
}

/** Root catalog and page owners share the last complete copy per Host + authorization. */
export const sessionIndexReader = createSessionIndexReader();
export const sessionIndexOwner = (hostID: unknown, authorizationID: unknown) => JSON.stringify([hostID ?? null, authorizationID ?? null]);
