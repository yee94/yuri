import { createContext, useContext } from 'react';
import type { AntigravitySnapshot } from '@/lib/antigravity/api';
import type { PermissionRequest } from '@/types/permission';
import type { useAntigravityDraft } from './useAntigravityDraft';

export const AntigravityTranscriptContext = createContext<{
    session: AntigravitySnapshot['session'] | undefined;
    permissions: PermissionRequest[];
} | null>(null);
export const AntigravityComposerContext = createContext<ReturnType<typeof useAntigravityDraft> | null>(null);

export const useAntigravityTranscript = () => useContext(AntigravityTranscriptContext);
export const useAntigravityComposer = () => useContext(AntigravityComposerContext);
