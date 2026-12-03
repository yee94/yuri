import {
  applyHostArchiveToIndexSnapshot,
  applyHostArchiveToLookupHit,
} from './host-authority-snapshot.js';
import { antigravitySummaryCursor, isAntigravitySessionId } from '../antigravity/runtime.js';

const unsupported = (res) => res.status(501).json({ error: 'Session index is unavailable for this runtime' });
const ANTIGRAVITY_PAGE_SIZE = 20;

const includeAntigravitySessions = (snapshot, runtime) => {
  if (!runtime) return snapshot;
  let sessions;
  let antigravityRevision;
  try {
    sessions = runtime.listSummaries();
    antigravityRevision = runtime.getIndexRevision();
  } catch {
    // An unavailable ACP database must neither clear the client’s last ACP rows
    // nor prevent it from reading OpenCode sessions.
    return snapshot;
  }
  const directories = new Map(snapshot.directories.map((entry) => [entry.directory, entry]));
  const groups = new Map();
  for (const session of sessions) {
    const group = groups.get(session.directory);
    if (group) group.push(session);
    else groups.set(session.directory, [session]);
  }
  for (const [directory, entries] of groups) {
    const previous = directories.get(directory) ?? {
      directory, cursor: null, hasMore: false, lastSyncedAt: 0, lastFullSyncedAt: 0, lastAccessedAt: 0, sessions: [],
    };
    const head = entries.slice(0, ANTIGRAVITY_PAGE_SIZE);
    directories.set(directory, {
      ...previous,
      sessions: [...previous.sessions, ...head],
      ...(entries.length > ANTIGRAVITY_PAGE_SIZE ? { antigravityCursor: antigravitySummaryCursor(head.at(-1)) } : {}),
    });
  }
  return { ...snapshot, antigravityIndex: true, antigravityRevision, directories: [...directories.values()] };
};

const withoutAntigravitySessions = (entry) => {
  if (!Array.isArray(entry?.sessions) || !entry.sessions.some((session) => isAntigravitySessionId(session?.id))) return entry;
  return { ...entry, sessions: entry.sessions.filter((session) => !isAntigravitySessionId(session?.id)) };
};

/**
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {object | null} deps.sessionIndexService
 * @param {object | null} [deps.sessionIndexSyncRuntime]
 * @param {() => Promise<Record<string, object>> | Record<string, object> | null} [deps.getCommittedHostMetadata]
 *   Committed Host metadata map. Throws / returns null on unavailable → 503.
 */
