import type { ScopeLane, ScopeLaneRequest } from './kit';
import { record, unwrap } from './model';

type SessionLocation = { id: string; directory: string };

export async function putSessionTitleMetadata(request: ScopeLaneRequest, session: SessionLocation, yuri: Record<string, unknown>) {
  const result = record(await request(`/api/yuri/sessions/${encodeURIComponent(session.id)}/metadata`, 'PUT', {
    directory: session.directory,
    patch: { yuri },
  }));
  if (!result.metadata || typeof result.metadata !== 'object' || Array.isArray(result.metadata)) {
    throw new Error('Invalid metadata response');
  }
}

export async function requestSmartSessionTitle(request: ScopeLaneRequest, session: SessionLocation & { title: string }) {
  const title = session.title.trim();
  const requestedAt = Date.now();
  await putSessionTitleMetadata(request, session, {
    titleRefresh: {
      ...(title ? { lastAutoTitle: title } : {}),
      requestedAt,
      isGenerating: null,
      lastError: null,
      failedAt: null,
    },
  });
  return requestedAt;
}

/** Remote catalogs may have no upstream session events until a chat opens. */
export function followRemoteSmartSessionTitle(
  lane: Pick<ScopeLane, 'request' | 'current' | 'signal'>,
  session: SessionLocation,
  requestedAt: number,
  refresh: () => void,
) {
  const current = () => !lane.signal.aborted && lane.current();
  if (!current()) return;
  const path = `/api/session/${encodeURIComponent(session.id)}?directory=${encodeURIComponent(session.directory)}`;
  let timer: ReturnType<typeof setTimeout>;
  const stop = () => {
    clearTimeout(timer);
    lane.signal.removeEventListener('abort', stop);
  };
  async function check() {
    if (!current()) return stop();
    try {
      const snapshot = record(unwrap(await lane.request(path)));
      if (!current() || snapshot.id !== session.id) return stop();
      const titleRefresh = record(record(record(snapshot.metadata).yuri).titleRefresh);
      if (titleRefresh.requestedAt === requestedAt) {
        timer = setTimeout(check, 2000);
        return;
      }
      stop();
      refresh();
    } catch {
      stop();
    }
  }
  timer = setTimeout(check, 2000);
  lane.signal.addEventListener('abort', stop, { once: true });
}
