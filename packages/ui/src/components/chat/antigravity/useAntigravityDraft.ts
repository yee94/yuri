import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useEvent } from '@reactuses/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { resolveEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { getAntigravityDraftId } from '@/lib/antigravity/draft';
import {
  antigravityCapabilityOptions, antigravityModelsOptions, antigravityNeedsSignIn, antigravitySessionOptions,
  cancelAntigravityPrompt, createAntigravitySession, isCurrentAntigravityScope, selectAntigravityModel,
  sendAntigravityPrompt, sendAntigravityShell, type AntigravityScope, type AntigravitySnapshot,
} from '@/lib/antigravity/api';
import { getRuntimeGeneration, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { getSessionSwitchIntent, subscribeSessionSwitchIntent } from '@/lib/sessionSwitchIntent';
import { createUuid } from '@/lib/uuid';
import { isBlankWorkspace } from '@/lib/workspacePaths';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { refreshTranscriptFromAuthority } from '@/sync/transcript-repository-runtime';
import type { ModelControlsCatalog } from '../ModelControls';

type DraftOwner = { scope: AntigravityScope; draftId: string; projectId: string };
type DraftSelection = { owner: DraftOwner; intent: ReturnType<typeof getSessionSwitchIntent>; modelId?: string };
type ErrorKey = 'chat.antigravity.createFailed' | 'chat.antigravity.sendFailed' | 'chat.antigravity.signIn' | 'chat.antigravity.unavailable';

const EMPTY_COMMANDS: NonNullable<AntigravitySnapshot['commands']> = [];

export function useAntigravityDraft({ enabled, directory, transport, sessionId = null, phase, models: sessionModels, commands = EMPTY_COMMANDS, active = true }: {
  enabled: boolean; directory: string | null | undefined; transport: string;
  sessionId?: string | null; phase?: AntigravitySnapshot['phase']; models?: AntigravitySnapshot['models'];
  commands?: AntigravitySnapshot['commands']; active?: boolean;
}) {
  const client = useQueryClient();
  const generation = useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeGeneration, getRuntimeGeneration);
  const scope = useMemo<AntigravityScope>(() => [transport, generation], [transport, generation]);
  const draftId = useSessionUIStore((state) => enabled ? getAntigravityDraftId(state.newSessionDraft) : null);
  const selectedProjectId = useSessionUIStore((state) => draftId ? state.newSessionDraft.selectedProjectId : null);
  const localProjectId = useProjectsStore((state) => {
    if (!draftId) return null;
    const project = state.projects.find((item) => item.id === (selectedProjectId ?? state.activeProjectId));
    return project && !project.hostId && !isBlankWorkspace(project) ? project.id : null;
  });
  const owner = useMemo<DraftOwner | null>(() => draftId && localProjectId
    ? { scope, draftId, projectId: localProjectId } : null, [scope, draftId, localProjectId]);
  const queryEnabled = Boolean(owner && directory);
  const capabilityOptions = useMemo(() => ({ ...antigravityCapabilityOptions(scope), enabled: queryEnabled }), [scope, queryEnabled]);
  const capability = useQuery(capabilityOptions);
  const available = Boolean(owner && directory && capability.data?.available);
  const [pick, setPick] = useState<DraftSelection | null>(null);
  const draftPick = pick && pick.owner === owner && pick.intent === getSessionSwitchIntent() ? pick : null;
  const selected = Boolean(sessionId || draftPick);
  const discovery = useQuery({ ...antigravityModelsOptions(scope, directory ?? ''),
    enabled: Boolean(active && selected && directory && !sessionModels && (!sessionId || phase)),
    subscribed: Boolean(active && selected),
  });
  const models = sessionModels ?? discovery.data?.catalog;
  const modelId = draftPick?.modelId ?? models?.currentModelId ?? undefined;
  const catalog = useMemo(() => ({
    providers: models ? [{ id: 'antigravity', name: 'Antigravity', models: models.models }] : [],
    modelsReady: Boolean(models), variants: [], variantsReady: true,
  } satisfies Pick<ModelControlsCatalog, 'providers' | 'modelsReady' | 'variants' | 'variantsReady'>), [models]);
  const operation = useRef<AbortController | null>(null);
  const sendingMessage = useRef<{ sessionId: string; text: string; shell: boolean; id: string } | null>(null);
  const changingModel = useRef(false);
  const pending = useRef<(DraftSelection & {
    directory: string;
    session: Awaited<ReturnType<typeof createAntigravitySession>>;
    message: { id: string; text: string; shell: boolean } | null;
  }) | null>(null);

  useLayoutEffect(() => () => operation.current?.abort(), [owner, directory, sessionId]);

  const select = useEvent((next: boolean) => {
    if (!operation.current && (!next || available)) {
      setPick(next && owner ? draftPick ?? { owner, intent: getSessionSwitchIntent() } : null);
    }
  });

  const selectModel = useEvent(async (next: string) => {
    if (!models?.models.some((model) => model.id === next) || !selected || operation.current || changingModel.current) return;
    const receipt = pending.current;
    const pendingSessionId = draftPick && receipt?.owner === draftPick.owner && receipt.intent === draftPick.intent
      && receipt.directory === directory ? receipt.session.id : null;
    const targetId = sessionId ?? pendingSessionId;
    if (!targetId) {
      if (draftPick) setPick({ ...draftPick, modelId: next });
      return;
    }
    changingModel.current = true;
    try {
      const confirmed = await selectAntigravityModel(scope, targetId, next);
      const queryKey = antigravitySessionOptions(scope, targetId).queryKey;
      await client.cancelQueries({ queryKey, exact: true });
      if (!isCurrentAntigravityScope(scope)) return;
      client.setQueryData(queryKey, (previous) => previous ? { ...previous, models: confirmed } : previous);
      if (draftPick) setPick((current) => current === draftPick ? { ...draftPick, modelId: next } : current);
      if (sessionId && directory) void refreshTranscriptFromAuthority(directory, sessionId, { background: true }).catch(() => {});
    } finally {
      changingModel.current = false;
    }
  });

  const stop = useEvent(async () => {
    if (!sessionId) return;
    await cancelAntigravityPrompt(scope, sessionId);
  });

  const submit = useEvent(async ({ text, shell, onAccepted }: {
    text: string; shell: boolean; onAccepted: () => void;
  }): Promise<ErrorKey | null> => {
    if (!selected || !directory) return 'chat.antigravity.unavailable';
    if (operation.current || changingModel.current) return null;
    const intent = getSessionSwitchIntent();
    const controller = new AbortController();
    if (sessionId) {
      if (!phase || phase === 'running' || phase === 'stopping') return null;
      const current = () => !controller.signal.aborted && isCurrentAntigravityScope(scope) && getSessionSwitchIntent() === intent;
      operation.current = controller;
      const unsubscribe = subscribeSessionSwitchIntent(() => controller.abort());
      try {
        if (!shell && text.trim() === '/new') {
          const created = await createAntigravitySession(scope, directory, controller.signal, modelId);
          if (current()) {
            onAccepted();
            useSessionUIStore.getState().setCurrentSession(created.id, created.directory, { skipMessageFetch: true });
          }
          return null;
        }
        const previous = sendingMessage.current;
        const message = previous?.sessionId === sessionId && previous.text === text && previous.shell === shell
          ? previous : { sessionId, id: createUuid(), text, shell };
        sendingMessage.current = message;
        const send = shell ? sendAntigravityShell : sendAntigravityPrompt;
        await send(scope, sessionId, message.id, text, controller.signal);
        sendingMessage.current = null;
        if (current()) onAccepted();
        if (current()) void refreshTranscriptFromAuthority(directory, sessionId, { background: true }).catch(() => {});
        return null;
      } catch (error) {
        if (!current()) return null;
        return antigravityNeedsSignIn(error) ? 'chat.antigravity.signIn' : 'chat.antigravity.sendFailed';
      } finally {
        unsubscribe();
        operation.current = null;
      }
    }
    if (!owner) return 'chat.antigravity.unavailable';
    const current = () => {
      const state = useSessionUIStore.getState();
      const projectId = state.newSessionDraft.selectedProjectId ?? useProjectsStore.getState().activeProjectId;
      return !controller.signal.aborted && isCurrentAntigravityScope(owner.scope) && getSessionSwitchIntent() === intent
        && !state.currentSessionId && !useSessionNavigationStore.getState().remoteSession
        && getAntigravityDraftId(state.newSessionDraft) === owner.draftId && projectId === owner.projectId
        && resolveEffectiveDirectory() === directory;
    };
    if (!current()) return null;
    operation.current = controller;
    const stopWatchingIntent = subscribeSessionSwitchIntent(() => controller.abort());
    let receipt = pending.current?.owner === owner && pending.current.intent === intent && pending.current.directory === directory
      ? pending.current : null;
    try {
      if (!receipt) {
        const session = await createAntigravitySession(owner.scope, directory, controller.signal, modelId);
        if (!current()) return null;
        receipt = { owner, intent, directory, session, message: null };
        pending.current = receipt;
      }
      if (shell || text.trim() !== '/new') {
        const message = receipt.message?.text === text && receipt.message.shell === shell
          ? receipt.message : { id: createUuid(), text, shell };
        receipt.message = message;
        const send = shell ? sendAntigravityShell : sendAntigravityPrompt;
        await send(owner.scope, receipt.session.id, message.id, text, controller.signal);
      }
      if (current()) {
        pending.current = null;
        onAccepted();
        useSessionUIStore.getState().setCurrentSession(receipt.session.id, receipt.session.directory, { skipMessageFetch: true });
      }
      return null;
    } catch (error) {
      if (!current()) return null;
      if (antigravityNeedsSignIn(error)) return 'chat.antigravity.signIn';
      return receipt ? 'chat.antigravity.sendFailed' : 'chat.antigravity.createFailed';
    } finally {
      stopWatchingIntent();
      operation.current = null;
    }
  });

  const busy = phase === 'running' || phase === 'stopping';
  const canAbort = phase === 'running';
  const modelError = discovery.error;
  return useMemo(() => ({ available, selected, fixed: Boolean(sessionId), busy, canAbort, commands,
    select, submit, selectModel, stop, modelId, catalog, modelError,
  }), [available, selected, sessionId, busy, canAbort, commands, select, submit, selectModel, stop, modelId, catalog, modelError]);
}
