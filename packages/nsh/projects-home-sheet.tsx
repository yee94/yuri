import { effect, signal, Text, untracked, View } from 'nsh';
import { Button, createNavStack, NavStack } from 'nsh/base';
import { NativeSheet } from './native-sheet';
import { Icon } from './Icon';
import { t } from './i18n';
import { ProjectDetail, type ProjectsNavigation } from './projects';
import { ProjectDirectoryPage } from './projects-directory';
import { SettingsProjects, type ProjectSettingsNavigation } from './settings-projects';
import { app, epoch } from './state';
import type { Project } from './model';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { createSettingsHeader, SettingsEditorSheetHeader } from './settings-controls';
import type { RemoteProjectDraftTarget } from './projects-remote-catalog';

export type ProjectHomeSheetIntent = { kind: 'edit' | 'worktrees' | 'new-worktree'; project: Project } | { kind: 'directory' };

/** A single system presentation owns homepage options; the main NavStack never moves. */
export function ProjectsHomeSheet(props: {
  intent: ProjectHomeSheetIntent; active?: boolean; onReplace: (intent: ProjectHomeSheetIntent) => void; onClosed: () => void;
  navigation: ProjectsNavigation; onNewRemoteSession?: (draft: RemoteProjectDraftTarget) => void;
}) {
  const titleKeys = { edit: 'projectEditDialog.title', directory: 'directoryExplorerDialog.title', 'new-worktree': 'session.newWorktree.title', worktrees: 'mobile.projectEdit.worktreesTitle' } as const;
  const open = signal(true), guard = signal<ProjectSettingsNavigation>({ blocked: false, back: () => {} }), header = createSettingsHeader(), gen = epoch(), hostID = app.connection()?.id;
  const current = () => props.active !== false && gen === epoch() && hostID === app.connection()?.id;
  let afterClose: (() => void) | undefined;
  effect(() => { if (!current()) untracked(() => { afterClose = undefined; open.set(false); }); });
  const close = (next?: () => void) => { if (open()) { afterClose = current() ? next : undefined; open.set(false); } };
  const requestClose = () => guard().blocked ? guard().back() : close();
  const replace = (intent: ProjectHomeSheetIntent) => { if (current() && open() && !guard().blocked) { guard.set({ blocked: false, back: () => {} }); props.onReplace(intent); } };
  const isNew = () => props.intent.kind === 'new-worktree', isDirectory = () => props.intent.kind === 'directory', title = () => t(titleKeys[props.intent.kind]), s = () => nativeDensity().scale;
  return <NativeSheet testID="projects-home-options-sheet" open={open()} detents={isNew() ? [.72, .98] : isDirectory() ? [.92] : [.98]} viewportDetents={isNew() || isDirectory()} popupStyle={isNew() ? { paddingTop: 32 * s() } : undefined}
    closeOnSwipe={!guard().blocked} closeOnBackdropPress={!guard().blocked} closeOnEscape={!guard().blocked}
    onOpenChange={e => { if (!e.open && !guard().blocked) close(); }} onClose={() => { const next = afterClose; afterClose = undefined; props.onClosed(); if (current()) next?.(); }} popupClass="bg-background">
    <If when={props.intent.kind === 'edit' || props.intent.kind === 'directory'} else={() => <View class="flex-row items-center" style={isNew() ? { paddingHorizontal: 16 * s(), paddingBottom: 8 * s(), minHeight: 40, gap: 8 * s() } : { paddingHorizontal: 20 * s(), paddingBottom: 12 * s(), gap: 12 * s() }}>
      <Text class={`flex-1 font-semibold text-foreground ${isNew() ? '' : 'text-lg'}`} style={isNew() ? { ...nativeChatTextStyle('uiLabel'), lineHeight: (nativeChatTextStyle('uiLabel').fontSize ?? 13) * 1.5 } : undefined}>{title()}</Text>
      <Button testID="projects-home-options-close" class="items-center justify-center" style={{ minHeight: isNew() ? 36 : 44, minWidth: isNew() ? 36 : 44 }} accessibilityLabel={t('mobile.surface.closeAria')} onPress={requestClose}><Icon name="close" size={20} /></Button>
    </View>}><SettingsEditorSheetHeader title={title()} closeTestID="projects-home-options-close" closeDisabled={guard().blocked} onClose={requestClose} actions={props.intent.kind === 'edit' ? header.render() : undefined} /></If>
    <Each of={[props.intent]}>{intent => {
      const target = intent(), nav = createNavStack([target]), onNav = (v: ProjectSettingsNavigation) => { if (props.intent === target && current()) guard.set(v); };
      if (target.kind === 'edit') return <SettingsProjects page="projects" entity={target.project.id} directory={target.project.path} registerHeader={header.register} onNavigation={onNav} onBack={() => close()} onOpen={() => {}} onConnect={() => {}} />;
      return <NavStack state={nav} class="flex-1">{() => target.kind === 'directory'
        ? <ProjectDirectoryPage headerVisible={false} onPendingChange={blocked => onNav({ blocked, back: () => {} })}
          onRemoteAdded={props.onNewRemoteSession ? (draft, opts) => { if (opts.openDraft && props.intent === target && current()) close(() => props.onNewRemoteSession?.(draft)); } : undefined}
          onAdded={(project, opts) => { if (opts.openDraft && props.intent === target && current()) close(() => props.navigation.onNewSession?.(project)); }} />
        : <ProjectDetail {...props.navigation} project={target.project} initialCreateWorktree={target.kind === 'new-worktree'} sheet onSheetClose={() => close()} onPendingChange={blocked => onNav({ blocked, back: () => {} })}
          onEditProject={project => replace({ kind: 'edit', project })} onOpenChat={v => close(() => props.navigation.onOpenChat(v))}
          onOpenFiles={dir => close(() => props.navigation.onOpenFiles(dir))} onOpenChanges={dir => close(() => props.navigation.onOpenChanges(dir))}
          onNewSession={project => close(() => props.navigation.onNewSession?.(project))} onWorktreeCreated={(p, dir) => close(() => props.navigation.onWorktreeCreated?.(p, dir))} />}</NavStack>;
    }}</Each>
  </NativeSheet>;
}
