import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import { attachmentFrom, contactDescriptor } from './attachments';
import type { Attachment } from './model';
import { resourcePath, resourceStatFrom } from './resources-model';
import type { RemoteRuntimeTarget } from './runtime';

type NativeCall = (name: string, body: Record<string, unknown>) => Promise<unknown>;
const requireScope = (scope: RuntimeScope | null) => { if (!scope) throw new Error('scope_required'); return scope; };

/** Uses the existing bound runtime request, retaining the owner's constructor receipt. */
export function bindResourceStat(scope: RuntimeScope | null, request: (path: string) => Promise<unknown>, directory?: string) {
  const expectedHost = runtimeScopeFrom(scope);
  return async (path: string) => { requireScope(expectedHost); return resourceStatFrom(await request(`/api/fs/stat?path=${encodeURIComponent(resourcePath(path))}${directory ? `&directory=${encodeURIComponent(directory)}` : ''}`)); };
}
/** Bind at resource owner construction, never at a later click/retry. A copied,
 * immutable receipt also prevents mutation of an external props object. */
export function bindResourceRead(scope: RuntimeScope | null, call: NativeCall, remote?: { target: RemoteRuntimeTarget; directory: string }) {
  const expectedHost = runtimeScopeFrom(scope);
  return async (path: string, requestId: string): Promise<unknown> => call('resources.read', { ...(remote ? { source: { kind: 'remoteFile', name: path.split('/').at(-1), path, ...remote } } : { path }), requestId, expectedHost: requireScope(expectedHost) });
}
/** Contact descriptors remain a distinct source; opaque IDs never become fs paths. */
export function bindContactAttachmentRead(scope: RuntimeScope | null, call: NativeCall) {
  const expectedHost = runtimeScopeFrom(scope);
  return async (file: Attachment, requestId: string): Promise<unknown> => {
    const host = requireScope(expectedHost);
    if (file.kind !== 'contact') throw new Error('invalid_contact_attachment');
    const verified = attachmentFrom(file, { hostID: host.hostID, target: { kind: 'assistant', id: file.assistantID } });
    if (verified.kind !== 'contact') throw new Error('invalid_contact_attachment');
    return call('resources.read', { source: { kind: 'contact', assistantID: verified.assistantID, descriptor: contactDescriptor(verified) }, requestId, expectedHost: host });
  };
}

/** Keep one native read slot available for explicit file previews. */
let reading = false;
const waiting: Array<() => void> = [], advance = () => { if (!reading && waiting.length) { reading = true; waiting.shift()!(); } };
export async function scheduleResourceRead<T>(current: () => boolean, read: () => Promise<T>): Promise<T> {
  await new Promise<void>(resolve => { waiting.push(resolve); advance(); });
  try { if (!current()) throw new Error('resource_read_stale'); return await read(); } finally { reading = false; advance(); }
}
