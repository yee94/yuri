export type ResourceHtmlMode = 'source' | 'preview';
export type ResourceHtmlPresentation = 'inline' | 'fullScreen';
export type ResourceHtmlGui = 'preparing' | 'matched' | 'failed' | 'unmatched' | 'bypassed';
/** Captured Host/authorization + directory/path identity; never stat/content lease. */
export type ResourceHtmlInput = Readonly<{ identity: string; active: boolean; htmlFile: boolean; targetLine?: number; gui: ResourceHtmlGui }>;
export type ResourceHtmlMount = Readonly<{ owner: string; identity: string; presentation: ResourceHtmlPresentation }>;
export type ResourceHtmlDialog = Readonly<{ generation: number; identity: string; open: boolean; opened: boolean; closeAttempt: number }>;
export type ResourceHtmlState = Readonly<{ mode: ResourceHtmlMode; eligible: boolean; transitioning: boolean; mount: ResourceHtmlMount | null; dialog: ResourceHtmlDialog | null; error: string }>;

const eligible = (v: ResourceHtmlInput) => v.htmlFile && v.targetLine === undefined && (v.gui === 'unmatched' || v.gui === 'bypassed');

/** One Files display owner. Native close is an exact retirement ACK, not an
 * unmount hint: rejection retains the old ticket and blocks every fresh mount. */
