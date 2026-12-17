import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import { guiPluginResponseHeaders, type GuiPluginCapturedSender, type GuiPluginWireRequest, type GuiPluginWireResponse } from './gui-plugin-transport';
import { readGuiAppCatalog, type GuiPluginCommandShortcut } from './gui-plugin-preview';
import type { GuiChromeDecoration, GuiWireBranding } from '../ui/src/lib/gui-plugins/chrome-decorations';
import type { Theme } from '../ui/src/types/theme';

/** WKScriptMessageHandlerWithReply is injected only into the content main frame.
 * No Window/global bridge lookup and no NSH application bridge enter plugins. */
export type GuiPluginReplyPort = { postMessage(input: Readonly<Record<string, unknown>>): Promise<unknown> };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const BASE64_RE = /^[A-Za-z\d+/]*={0,2}$/;

export function createGuiPluginChannel(input: { scope: RuntimeScope; port: GuiPluginReplyPort; isCurrent(expectedHost: RuntimeScope): boolean }) {
  const expectedHost = runtimeScopeFrom(input.scope);
  if (!expectedHost) throw new Error('scope_required');
  const pending = new Map<string, AbortController>(), streams = new Set<string>();
  let closed = false, sequence = 0;

  const current = (scope: RuntimeScope) => !closed && scope.hostID === expectedHost.hostID && scope.lease === expectedHost.lease && input.isCurrent(expectedHost);
  const check = (signal?: AbortSignal) => { signal?.throwIfAborted(); if (!current(expectedHost)) throw new Error('runtime_host_scope_stale'); };
  const postCancel = (id: string) => input.port.postMessage({ name: 'cancel', expectedHost, id });
  const postChecked = async (payload: Readonly<Record<string, unknown>>) => { check(); const res = await input.port.postMessage(payload); check(); if (res !== true) throw new Error('GUI_PLUGIN_INVALID_RESPONSE'); };
  check();

  const sender: GuiPluginCapturedSender = {
    isCurrent: current,
    async send(scope: RuntimeScope, request: GuiPluginWireRequest, signal: AbortSignal): Promise<GuiPluginWireResponse> {
      check(signal);
      if (!current(scope)) throw new Error('runtime_host_scope_stale');
      const id = String(++sequence), local = new AbortController(), combined = AbortSignal.any([signal, local.signal]); pending.set(id, local);
      // A cancellation message targets this exact owner/request, never the latest surface.
      const cancel = () => { void postCancel(id).catch(() => {}); };
      combined.addEventListener('abort', cancel, { once: true });
      try {
        check(combined);
        const result = await input.port.postMessage({ name: 'request', expectedHost, id, input: request }); check(combined);
        if (!record(result)) throw new Error('GUI_PLUGIN_INVALID_RESPONSE');
        const headKeys = result.stream === true ? ['status', 'mime', 'headers', 'stream'] : ['status', 'mime', 'headers', 'base64'];
        if (Object.keys(result).some(k => !headKeys.includes(k))) { await postCancel(id); throw new Error('GUI_PLUGIN_INVALID_RESPONSE'); }
        let headers: Readonly<Record<string, string>>;
        try { headers = guiPluginResponseHeaders(result.headers); } catch (error) { await postCancel(id); throw error; }
        if (typeof result.status !== 'number' || typeof result.mime !== 'string') throw new Error('GUI_PLUGIN_INVALID_RESPONSE');
        if (result.stream === true) {
          streams.add(id);
          const cancelStream = async () => { streams.delete(id); await postCancel(id); }, abort = () => { void cancelStream().catch(() => {}); };
          signal.addEventListener('abort', abort, { once: true });
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                check(signal);
                const chunk = await input.port.postMessage({ name: 'chunk', expectedHost, id }); check(signal);
                if (!record(chunk) || Object.keys(chunk).some(k => k !== 'done' && k !== 'base64') || typeof chunk.done !== 'boolean'
                  || typeof chunk.base64 !== 'string' || chunk.base64.length > 87384 || chunk.base64.length % 4 !== 0 || !BASE64_RE.test(chunk.base64)) throw new Error('GUI_PLUGIN_INVALID_CHUNK');
                const bytes = Uint8Array.from(atob(chunk.base64), c => c.charCodeAt(0));
                if (bytes.length) controller.enqueue(bytes);
                if (chunk.done) { streams.delete(id); signal.removeEventListener('abort', abort); controller.close(); }
              } catch (error) { signal.removeEventListener('abort', abort); void cancelStream().catch(() => {}); controller.error(error); }
            },
            async cancel() { signal.removeEventListener('abort', abort); await cancelStream(); },
          });
          return { status: result.status, mime: result.mime, base64: '', headers, stream };
        }
        if (typeof result.base64 !== 'string') throw new Error('GUI_PLUGIN_INVALID_RESPONSE');
        return { status: result.status, mime: result.mime, base64: result.base64, headers };
      } finally { combined.removeEventListener('abort', cancel); pending.delete(id); }
    },
  };
  return {
    sender, state: (phase: string) => postChecked({ name: 'state', expectedHost, phase }),
    catalog: (
      value: unknown,
      hasWorkStatus?: boolean,
      workStatusPluginIds?: readonly string[],
      commandShortcuts?: readonly GuiPluginCommandShortcut[],
      pluginThemes?: readonly Theme[],
      chromeDecorations?: readonly GuiChromeDecoration[],
      pluginBranding?: readonly GuiWireBranding[],
    ) =>
      postChecked({
        name: 'catalog',
        expectedHost,
        ...readGuiAppCatalog(value),
        ...(hasWorkStatus === undefined ? {} : { hasWorkStatus }),
        ...(hasWorkStatus && workStatusPluginIds?.length ? { workStatusPluginIds: [...workStatusPluginIds] } : {}),
        ...(commandShortcuts?.length ? { commandShortcuts: [...commandShortcuts] } : {}),
        ...(pluginThemes?.length ? { pluginThemes: [...pluginThemes] } : {}),
        ...(chromeDecorations?.length ? { chromeDecorations: [...chromeDecorations] } : {}),
        ...(pluginBranding?.length ? { pluginBranding: [...pluginBranding] } : {}),
      }),
    resize: (height: number) => postChecked({ name: 'resize', expectedHost, height }),
    close() { if (closed) return; for (const c of pending.values()) c.abort(); pending.clear(); for (const id of streams) void postCancel(id).catch(() => {}); streams.clear(); closed = true; },
  };
}
