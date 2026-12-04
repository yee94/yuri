import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useEvent, useMountedState } from '@reactuses/core';
import { queryClient } from '@/lib/queryRuntime';
import { getRuntimeTransportIdentity } from '@/lib/runtime-switch';
import type { HostRuntimeRegistry } from '@/lib/remote-projects/registry';

type Attempt = { owner: HostRuntimeRegistry; hostId: string };

/** Machine readiness precedes mounting either directory reader. Query owns the attempt. */
export function useDirectoryMachineModel(open: boolean, registry: HostRuntimeRegistry | null, onOpenChange: (open: boolean) => void) {
  const [hostId, setHostId] = useState('');
  const intent = useRef<Attempt | null>(null);
  const isMounted = useMountedState();
  useEffect(() => {
    if (!open) {
      intent.current = null;
      setHostId('');
    }
  }, [open]);
  const mutationKey = [getRuntimeTransportIdentity(), 'remote-projects', registry?.hubId ?? '', 'directory-picker', 'connect'];
  const assertSelected = useEvent((attempt: Attempt) => {
    const { owner, hostId } = attempt;
    owner.assertCurrent();
    const host = owner.getHost(hostId);
    if (!isMounted() || !open || owner !== registry || intent.current !== attempt
      || !host || host.available === false) {
      throw new Error('Remote machine selection changed during connection');
    }
  });
  const connection = useMutation({
    mutationKey,
    retry: false,
    mutationFn: async (attempt: Attempt) => {
      assertSelected(attempt);
      await attempt.owner.connectHost(attempt.hostId, { verify: true });
      assertSelected(attempt);
    },
  }, queryClient);
  const selectHost = useEvent((nextHostId: string) => {
    if (!open) return;
    if (nextHostId) {
      const host = registry?.getHost(nextHostId);
      if (!registry || !host || host.available === false || host.state === 'unauthorized' || host.state === 'incompatible') return;
      if (intent.current?.hostId === nextHostId && intent.current.owner === registry
        && (!connection.isError || connection.variables !== intent.current)) return;
      const attempt = { owner: registry, hostId: nextHostId };
      intent.current = attempt;
      setHostId(nextHostId);
      connection.mutate(attempt);
      return;
    }
    intent.current = null;
    setHostId('');
    connection.reset();
  });
  const changeOpen = useEvent((next: boolean) => {
    if (!next) {
      connection.reset();
      intent.current = null;
      setHostId('');
    }
    onOpenChange(next);
  });
  const currentAttempt = connection.variables === intent.current && intent.current?.owner === registry;
  return { hostId: intent.current?.owner === registry ? hostId : '', selectHost, changeOpen, ready: currentAttempt && connection.isSuccess,
    pending: currentAttempt && connection.isPending, error: currentAttempt ? connection.error : null };
}
