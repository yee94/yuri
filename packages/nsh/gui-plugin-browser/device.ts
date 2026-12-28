import type { GuiPluginHost } from '../../ui/src/lib/gui-plugins/host';
import { createViewExportAPI } from '../../ui/src/lib/view-export/api';
import type { LivePreviewSnapshot, ViewExportEvent } from '../../ui/src/lib/view-export/types';
import type { RuntimeScope } from '../runtime-scope';
import type { GuiPluginReplyPort } from '../gui-plugin-channel';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const failure = (code: string) => Object.assign(new Error(code), { code });
type Toasts = ReturnType<NonNullable<ConstructorParameters<typeof GuiPluginHost>[0]['toasts']>>;
type ToastOptions = Parameters<Toasts['show']>[0];
function checked(value: unknown): unknown {
  if (!record(value) || typeof value.ok !== 'boolean') throw failure('GUI_PLUGIN_INVALID_OUTPUT');
  if (!value.ok) throw failure(record(value.error) && typeof value.error.code === 'string' ? value.error.code : 'GUI_PLUGIN_FAILED');
  return value.value;
}

/** Device operations never enter the Host SDK/RPC lane. Sync SDK methods use
 * the same main-frame-only structured prompt boundary as persistent storage. */
export function createGuiPluginDevice(input: {
  scope: RuntimeScope; window: Window; port: GuiPluginReplyPort; isCurrent(): boolean;
  prompt(name: string, value: string): string | null;
  asyncToastMirror?: boolean;
}) {
  let closed = false, toastOwners = 0;
  const check = () => { if (closed || !input.isCurrent()) throw failure('GUI_PLUGIN_ABORTED'); };
  const sync = (method: string, value: unknown) => {
    check();
    const response = input.prompt('yuri.gui.device.v1', JSON.stringify({ expectedHost: input.scope, method, input: value }));
    if (response === null) throw failure('GUI_PLUGIN_UNAVAILABLE');
    return checked(JSON.parse(response));
  };
  const request = async (method: string, value?: unknown) => {
    check();
    const result = checked(await input.port.postMessage({ name: 'device', expectedHost: input.scope, method, input: value ?? {} }));
    check(); return result;
  };
  let restorePreview: (() => void) | undefined;
  // Keep the mounted frame in its browsing context. Make the document the
  // only scroll owner so all native renderers see the same page coordinates.
  function prepareLive({ element, width, height }: LivePreviewSnapshot) {
    check();
    if (restorePreview) throw failure('EXPORT_BUSY');
    const doc = input.window.document;
    const content = doc.querySelector<HTMLElement>('#gui-plugin-root > .gui-content');
    if (!content || content.hidden || !content.contains(element) || !element.getClientRects().length) throw failure('EXPORT_ABORTED');
    const style = doc.createElement('style');
    const path: HTMLElement[] = [];
    for (let node: HTMLElement | null = element; node && node !== doc.body; node = node.parentElement) path.push(node);
    const offsets = path.map(node => [node.scrollLeft, node.scrollTop]);
    const { scrollX, scrollY } = input.window;
    style.textContent = `
      html,body,[data-yuri-capture]{width:${width}px!important;height:${height}px!important;max-width:none!important;max-height:none!important;margin:0!important;padding:0!important;border:0!important;scroll-behavior:auto!important;scrollbar-width:none!important}
      html{overflow:auto!important}body,[data-yuri-capture]{display:block!important;position:static!important;overflow:visible!important;transform:none!important;pointer-events:none!important}
      body>:not([data-yuri-capture]),[data-yuri-capture=path]>:not([data-yuri-capture]){display:none!important}
      #gui-plugin-root[data-yuri-capture]{transform:translateY(var(--yuri-capture-y,0px))!important}
      ::-webkit-scrollbar{display:none!important}`;
    path.forEach((node, i) => node.setAttribute('data-yuri-capture', i ? 'path' : 'target'));
    doc.head.append(style);
    input.window.scrollTo(0, 0);
    const restore = () => {
      if (restorePreview !== restore) return;
      restorePreview = undefined;
      style.remove();
      doc.getElementById('gui-plugin-root')?.style.removeProperty('--yuri-capture-y');
      path.forEach(node => node.removeAttribute('data-yuri-capture'));
      path.forEach((node, i) => { node.scrollLeft = offsets[i][0]; node.scrollTop = offsets[i][1]; });
      input.window.scrollTo(scrollX, scrollY);
    };
    restorePreview = restore;
    return restore;
  }
  const viewExport = createViewExportAPI(async () => ({
    prepareLive,
    request: (method, value) => request(method, value),
    async subscribe(listener) {
      const receive = (event: Event) => { if (!closed && input.isCurrent()) listener((event as CustomEvent<ViewExportEvent>).detail); };
      input.window.addEventListener('yuri.gui.device.progress', receive);
      return () => input.window.removeEventListener('yuri.gui.device.progress', receive);
    },
  }));
  const system = {
    async copy(text: string) { await request('copy', { text }); },
    openExternal(url: string) { sync('openExternal', { url }); },
    async save(file: { name: string; content: string }) {
      const saved = await request('save', file);
      if (typeof saved !== 'boolean') throw failure('GUI_PLUGIN_INVALID_OUTPUT');
      return saved;
    },
  };
  const toasts = (owner: AbortSignal): Toasts => {
    const identity = String(++toastOwners);
    const handles = new Map<string, { dismiss(): void }>();
    owner.addEventListener('abort', () => { for (const handle of [...handles.values()]) handle.dismiss(); }, { once: true });
    return { show(value: ToastOptions) {
      if (owner.aborted) return { dismiss() {} };
      const id = sync('toast.show', { owner: identity, toast: value });
      if (typeof id !== 'string') throw failure('GUI_PLUGIN_INVALID_OUTPUT');
      if (input.asyncToastMirror) {
        void input.port.postMessage({ name: 'device', expectedHost: input.scope, method: 'toast.show', input: { id, toast: value } }).catch(() => {});
      }
      const handle = { dismiss() {
        handles.delete(id);
        if (!closed && input.isCurrent()) {
          sync('toast.dismiss', { id });
          if (input.asyncToastMirror) {
            void input.port.postMessage({ name: 'device', expectedHost: input.scope, method: 'toast.dismiss', input: { id } }).catch(() => {});
          }
        }
      } };
      handles.set(id, handle); return handle;
    } };
  };
  return { system, toasts, viewExport, close() { closed = true; restorePreview?.(); } };
}
