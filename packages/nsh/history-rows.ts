import type { Message } from './model';
import { nativeBodyRows, type NativeBodyRow } from './transcript-body-model';

/** One bounded projection per mounted Chat. Keys survive older-run enrichment. */
export function createNativeHistoryRows(assistantID?: string, sessionDirectory?: string) {
  let source: readonly Message[] | undefined, chronological: NativeBodyRow[] = [], directories: readonly string[] = [], changesEnabled: boolean | undefined;
  return (messages: readonly Message[], workspaceDirectories: readonly string[] = [], showChanges = true): NativeBodyRow[] => {
    const sameDirs = directories.length === workspaceDirectories.length && directories.every((p, i) => p === workspaceDirectories[i]);
    if (source === messages && sameDirs && changesEnabled === showChanges) return chronological;
    const added = source ? messages.length - source.length : -1;
    const retainSettledChanges = !!sessionDirectory && showChanges && changesEnabled === true && !!source?.length && sameDirs && added >= 0 && source.every((m, i) => m === messages[added + i]);
    const next = nativeBodyRows(messages, chronological, assistantID, sessionDirectory && showChanges ? { sessionDirectory, workspaceDirectories, retainSettledChanges } : undefined);
    source = messages; directories = workspaceDirectories; changesEnabled = showChanges;
    return chronological = next;
  };
}
