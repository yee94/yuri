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

/** The page, not a child cleanup, owns permission to pop the native route. */
export function ResourceFilesPage(props: ResourceRouteProps) {
  return <ResourceRoutePage {...props}>{(attach, back) => <ResourcesBrowser {...props} retirementOwner={attach} onClose={back} />}</ResourceRoutePage>;
}

export function ResourcePreviewPage(props: ResourceRouteProps & { path: string; targetLine?: number }) {
  return <ResourceRoutePage {...props}>{attach => <ResourcePreview {...props} retirementOwner={attach} onClose={undefined} />}</ResourceRoutePage>;
}

type SessionResourceSheetProps = Omit<ResourceRouteProps, 'title'> & { targetLine?: number; onError?: (message: string) => void } & (
  { media?: undefined } | { media: NativeMediaSource; expectedHost: RuntimeScope }
);

export function SessionResourceSheet(props: SessionResourceSheetProps) {
  const direct = props.media ? 'media' : props.path ? directResourcePreviewKind(props.path) : null;
  const fallback = signal(false);
  if (!direct) return <SessionResourceSheetModal {...props} />;
  return (
    <If when={!fallback()} else={<SessionResourceSheetModal {...props} />}>
      <SessionDirectResource {...props} onFallback={() => fallback.set(true)} />
    </If>
  );
}

function SessionDirectResource(props: SessionResourceSheetProps & { onFallback: () => void }) {
  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    props.onClose();
  }
  const exit = createResourceRouteExit({ current: () => !finished, changed: () => {}, pop: finish });
  cleanup(exit.detachDisplay);
  const unregister = props.connectionExit?.(exit);
  if (unregister) cleanup(unregister);
  Keyboard.dismiss();
  if (props.media) {
    return (
      <DirectResourcePreview
        kind="media"
        media={props.media}
        expectedHost={props.expectedHost}
        active={props.active}
        retirementOwner={exit.attach}
        onClose={finish}
        onFallback={props.onFallback}
        onError={props.onError}
      />
    );
  }
  return (
    <DirectResourcePreview
      kind="file"
      directory={props.directory}
      path={props.path!}
      remote={props.remote}
      expectedHost={props.expectedHost}
      active={props.active}
      retirementOwner={exit.attach}
      onClose={finish}
      onFallback={props.onFallback}
      onError={props.onError}
    />
  );
}

function SessionResourceSheetModal(props: SessionResourceSheetProps) {
  const open = signal(true), retryOnly = signal(false), state = signal({ pending: false, error: '' });
  let dismissed = false, retired = false, finished = false;
  let nextPath: string | undefined;
  function finish() {
    if (!dismissed || !retired || finished) return;
    finished = true;
    const next = props.onOpen;
    props.onClose();
    if (nextPath) next?.(nextPath);
  }
  const exit = createResourceRouteExit({ current: () => !finished, changed: value => state.set(value), pop: () => {
    retired = true;
    open.set(false);
    finish();
  } });
  cleanup(exit.detachDisplay);
  const unregister = props.connectionExit?.(exit);
  if (unregister) cleanup(unregister);
  Keyboard.dismiss();
  const back = () => {
    if (retired) return;
    void exit.back().catch(() => {
      if (dismissed && !finished) { dismissed = false; retryOnly.set(true); open.set(true); }
    });
  };
  effect(() => { if (props.active === false) untracked(back); });
  return <NativeSheet testID="session-resource-sheet" open={open()} detents={[.98]} viewportDetents closeOnSwipe
    popupClass="bg-background rounded-t-3xl" backdropClass="bg-background/50"
    onOpenChange={event => { if (!event.open) back(); }} onClose={() => { dismissed = true; open.set(false); back(); finish(); }}>
    <If when={!retryOnly()}>{props.media
      ? <LinkedMediaPreview media={props.media} expectedHost={props.expectedHost} resumableHost={props.resumableHost} active={props.active} sheetClose={back} retirementOwner={exit.attach} />
      : props.path
      ? <ResourcePreview {...props} path={props.path} sheetClose={back} retirementOwner={exit.attach} onClose={undefined}
        onOpen={path => { if (!state().pending && path !== props.path) { nextPath = path; back(); } }} />
      : <ResourcesBrowser {...props} sheetClose={back} retirementOwner={exit.attach} onClose={undefined} onOpen={undefined} />}</If>
    <If when={!!state().error}><Button testID="resource-route-retire-retry" disabled={state().pending} onPress={back}><Text>{t('contextPanel.preview.actions.retry')}</Text></Button></If>
  </NativeSheet>;
}

function ResourceRoutePage(props: ResourceRouteProps & { children: (attach: (owner: ResourceRetirementOwner) => void, back: () => void) => ReturnType<typeof View> }) {
  const state = signal({ pending: false, error: '' });
  const exit = createResourceRouteExit({ current: () => props.active !== false, pop: props.onClose, changed: value => state.set(value) });
  cleanup(exit.detachDisplay);
  const back = () => { void exit.back().catch(() => {}); };
  const body = props.children(owner => exit.attach(owner), back);
  const unregister = props.connectionExit?.(exit);
  if (unregister) cleanup(unregister);
  return <NavPage title={props.title} headerBackTitle="" popOnBack={false} popOnSwipe={false} onBackPress={back} class="flex-1 bg-background">
    {body}
    <If when={!!state().error}><View class="gap-2 p-4"><Text class="text-destructive">{t('mobile.files.error.readUnavailable')}</Text><Button testID="resource-route-retire-retry" disabled={state().pending} onPress={back}><Text>{t('contextPanel.preview.actions.retry')}</Text></Button></View></If>
  </NavPage>;
}
