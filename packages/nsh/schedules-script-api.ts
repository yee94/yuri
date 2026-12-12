import type { EditorCompletionItem, EditorCompletionRequest } from 'nsh/base';
import { record } from './model';

type Candidate = EditorCompletionItem & { readonly bracket?: true };

const members = /\.([A-Za-z_$][\w$]*)|\[("(?:[^"\\]|\\.)*")\]/g;
const ownerAtCaret = /(?:^|[^\w$.])(yuri(?:\.[A-Za-z_$][\w$]*|\["(?:[^"\\]|\\.)*"\])*)\.$/;
const MAX_CONTEXT = 256;

export function readScriptCompletions(payload: unknown) {
  const { methods } = record(payload);
  if (!Array.isArray(methods)) throw new Error('invalid_script_api');
  const index = new Map<string, Map<string, Candidate>>();
  for (const method of methods) {
    const { name, signature, description } = record(method);
    if (typeof name !== 'string' || !name.startsWith('yuri.') || typeof signature !== 'string' || typeof description !== 'string') {
      throw new Error('invalid_script_api');
    }
    let owner = 'yuri';
    const path = [...name.slice(owner.length).matchAll(members)];
    if (path.map((match) => match[0]).join('') !== name.slice(owner.length)) throw new Error('invalid_script_api');
    for (const [i, segment] of path.entries()) {
      const last = i === path.length - 1;
      const label = segment[1] ?? JSON.parse(segment[2]!) as string;
      const candidates = index.get(owner) ?? new Map<string, Candidate>();
      if (!candidates.has(label)) candidates.set(label, {
        label, kind: last ? 'method' : 'module',
        ...(last ? { detail: signature, documentation: description } : {}),
        ...(segment[2] ? { bracket: true, insertText: segment[0] } : {}),
      });
      index.set(owner, candidates);
      owner += segment[0];
    }
  }
  return new Map([...index].map(([owner, candidates]) => [owner, [...candidates.values()]]));
}

export function scriptCompletions(
  catalog: ReturnType<typeof readScriptCompletions> | undefined,
  source: string,
  request: Pick<EditorCompletionRequest, 'offset' | 'queryStart' | 'position'>,
): EditorCompletionItem[] {
  if (!catalog || source[request.queryStart - 1] !== '.') return [];
  const prefix = source.slice(Math.max(0, request.queryStart - MAX_CONTEXT), request.queryStart);
  const owner = ownerAtCaret.exec(prefix)?.[1];
  const candidates = owner ? catalog.get(owner) : undefined;
  if (!candidates) return [];
  const { position, offset, queryStart } = request;
  return candidates.map(({ bracket, ...candidate }) => bracket ? {
    ...candidate, range: { start: { line: position.line, column: position.column - (offset - queryStart) - 1 }, end: position },
  } : candidate);
}

export function missingScriptToolLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((dependency) => {
    const { kind, pluginId, tool } = record(dependency);
    if (kind !== 'plugin' || typeof pluginId !== 'string' || typeof tool !== 'string' || !pluginId || !tool) return [];
    const member = (name: string) => /^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;
    return [`yuri.plugins${member(pluginId)}${member(tool)}`];
  });
}
