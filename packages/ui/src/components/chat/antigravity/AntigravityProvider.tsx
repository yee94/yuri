import React from 'react';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { isVSCodeRuntime } from '@/lib/desktop';
import { getRuntimeTransportIdentity, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useSyncDirectory } from '@/sync/sync-context';
import { useAntigravitySession } from '@/lib/antigravity/useAntigravitySession';
import { projectAntigravityPermissions } from '@/lib/antigravity/transcript';
import { isAntigravitySessionId } from '@/lib/antigravity/identity';
import { SessionSurfaceContext, useSessionSurface } from '../SessionSurfaceContext';
import { useAntigravityDraft } from './useAntigravityDraft';
import { AntigravityComposerContext, AntigravityTranscriptContext } from './antigravityContext';

export function AntigravityProvider({ sessionId, directory, active, readOnly, children }: React.PropsWithChildren<{
    sessionId: string | null;
    directory: string | null;
    active: boolean;
    readOnly: boolean;
}>) {
    const sessionID = isAntigravitySessionId(sessionId) ? sessionId : null;
    const surface = useSessionSurface();
    const syncDirectory = useSyncDirectory();
    const draftDirectory = useEffectiveDirectory();
    const fallbackDirectory = useDirectoryStore((state) => sessionID ? null : state.currentDirectory);
    const transport = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeTransportIdentity, getRuntimeTransportIdentity);
    const effectiveDirectory = sessionID ? directory ?? syncDirectory : draftDirectory ?? fallbackDirectory;
    const snapshot = useAntigravitySession(sessionID, effectiveDirectory ?? undefined, active).data;
    const composer = useAntigravityDraft({
        enabled: active && !readOnly && !sessionId && surface.kind === 'primary' && !isVSCodeRuntime(),
        directory: effectiveDirectory, transport, sessionId: sessionID,
        phase: snapshot?.phase, models: snapshot?.models, commands: snapshot?.commands, active: active && !readOnly,
    });
    const permissions = React.useMemo(() => projectAntigravityPermissions(active && !readOnly ? snapshot : undefined),
        [active, readOnly, snapshot]);
    const transcript = React.useMemo(() => ({ session: snapshot?.session, permissions }), [snapshot?.session, permissions]);
    const modelCatalog = composer.catalog.providers;
    const sessionSurface = React.useMemo(() => sessionID ? {
        ...surface,
        sessionId: sessionID,
        directory: effectiveDirectory ?? null,
        modelCatalog,
        capabilities: { ...surface.capabilities, forkSession: false, mutateSession: false, navigateNestedSession: false, textSelectionActions: false, externalMarkdownContent: false },
    } : surface, [effectiveDirectory, modelCatalog, sessionID, surface]);
    return (
        <SessionSurfaceContext.Provider value={sessionSurface}>
            <AntigravityTranscriptContext.Provider value={sessionID ? transcript : null}>
                <AntigravityComposerContext.Provider value={composer}>{children}</AntigravityComposerContext.Provider>
            </AntigravityTranscriptContext.Provider>
        </SessionSurfaceContext.Provider>
    );
}
