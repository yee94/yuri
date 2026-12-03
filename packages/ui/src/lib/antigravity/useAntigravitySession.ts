import { useEffect, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getRuntimeGeneration, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { subscribeYuriEvents } from '@/lib/yuriEvents';
import {
  ensureTranscriptInitial, getTranscriptRepository, refreshTranscriptFromAuthority, transcriptScope,
} from '@/sync/transcript-repository-runtime';
import { antigravitySessionOptions, getAntigravityScope, isCurrentAntigravityScope } from './api';
import { isAntigravitySessionId } from './identity';

export function useAntigravitySession(sessionId: string | null | undefined, directory: string | undefined, active: boolean) {
  const sessionID = isAntigravitySessionId(sessionId) ? sessionId : null;
  const generation = useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeGeneration, getRuntimeGeneration);
  const snapshot = useQuery({ ...antigravitySessionOptions(getAntigravityScope(), sessionID ?? ''), enabled: false, subscribed: Boolean(sessionID && active) });

  useEffect(() => {
    if (!active || !sessionID || !directory) return;
    const scope = getAntigravityScope();
    let disposed = false;
    let running = false;
    let dirty = false;
    let initial = true;
    const refresh = async () => {
      if (running) return;
      running = true;
      try {
        while (dirty && !disposed && isCurrentAntigravityScope(scope)) {
          dirty = false;
          const repository = getTranscriptRepository();
          const cached = repository?.getTranscript(transcriptScope(directory, sessionID));
          try {
            if (initial && (!cached || cached.boundary.kind === 'unknown')) {
              await ensureTranscriptInitial(directory, sessionID);
            } else {
              await refreshTranscriptFromAuthority(directory, sessionID, { background: true });
            }
          } catch {
            // The repository retains the last successful transcript and owns retry state.
          }
          initial = false;
        }
      } finally {
        running = false;
      }
    };
    const update = () => { dirty = true; void refresh(); };
    const unsubscribe = subscribeYuriEvents((event) => {
      if (event.type === 'event-stream-ready'
        || (event.type === 'antigravity-session-changed' && event.sessionId === sessionID)) update();
    });
    update();
    return () => { disposed = true; unsubscribe(); };
  }, [active, directory, generation, sessionID]);

  return snapshot;
}