export const registerSessionIndexRoutes = (app, {
  sessionIndexService,
  sessionIndexSyncRuntime,
  getCommittedHostMetadata = null,
  antigravityRuntime = null,
} = {}) => {
  const hostStoreWired = typeof getCommittedHostMetadata === 'function';

  const readHostMap = async () => {
    if (!hostStoreWired) return { status: 'unconfigured', stored: {} };
    try {
      const stored = await getCommittedHostMetadata();
      if (stored == null || typeof stored !== 'object') {
        return { status: 'unavailable', error: 'session metadata is unavailable' };
      }
      return { status: 'ok', stored };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'session metadata is unavailable';
      return { status: 'unavailable', error: message };
    }
  };

  const metadataUnavailable = (res, error) => res.status(503).json({
    error: error || 'session metadata is unavailable',
    code: 'session_metadata_unavailable',
    retryable: true,
  });

  app.get('/api/yuri/session-index', async (_req, res) => {
    if (!sessionIndexService) return unsupported(res);
    const base = sessionIndexSyncRuntime?.snapshot() ?? sessionIndexService.snapshot();
    if (!hostStoreWired) {
      return res.json({ available: true, ...includeAntigravitySessions(base, antigravityRuntime) });
    }
    const host = await readHostMap();
    if (host.status === 'unavailable') return metadataUnavailable(res, host.error);
    const filtered = applyHostArchiveToIndexSnapshot(base, host.stored);
    return res.json({ available: true, ...includeAntigravitySessions(filtered, antigravityRuntime) });
  });

  app.post('/api/yuri/session-index/sync', async (req, res) => {
    if (!sessionIndexSyncRuntime) return unsupported(res);
    const directories = Array.isArray(req.body?.directories) ? req.body.directories : [];
    const base = req.body?.startup === true
      ? sessionIndexSyncRuntime.enqueue([], { startup: true })
      : sessionIndexSyncRuntime.enqueue(directories);
    if (!hostStoreWired) return res.status(202).json(includeAntigravitySessions(base, antigravityRuntime));
    // Clients apply this body as a snapshot: same Host archive gate as GET.
    const host = await readHostMap();
    if (host.status === 'unavailable') return metadataUnavailable(res, host.error);
    return res.status(202).json(includeAntigravitySessions(applyHostArchiveToIndexSnapshot(base, host.stored), antigravityRuntime));
  });

  app.put('/api/yuri/session-index/directory', (req, res) => {
    if (!sessionIndexService) return unsupported(res);
    try {
      sessionIndexService.replaceDirectory(withoutAntigravitySessions(req.body ?? {}));
      res.status(204).end();
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid session index payload' });
    }
  });

  app.put('/api/yuri/session-index/snapshot', (req, res) => {
    if (!sessionIndexService) return unsupported(res);
    try {
      const directories = req.body?.directories;
      sessionIndexService.replaceDirectories(Array.isArray(directories) ? directories.map(withoutAntigravitySessions) : directories);
      res.status(204).end();
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid session index payload' });
    }
  });

  app.post('/api/yuri/session-index/session', (req, res) => {
    if (!sessionIndexService) return unsupported(res);
    if (isAntigravitySessionId(req.body?.session?.id)) return res.status(400).end();
    res.status(sessionIndexService.upsert(req.body?.session) ? 204 : 400).end();
  });

  app.delete('/api/yuri/session-index/session/:sessionId', (req, res) => {
    if (!sessionIndexService) return unsupported(res);
    sessionIndexService.remove(req.params.sessionId);
    res.status(204).end();
  });

  // Deep-link resolution: GET by session id without requiring a directory.
  app.get('/api/yuri/session-index/session/:sessionId', async (req, res) => {
    if (!sessionIndexService) return unsupported(res);
    if (typeof sessionIndexService.findBySessionId !== 'function') {
      return res.status(501).json({ error: 'Session lookup is unavailable' });
    }
    const sessionId = req.params.sessionId;
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const id = sessionId.trim();
    if (isAntigravitySessionId(id)) {
      try {
        const session = antigravityRuntime?.getSummary(id);
        return session ? res.json({ available: true, session }) : res.status(404).json({ error: 'session_not_found', sessionId: id });
      } catch {
        return res.status(503).json({ code: 'antigravity_index_unavailable', retryable: true });
      }
    }
    const hit = sessionIndexService.findBySessionId(id);
    if (!hit) {
      return res.status(404).json({ error: 'session_not_found', sessionId: id });
    }
    if (!hostStoreWired) {
      return res.json({ available: true, session: hit });
    }
    const host = await readHostMap();
    if (host.status === 'unavailable') return metadataUnavailable(res, host.error);
    const projected = applyHostArchiveToLookupHit(hit, host.stored);
    if (!projected || projected.hidden) {
      return res.status(404).json({ error: 'session_not_found', sessionId: id });
    }
    return res.json({ available: true, session: projected.session });
  });

  app.post('/api/yuri/session-index/session/:id/pin', (req, res) => {
    if (!sessionIndexService) return unsupported(res);
    if (typeof sessionIndexService.setPinned !== 'function') {
      return res.status(501).json({ error: 'Session pin is unavailable' });
    }
    const sessionId = req.params.id;
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const changed = sessionIndexService.setPinned(sessionId.trim());
    if (!changed) {
      return res.status(404).json({ error: 'session_not_found', sessionId: sessionId.trim() });
    }
    sessionIndexSyncRuntime?.publishChange?.();
    res.status(204).end();
  });

  app.delete('/api/yuri/session-index/session/:id/pin', (req, res) => {
    if (!sessionIndexService) return unsupported(res);
    if (typeof sessionIndexService.clearPinned !== 'function') {
      return res.status(501).json({ error: 'Session unpin is unavailable' });
    }
    const sessionId = req.params.id;
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const changed = sessionIndexService.clearPinned(sessionId.trim());
    if (!changed) {
      return res.status(404).json({ error: 'session_not_found', sessionId: sessionId.trim() });
    }
    sessionIndexSyncRuntime?.publishChange?.();
    res.status(204).end();
  });

  const registerSettleRoute = (method, action, unavailableMessage) => {
    app[method]('/api/yuri/session-index/session/:id/settle', (req, res) => {
      if (!sessionIndexService) return unsupported(res);
      if (typeof sessionIndexService[action] !== 'function') {
        return res.status(501).json({ error: unavailableMessage });
      }
      const sessionId = req.params.id;
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        return res.status(400).json({ error: 'sessionId is required' });
      }
      let changed;
      try {
        changed = sessionIndexService[action](sessionId.trim());
      } catch (error) {
        return res.status(500).json({ error: error instanceof Error ? error.message : unavailableMessage });
      }
      if (!changed) {
        return res.status(404).json({ error: 'session_not_found', sessionId: sessionId.trim() });
      }
      sessionIndexSyncRuntime?.publishChange?.();
      res.status(204).end();
    });
  };
  registerSettleRoute('post', 'setSettled', 'Session settle is unavailable');
  registerSettleRoute('delete', 'clearSettled', 'Session unsettle is unavailable');
};
