import { create } from 'zustand';
import { isVSCodeRuntime } from '@/lib/desktop';
import { getRuntimeGeneration, getRuntimeTransportIdentity, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

type ImportRequest = {
    directory: string | null;
    isCurrent: () => boolean;
    close: () => void;
};

export const useNewChatHistoryImport = create<{ request: ImportRequest | null }>()(() => ({ request: null }));

/** Request the history import dialog after opening the current local New Chat draft. */
export function openNewChatHistoryImport(): boolean {
    const { currentSessionId, newSessionDraft: draft } = useSessionUIStore.getState();
    if (currentSessionId || !draft?.open || !draft.draftID || draft.parentID || draft.pendingWorktreeRequestId
        || draft.draftSubmitting || draft.draftEstablishing || useSessionNavigationStore.getState().remoteSession
        || isVSCodeRuntime()) return false;

    const previous = useNewChatHistoryImport.getState().request;
    if (previous?.isCurrent()) return true;
    previous?.close();

    const directory = draft.directoryOverride;
    const transport = getRuntimeTransportIdentity();
    const generation = getRuntimeGeneration();
    const isCurrent = () => {
        const { currentSessionId, newSessionDraft } = useSessionUIStore.getState();
        return useNewChatHistoryImport.getState().request === request
            && !currentSessionId && newSessionDraft?.open && newSessionDraft.draftID === draft.draftID
            && newSessionDraft.directoryOverride === directory && !newSessionDraft.parentID
            && !newSessionDraft.pendingWorktreeRequestId && !newSessionDraft.draftSubmitting && !newSessionDraft.draftEstablishing
            && !useSessionNavigationStore.getState().remoteSession
            && getRuntimeGeneration() === generation && getRuntimeTransportIdentity() === transport;
    };
    const close = () => {
        unsubscribeSession();
        unsubscribeRemote();
        unsubscribeRuntime();
        if (useNewChatHistoryImport.getState().request === request) {
            useNewChatHistoryImport.setState({ request: null });
        }
    };
    const onScopeChange = () => { if (!isCurrent()) close(); };
    const request = { directory, isCurrent, close };
    const unsubscribeSession = useSessionUIStore.subscribe(onScopeChange);
    const unsubscribeRemote = useSessionNavigationStore.subscribe(onScopeChange);
    const unsubscribeRuntime = subscribeRuntimeEndpointChanged(onScopeChange);
    useNewChatHistoryImport.setState({ request });
    return true;
}
