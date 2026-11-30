import type { Message } from './model';
import { nativeBodyRows, type NativeBodyRow } from './transcript-body-model';

/** One bounded projection per mounted Chat. Keys survive older-run enrichment. */
export function createNativeHistoryRows(assistantID?: string, sessionDirectory?: string) {
  let source: readonly Message[] | undefined, chronological: NativeBodyRow[] = [], displayed: NativeBodyRow[] = [];
  let directories: readonly string[] = [];
  let changesEnabled: boolean | undefined;
  return (messages: readonly Message[], workspaceDirectories: readonly string[] = [], showChanges = true): NativeBodyRow[] => {
    const sameDirectories = directories.length === workspaceDirectories.length && directories.every((path, index) => path === workspaceDirectories[index]);
    if (source === messages && sameDirectories && changesEnabled === showChanges) return displayed;
    const added = source ? messages.length - source.length : -1;
    const retainSettledChanges = !!sessionDirectory && showChanges && changesEnabled === true && !!source?.length && sameDirectories && added >= 0
      && source.every((message, index) => message === messages[added + index]);
    const next = nativeBodyRows(messages, chronological, assistantID, sessionDirectory && showChanges ? { sessionDirectory, workspaceDirectories, retainSettledChanges } : undefined);
    source = messages;
    directories = workspaceDirectories;
    changesEnabled = showChanges;
    if (next !== chronological) { chronological = next; displayed = next.slice().reverse(); }
    return displayed;
  };
}
