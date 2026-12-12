import { listSessionMessages, readActiveSessionSet } from '../assistants/contact-runner.ts';
import { classifyUpstreamMessageTail, type ScheduledTaskSessionState } from '../automation/scheduled-tasks.ts';

type Loose = any;

export const sessionMessageID = (entry: Loose): string => {
  const info = entry?.info && typeof entry.info === 'object' ? entry.info : entry;
  return String(info?.id ?? entry?.id ?? entry?.messageID ?? '');
};

const isFamilyBusy = async (api: Loose, sessionID: string, directory: string | undefined, active: Set<string>, sdk: Loose) => {
  if (active.size === 0 || typeof api?.session?.list !== 'function') return false;
  try {
    const listed = await api.session.list(directory ? { directory, limit: 100 } : { limit: 100 }, sdk);
    const rows: Loose[] = Array.isArray(listed) ? listed : Array.isArray(listed?.data) ? listed.data : [];
    const descendants = new Set<string>([sessionID]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const row of rows) {
        const id = typeof row?.id === 'string' ? row.id : '';
        const parent = typeof row?.parentID === 'string' ? row.parentID : '';
        if (id && parent && descendants.has(parent) && !descendants.has(id)) {
          descendants.add(id);
          grew = true;
        }
      }
    }
    for (const id of descendants) if (id !== sessionID && active.has(id)) return true;
  } catch {
    // Child discovery is best effort; the message tail below still decides.
  }
  return false;
};

/**
 * Settle probe over an OpenCode client (local or leased remote).
 * `null` means unknown. With `sinceMessageID` the session is never settled before the turn that
 * started with that message has produced its own output, so a wait cannot return early on the
 * previous turn's idle marker. Throws a `not_found` error for a missing session.
 */
export async function probeSessionState(
  api: Loose,
  input: { readonly sessionID: string; readonly directory?: string; readonly sinceMessageID?: string; readonly signal?: AbortSignal },
): Promise<ScheduledTaskSessionState | null> {
  const sdk = input.signal ? { signal: input.signal } : undefined;
  let active: Set<string>;
  try {
    active = await readActiveSessionSet(api, sdk);
  } catch {
    input.signal?.throwIfAborted();
    return null;
  }
  if (active.has(input.sessionID)) return { settled: false };
  if (await isFamilyBusy(api, input.sessionID, input.directory, active, sdk)) {
    return { settled: false, hasActiveChildren: true };
  }

  const page = await listSessionMessages(api, { sessionID: input.sessionID, limit: 50, order: 'desc' }, sdk);
  if (!page.supported) return null;
  let tail: Loose[] = page.messages;
  if (input.sinceMessageID) {
    const index = tail.findIndex((entry) => sessionMessageID(entry) === input.sinceMessageID);
    if (index >= 0) tail = tail.slice(index + 1);
    // Not visible yet: the prompt is still queued, unless the window ended before it (very long turn).
    else if (page.nextCursor === null) return { settled: false };
    if (tail.length === 0) return { settled: false };
  }
  const state = classifyUpstreamMessageTail([...tail].reverse());
  if (state.status !== 'succeeded') return state;
  const assistant = tail.findLast((entry) => (entry?.info?.type ?? entry?.info?.role ?? entry?.type ?? entry?.role) === 'assistant');
  const parts: Loose[] = assistant?.parts ?? assistant?.content ?? [];
  const outputSummary = Array.isArray(parts) ? parts.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text.trim()).filter(Boolean).join('\n').slice(0, 1200) : '';
  return outputSummary ? { ...state, outputSummary } : state;
}
