import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import type { RemoteRuntimeTarget } from './runtime';

/** Intent only; native admission requires the originating owner's receipt. */
type ResourceWebPreviewIntent = { kind: 'html'; directory: string; path: string } | { kind: 'loopback'; url: string };
export type ResourceWebPreviewDecision = { supported: true; intent: ResourceWebPreviewIntent } | { supported: false; reason: 'invalid' | 'outside-directory' | 'format-runtime-required' | 'external' };

const unsafe = /[\\\u0000-\u0020\u007f]/;
const credentialQuery = /(?:^|[?&])(?:oc_client_token|yuri_client_token|yuri_url_token|yuri_preview_token|authorization|access_token|token)=/i;
const canonicalPath = (v: string) => v === '/' || (v.startsWith('/') && !v.startsWith('//') && !/[\\\u0000-\u001f\u007f]/.test(v) && !v.slice(1).split('/').some(p => !p || p === '.' || p === '..'));
const reject = (reason: Extract<ResourceWebPreviewDecision, { supported: false }>['reason']): ResourceWebPreviewDecision => ({ supported: false, reason });

/** No DOM/URL global is required in NSH QuickJS. Native repeats all validation. */
export function resourceWebPreviewIntent(input: { directory: string; path?: string; href?: string }): ResourceWebPreviewDecision {
  if (input.href !== undefined) {
    const { href } = input;
    if (!href || unsafe.test(href) || /%(?:00|0a|0d|5c)/i.test(href)) return reject('invalid');
    const m = /^(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::([0-9]{1,5}))?([/?#].*)?$/i.exec(href);
    if (!m) return reject('external');
    if (m[3] && (Number(m[3]) < 1 || Number(m[3]) > 65535)) return reject('invalid');
    try { const decoded = decodeURIComponent((m[4] ?? '').split('#', 1)[0]); if (credentialQuery.test(decoded) || /[\\\u0000-\u001f\u007f]/.test(decoded)) return reject('invalid'); } catch { return reject('invalid'); }
    return { supported: true, intent: { kind: 'loopback', url: href } };
  }
  const { directory, path } = input;
  if (!path || !canonicalPath(directory) || !canonicalPath(path)) return reject('invalid');
  if (directory !== '/' && !path.startsWith(directory + '/')) return reject('outside-directory');
  return /\.html?$/i.test(path) ? { supported: true, intent: { kind: 'html', directory, path } } : reject('format-runtime-required');
}

export async function presentResourceWebPreview(
  call: (name: string, input: Record<string, unknown>) => Promise<unknown>,
  input: { directory: string; path?: string; href?: string }, authority: { expectedHost: RuntimeScope | null; owner: string; remote?: RemoteRuntimeTarget },
): Promise<{ closed: true }> {
  if (!authority.expectedHost) throw new Error('resource_web_scope_required');
  const decision = resourceWebPreviewIntent(input);
  if (!decision.supported) throw new Error(`Resource web preview: ${decision.reason}`);
  const result = await call('resources.web.present', { ...decision.intent, ...authority });
  if (!result || typeof result !== 'object' || !('closed' in result) || result.closed !== true) throw new Error('Invalid resource web preview response');
  return { closed: true };
}

/** Construct once with the parent's receipt; no event-time Host lookup. */
export function bindResourceWebPreview(expected: RuntimeScope | null, call: (name: string, input: Record<string, unknown>) => Promise<unknown>, identify: () => string, remote?: RemoteRuntimeTarget) {
  const expectedHost = runtimeScopeFrom(expected), pending = new Set<string>(), closing = new Map<string, Promise<void>>();
  const closeOwner = (owner: string): Promise<void> => closing.get(owner) ?? (() => {
    const f = Promise.resolve().then(async () => { if (await call('resources.web.close', { owner, expectedHost }) !== true) throw new Error('Invalid resource web close response'); pending.delete(owner); }).finally(() => { closing.delete(owner); });
    closing.set(owner, f); return f;
  })();
  return {
    close: async () => { await Promise.all([...pending].map(closeOwner)); }, closeOwner,
    async present(input: { directory: string; path?: string; href?: string }) {
      if (!expectedHost) throw new Error('resource_web_scope_required');
      const owner = identify(); pending.add(owner);
      try { return await presentResourceWebPreview(call, input, { expectedHost, owner, ...(remote ? { remote } : {}) }); }
      // Also covers a rejected/timeout response: cleanup is exact, never global.
      finally { if (pending.has(owner)) await closeOwner(owner); }
    },
  };
}
