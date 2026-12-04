import { effect, signal, untracked } from 'nsh';
import { createNavStack, NavStack } from 'nsh/base';
import { NativeSheet } from './native-sheet';
import { t } from './i18n';
import { ProjectDirectoryPage } from './projects-directory';
import { SettingsEditorSheetHeader } from './settings-controls';
import type { Project } from './model';
import type { RemoteProjectDraftTarget } from './projects-remote-catalog';

/** The add-project page in its own system sheet; an added project is delivered after the sheet has really closed. */
export function ProjectDirectorySheet(props: {
  active: () => boolean;
  onAdded: (project: Project) => void;
  onRemoteAdded: (draft: RemoteProjectDraftTarget) => void;
  onClosed: () => void;
}) {
  const open = signal(true), pending = signal(false);
  let afterClose: (() => void) | undefined;
  const close = (next?: () => void) => { if (!open()) return; afterClose = next; open.set(false); };
  const dismiss = () => { if (!pending()) close(); };
  effect(() => { if (!props.active()) untracked(() => { afterClose = undefined; open.set(false); }); });
  const navigation = createNavStack([{}]);
  return <NativeSheet testID="project-directory-sheet" open={open()} detents={[.98]} viewportDetents
    closeOnSwipe={!pending()} closeOnBackdropPress={!pending()} closeOnEscape={!pending()}
    onOpenChange={event => { if (!event.open) dismiss(); }}
    onClose={() => { const next = afterClose; afterClose = undefined; props.onClosed(); next?.(); }} popupClass="bg-background">
    <SettingsEditorSheetHeader title={t('directoryExplorerDialog.title')} closeTestID="project-directory-close" closeDisabled={pending()} onClose={dismiss} />
    <NavStack state={navigation} class="flex-1">{() => <ProjectDirectoryPage headerVisible={false} onPendingChange={value => pending.set(value)}
      onAdded={(project, options) => { if (options.openDraft) close(() => props.onAdded(project)); }}
      onRemoteAdded={(draft, options) => { if (options.openDraft) close(() => props.onRemoteAdded(draft)); }} />}</NavStack>
  </NativeSheet>;
}
