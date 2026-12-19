import { cleanup, effect, Keyboard, signal, untracked, View, Text } from 'nsh';
import { Button } from 'nsh/base';
import { DirectResourcePreview } from './direct-resource-preview';
import { NavPage } from './navigation-page';
import { LinkedMediaPreview, ResourcePreview, ResourcesBrowser, type ResourcesBrowserProps } from './resources';
import { directResourcePreviewKind } from './resources-model';
import type { NativeMediaSource } from './attachment-presentation';
import type { RuntimeScope } from './runtime-scope';
import { createResourceRouteExit, type ResourceRetirementOwner, type ResourceConnectionExit } from './resource-retirement';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';

type ResourceRouteProps = ResourcesBrowserProps & { title: string; onClose(): void; connectionExit?: (owner: ResourceConnectionExit) => () => void };
type SessionResourceSheetProps = Omit<ResourceRouteProps, 'title'> & { targetLine?: number; onError?: (message: string) => void } & ({ media?: undefined } | { media: NativeMediaSource; expectedHost: RuntimeScope });

function attachRouteExit(connectionExit: ResourceRouteProps['connectionExit'], input: Parameters<typeof createResourceRouteExit>[0]) {
  const exit = createResourceRouteExit(input), unregister = connectionExit?.(exit);
  cleanup(() => { exit.detachDisplay(); unregister?.(); });
  return exit;
}

/** The page, not a child cleanup, owns permission to pop the native route. */
export const ResourceFilesPage = (props: ResourceRouteProps) => <ResourceRoutePage {...props}>{(attach, back) => <ResourcesBrowser {...props} retirementOwner={attach} onClose={back} />}</ResourceRoutePage>;
export const ResourcePreviewPage = (props: ResourceRouteProps & { path: string; targetLine?: number }) => <ResourceRoutePage {...props}>{attach => <ResourcePreview {...props} retirementOwner={attach} onClose={undefined} />}</ResourceRoutePage>;

export function SessionResourceSheet(props: SessionResourceSheetProps) {
  const direct = props.media ? 'media' : props.path ? directResourcePreviewKind(props.path) : null, fallback = signal(false);
  return direct ? <If when={!fallback()} else={<SessionResourceSheetModal {...props} />}><SessionDirectResource {...props} onFallback={() => fallback.set(true)} /></If> : <SessionResourceSheetModal {...props} />;
}

function SessionDirectResource(props: SessionResourceSheetProps & { onFallback: () => void }) {
  let finished = false;
  const finish = () => { if (!finished) { finished = true; props.onClose(); } };
  const exit = attachRouteExit(props.connectionExit, { current: () => !finished, changed: () => {}, pop: finish });
  Keyboard.dismiss();
  const source = props.media ? { kind: 'media' as const, media: props.media } : { kind: 'file' as const, directory: props.directory, path: props.path!, remote: props.remote };
  return <DirectResourcePreview {...source} expectedHost={props.expectedHost} active={props.active} retirementOwner={exit.attach} onClose={finish} onFallback={props.onFallback} onError={props.onError} />;
}

function SessionResourceSheetModal(props: SessionResourceSheetProps) {
  const open = signal(true), retryOnly = signal(false), state = signal({ pending: false, error: '' });
  let dismissed = false, retired = false, finished = false, nextPath: string | undefined;
  const finish = () => { if (!dismissed || !retired || finished) return; finished = true; const next = props.onOpen; props.onClose(); if (nextPath) next?.(nextPath); };
  const exit = attachRouteExit(props.connectionExit, { current: () => !finished, changed: v => state.set(v), pop: () => { retired = true; open.set(false); finish(); } });
  Keyboard.dismiss();
  const back = () => { if (!retired) void exit.back().catch(() => { if (dismissed && !finished) { dismissed = false; retryOnly.set(true); open.set(true); } }); };
  effect(() => { if (props.active === false) untracked(back); });
  return <NativeSheet testID="session-resource-sheet" open={open()} detents={[0.98]} viewportDetents wideSize="expanded" closeOnSwipe popupClass="bg-background rounded-t-3xl" backdropClass="bg-background/50"
    onOpenChange={e => { if (!e.open) back(); }} onClose={() => { dismissed = true; open.set(false); back(); finish(); }}>
    <If when={!retryOnly()}>{props.media
      ? <LinkedMediaPreview media={props.media} expectedHost={props.expectedHost} resumableHost={props.resumableHost} active={props.active} sheetClose={back} retirementOwner={exit.attach} />
      : props.path ? <ResourcePreview {...props} path={props.path} sheetClose={back} retirementOwner={exit.attach} onClose={undefined} onOpen={p => { if (!state().pending && p !== props.path) { nextPath = p; back(); } }} />
        : <ResourcesBrowser {...props} sheetClose={back} retirementOwner={exit.attach} onClose={undefined} onOpen={undefined} />}</If>
    <If when={!!state().error}><Button testID="resource-route-retire-retry" disabled={state().pending} onPress={back}><Text>{t('contextPanel.preview.actions.retry')}</Text></Button></If>
  </NativeSheet>;
}

function ResourceRoutePage(props: ResourceRouteProps & { children: (attach: (owner: ResourceRetirementOwner) => void, back: () => void) => ReturnType<typeof View> }) {
  const state = signal({ pending: false, error: '' }), exit = attachRouteExit(props.connectionExit, { current: () => props.active !== false, pop: props.onClose, changed: v => state.set(v) });
  const back = () => { void exit.back().catch(() => {}); }, body = props.children(o => exit.attach(o), back);
  return <NavPage title={props.title} headerBackTitle="" popOnBack={false} popOnSwipe={false} onBackPress={back} class="flex-1 bg-background">
    {body}
    <If when={!!state().error}><View class="gap-2 p-4"><Text class="text-destructive">{t('mobile.files.error.readUnavailable')}</Text><Button testID="resource-route-retire-retry" disabled={state().pending} onPress={back}><Text>{t('contextPanel.preview.actions.retry')}</Text></Button></View></If>
  </NavPage>;
}
