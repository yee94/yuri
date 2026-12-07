// Port of the legacy `opencode/plugin-gui-response.js`; the wire contract must stay identical.
import { createHash } from 'node:crypto';

export const REVISION_HEADER = 'x-yuri-gui-revision';
export const CODE_HEADER = 'x-yuri-gui-code';
export const CAPABLE_HEADER = 'x-yuri-gui-capable';
export const RUNTIME_INSTANCE_HEADER = 'x-yuri-runtime-instance';

const FULL_RESPONSE_HEADERS = new Set([
  REVISION_HEADER, CODE_HEADER, CAPABLE_HEADER, RUNTIME_INSTANCE_HEADER, 'if-none-match', 'if-modified-since',
  'if-match', 'if-unmodified-since', 'if-range', 'range',
]);

export function preparePluginGuiRequest(headers: Headers): { headers: Headers; revision: string | null } {
  const requested = headers.get(REVISION_HEADER);
  const forwarded = new Headers();
  headers.forEach((value, name) => {
    if (!FULL_RESPONSE_HEADERS.has(name)) forwarded.set(name, value);
  });
  forwarded.set('accept-encoding', 'identity');
  return { headers: forwarded, revision: requested && /^[a-f0-9]{64}$/.test(requested) ? requested : null };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** No history/cache: only this request's complete, validated upstream 200 can omit code. */
export async function projectPluginGuiResponse(response: Response, requestedRevision: string | null): Promise<Response> {
  if (response.status !== 200) return response;
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'private, no-store');
  for (const name of [
    REVISION_HEADER, CODE_HEADER, 'etag', 'last-modified', 'content-length', 'content-encoding', 'transfer-encoding',
  ]) {
    headers.delete(name);
  }

  // Fetch has decoded compression. Keep original bytes even for malformed JSON.
  let body: Uint8Array<ArrayBuffer> | string = new Uint8Array(await response.arrayBuffer());
  if (/^application\/(?:json|[^;]+\+json)(?:\s*;|$)/i.test(headers.get('content-type') || '')) {
    let envelope: unknown;
    try {
      envelope = JSON.parse(new TextDecoder().decode(body));
    } catch {
      // Preserve upstream bytes.
    }
    const bundle = isRecord(envelope) && isRecord(envelope.location) ? envelope.data : null;
    if (
      isRecord(envelope) && isRecord(bundle) && typeof bundle.code === 'string'
      && typeof bundle.revision === 'string' && bundle.revision.length > 0
      && isRecord(bundle.options)
    ) {
      const revision = createHash('sha256').update(bundle.revision).digest('hex');
      headers.set(REVISION_HEADER, revision);
      if (requestedRevision === revision) {
        body = JSON.stringify({ ...envelope, data: { ...bundle, code: '' } });
        headers.set(CODE_HEADER, 'cached');
      }
    }
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