export function createResourceHtmlViewer(input: { identifyMount(): string; closePreview(owner: string): Promise<void>; changed(value: ResourceHtmlState): void; back(): void }) {
  let current: ResourceHtmlInput | undefined, mode: ResourceHtmlMode = 'preview', wantedMode: ResourceHtmlMode = 'preview', fullscreen = false;
  let mount: ResourceHtmlMount | null = null, dialog: ResourceHtmlDialog | null = null, generation = 0, disposed = false, error = '', flight: Promise<void> | undefined;
  let dirty = false, presentationPending = false, failedOwner: string | undefined, disposal: Promise<void> | undefined, finishDisposal: (() => void) | undefined, rejectDisposal: ((cause: Error) => void) | undefined;
  let displayChanged: typeof input.changed | undefined = input.changed;
  const retiredWaiters: Array<{ resolve(): void; reject(cause: Error): void }> = [];

  const state = (): ResourceHtmlState => Object.freeze({ mode, eligible: !!current && eligible(current), transitioning: presentationPending || !!flight || (!!dialog && !dialog.open), mount, dialog, error });
  const publish = () => {
    displayChanged?.(state());
    if (error && rejectDisposal) { rejectDisposal(new Error(error)); rejectDisposal = finishDisposal = undefined; }
    if (error || (!mount && !dialog)) for (const w of retiredWaiters.splice(0)) error ? w.reject(new Error(error)) : w.resolve();
  };
  const presentation = (): ResourceHtmlPresentation => (fullscreen ? 'fullScreen' : 'inline');
  const wantsPreview = () => !disposed && !!current?.active && eligible(current) && wantedMode === 'preview';
  const bumpClose = () => { if (error && dialog && !dialog.open) dialog = Object.freeze({ ...dialog, closeAttempt: dialog.closeAttempt + 1 }); };

  async function step() {
    if (presentationPending && current?.active && !disposed) return;
    if (mount && (failedOwner === mount.owner || !wantsPreview() || mount.identity !== current?.identity || mount.presentation !== presentation())) {
      try { await input.closePreview(mount.owner); } catch (cause) { error = String(cause); return; }
      mount = null; failedOwner = undefined;
    }
    if (dialog && (disposed || !current?.active || !eligible(current) || !fullscreen || dialog.identity !== current.identity)) {
      if (!presentationPending && dialog.open) dialog = Object.freeze({ ...dialog, open: false, closeAttempt: dialog.closeAttempt + 1 });
      return;
    }
    if ((dialog && !dialog.open) || disposed || !current?.active) return;
    mode = wantedMode;
    if (fullscreen && eligible(current) && !dialog) { dialog = Object.freeze({ generation: ++generation, identity: current.identity, open: true, opened: false, closeAttempt: 0 }); return; }
    if (wantsPreview() && !mount && (!dialog || dialog.opened)) mount = Object.freeze({ owner: input.identifyMount(), identity: current.identity, presentation: presentation() });
  }

  function reconcile(): Promise<void> {
    if (flight) { dirty = true; return flight; }
    if (error) return Promise.resolve();
    // Reserve the single gate synchronously, before calling asynchronous native close.
    flight = Promise.resolve().then(async () => { do { dirty = false; await step(); } while (dirty && !error); }).finally(() => {
      flight = undefined; publish();
      if (dirty && !error) { dirty = false; void reconcile(); return; }
      if (disposed && !mount && !dialog) { finishDisposal?.(); finishDisposal = rejectDisposal = undefined; }
    });
    publish(); return flight;
  }

  return {
    state, detachDisplay() { displayChanged = undefined; },
    update(next: ResourceHtmlInput) {
      if (disposed) return flight ?? Promise.resolve();
      const prev = current;
      if (prev && prev.identity === next.identity && prev.active === next.active && prev.htmlFile === next.htmlFile && prev.targetLine === next.targetLine && prev.gui === next.gui) return flight ?? Promise.resolve();
      if (!prev || prev.identity !== next.identity) { wantedMode = next.targetLine === undefined ? 'preview' : 'source'; fullscreen = false; }
      else if (next.targetLine !== undefined) wantedMode = 'source';
      if (!next.active || !eligible(next)) fullscreen = false;
      current = Object.freeze({ ...next }); return reconcile();
    },
    toggleMode() { if (disposed || presentationPending || !current?.active || !eligible(current) || flight || error) return flight ?? Promise.resolve(); wantedMode = mode === 'preview' ? 'source' : 'preview'; return reconcile(); },
    setFullscreen(value: boolean) { if (disposed || presentationPending || !current?.active || !eligible(current) || error) return flight ?? Promise.resolve(); fullscreen = value; return reconcile(); },
    back(ticket?: number) { if (disposed || presentationPending || (ticket !== undefined && dialog?.generation !== ticket)) return Promise.resolve(); if (dialog || fullscreen) { fullscreen = false; return reconcile(); } input.back(); return Promise.resolve(); },
    dialogOpened: (ticket: number) => (!dialog || dialog.generation !== ticket || !dialog.open || dialog.opened ? Promise.resolve() : (dialog = Object.freeze({ ...dialog, opened: true }), reconcile())),
    dialogClosed: (ticket: number) => (!dialog || dialog.generation !== ticket || dialog.open ? Promise.resolve() : (dialog = null, reconcile())),
    dialogFailed: (ticket: number, attempt: number) => { if (dialog && dialog.generation === ticket && !dialog.open && dialog.closeAttempt === attempt) { error = 'resource_html_dialog_close_failed'; publish(); } },
    retry: () => { bumpClose(); error = ''; return reconcile(); },
    waitRetired: () => error ? Promise.reject(new Error(error)) : (!mount && !dialog) ? (flight ?? Promise.resolve()) : new Promise<void>((resolve, reject) => retiredWaiters.push({ resolve, reject })),
    previewFailed: (owner: string) => { if (!disposed && mount?.owner === owner) { failedOwner = owner; error = 'resource_html_preview_failed'; publish(); } },
    setPresentationPending: (value: boolean) => { presentationPending = value; publish(); return value ? Promise.resolve() : reconcile(); },
    dispose(): Promise<void> {
      if (disposal) return disposal;
      bumpClose(); disposed = true; fullscreen = false; error = '';
      return disposal = reconcile().then(() => { if (error) throw new Error(error); if (mount || dialog) return new Promise<void>((resolve, reject) => { finishDisposal = resolve; rejectDisposal = reject; }); }).catch(cause => { disposal = undefined; throw cause; });
    },
  };
}
export type ResourceHtmlViewerController = ReturnType<typeof createResourceHtmlViewer>;
