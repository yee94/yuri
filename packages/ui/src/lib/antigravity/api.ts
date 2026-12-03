import { queryOptions } from '@tanstack/react-query';
import { z } from 'zod';
import type { Session } from '@/lib/opencode/v2-types';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeGeneration, getRuntimeTransportIdentity } from '@/lib/runtime-switch';
import { isAntigravitySessionId } from './identity';

const root = '/api/yuri/antigravity';
const sessionIdSchema = z.string().refine(isAntigravitySessionId);
const summarySchema = z.object({
  id: sessionIdSchema,
  title: z.string(),
  directory: z.string().min(1),
  time: z.object({ created: z.number(), updated: z.number() }),
  metadata: z.object({ yuri: z.object({
    backend: z.literal('antigravity'),
    sessionStatus: z.object({ type: z.enum(['busy', 'idle']), changedAt: z.number() }),
  }) }),
});
const toolContentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('diff'), path: z.string(), oldText: z.string().optional(), newText: z.string().optional() }),
]);
const modelsSchema = z.object({
  currentModelId: z.string().nullable(),
  models: z.array(z.object({ id: z.string(), name: z.string() })),
});
const turnSchema = z.object({
  id: z.string(),
  sequence: z.number().int().positive().optional(),
  prompt: z.string(),
  modelId: z.string().optional(),
  created: z.number().optional(),
  completed: z.number().optional(),
  mode: z.literal('shell').optional(),
  blocks: z.array(z.object({
    id: z.string(), kind: z.enum(['text', 'thought', 'tool', 'shell']),
    text: z.string().optional(), title: z.string().optional(), status: z.string().optional(), toolKind: z.string().optional(),
    content: z.array(toolContentSchema).optional(),
    exitCode: z.number().int().optional(), signal: z.string().optional(), truncated: z.boolean().optional(),
  })),
  status: z.enum(['running', 'completed', 'cancelled', 'failed', 'interrupted']),
});
const permissionSchema = z.object({
  id: z.string(),
  title: z.string(),
  options: z.array(z.object({ id: z.string(), label: z.string(), kind: z.string() })),
});
const snapshotSchema = z.object({
  session: summarySchema,
  phase: z.enum(['idle', 'running', 'stopping', 'interrupted']),
  error: z.string().optional(),
  stopReason: z.string().optional(),
  commands: z.array(z.object({ name: z.string(), description: z.string() })).optional(),
  models: modelsSchema.optional(),
  permissions: z.array(permissionSchema),
  turns: z.array(turnSchema),
  nextCursor: z.number().int().positive().nullable(),
});

export type AntigravityTurn = z.infer<typeof turnSchema>;
export type AntigravitySnapshot = z.infer<typeof snapshotSchema>;
export type AntigravityScope = readonly [transport: string, generation: number];

export const getAntigravityScope = (): AntigravityScope => [getRuntimeTransportIdentity(), getRuntimeGeneration()];
export const isCurrentAntigravityScope = ([transport, generation]: AntigravityScope): boolean => (
  transport === getRuntimeTransportIdentity() && generation === getRuntimeGeneration()
);

const assertCurrentScope = (scope: AntigravityScope) => {
  if (!isCurrentAntigravityScope(scope)) throw new Error('antigravity_runtime_changed');
};

const errorCodeSchema = z.object({ code: z.enum(['authentication_required', 'session_not_found']) });

const request = async (
  scope: AntigravityScope, path: string, init?: Parameters<typeof runtimeFetch>[1], allowMissing = false,
) => {
  assertCurrentScope(scope);
  let response: Response;
  try {
    response = await runtimeFetch(`${root}${path}`, { cache: 'no-store', ...init });
  } catch {
    throw new Error('antigravity_request_failed');
  }
  assertCurrentScope(scope);
  if (!response.ok) {
    if (response.status === 412 || (allowMissing && response.status === 404)) {
      const parsed = errorCodeSchema.safeParse(await response.json().catch(() => null));
      assertCurrentScope(scope);
      if (response.status === 412 && parsed.data?.code === 'authentication_required') throw new Error('authentication_required');
      if (allowMissing && response.status === 404 && parsed.data?.code === 'session_not_found') return response;
    }
    throw new Error('antigravity_http_failed');
  }
  return response;
};

async function readJson<T>(scope: AntigravityScope, response: Response, schema: z.ZodType<T>): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('antigravity_response_invalid');
  }
  assertCurrentScope(scope);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error('antigravity_response_invalid');
  return parsed.data;
}

const sessionPath = (id: string) => {
  if (!isAntigravitySessionId(id)) throw new Error('antigravity_session_invalid');
  return `/sessions/${id}`;
};

const jsonWrite = (method: 'POST' | 'PATCH', body: object, signal?: AbortSignal): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal,
});

export const antigravityNeedsSignIn = (error: unknown): boolean => (
  error instanceof Error ? error.message === 'authentication_required' : error === 'authentication_required'
);

const capabilitySchema = z.object({ available: z.boolean() });
const creationSchema = z.object({ session: summarySchema });
const acceptanceSchema = z.object({ accepted: z.literal(true) });

export const antigravityCapabilityOptions = (scope: AntigravityScope) => queryOptions({
  queryKey: [...scope, 'antigravity', 'capability'] as const,
  queryFn: async ({ signal }) => readJson(scope, await request(scope, '/capability', { signal }), capabilitySchema),
  retry: false,
  staleTime: 30_000,
});

export const antigravitySessionOptions = (scope: AntigravityScope, sessionId: string, before?: number) => queryOptions({
  queryKey: [...scope, 'antigravity', 'session', sessionId, before ?? 'latest'] as const,
  queryFn: async ({ signal }) => {
    const response = await request(scope, sessionPath(sessionId), {
      signal,
      ...(before === undefined ? {} : { query: { before: String(before) } }),
    });
    const snapshot = await readJson(scope, response, snapshotSchema);
    if (snapshot.session.id !== sessionId) throw new Error('antigravity_session_invalid');
    return snapshot;
  },
  retry: false,
  staleTime: before === undefined ? 0 : Infinity,
  gcTime: 60_000,
  networkMode: 'always',
});

export const antigravityModelsOptions = (scope: AntigravityScope, directory: string) => queryOptions({
  queryKey: [...scope, 'antigravity', 'models', directory] as const,
  queryFn: async ({ signal }) => readJson(scope, await request(scope, '/models', jsonWrite('POST', { directory }, signal)),
    z.object({ catalog: modelsSchema.nullable() })),
  staleTime: 5 * 60_000,
  retry: false,
});

export const createAntigravitySession = async (scope: AntigravityScope, directory: string, signal: AbortSignal, modelId?: string) => {
  const response = await request(scope, '/sessions', jsonWrite('POST', { directory, ...(modelId ? { modelId } : {}) }, signal));
  return (await readJson(scope, response, creationSchema)).session;
};

export const selectAntigravityModel = async (scope: AntigravityScope, id: string, modelId: string) => (
  readJson(scope, await request(scope, `${sessionPath(id)}/model`, jsonWrite('PATCH', { modelId })), modelsSchema)
);

export const sendAntigravityPrompt = async (scope: AntigravityScope, id: string, messageId: string, text: string, signal?: AbortSignal) => {
  const response = await request(scope, `${sessionPath(id)}/prompt`, jsonWrite('POST', { messageId, text }, signal));
  await readJson(scope, response, acceptanceSchema);
};

export const sendAntigravityShell = async (scope: AntigravityScope, id: string, messageId: string, command: string, signal?: AbortSignal) => {
  const response = await request(scope, `${sessionPath(id)}/shell`, jsonWrite('POST', { messageId, command }, signal));
  await readJson(scope, response, acceptanceSchema);
};

export const cancelAntigravityPrompt = async (scope: AntigravityScope, id: string) => {
  await request(scope, `${sessionPath(id)}/cancel`, jsonWrite('POST', {}));
};

export const answerAntigravityPermission = async (
  scope: AntigravityScope, id: string, permissionId: string, optionId: string,
) => {
  await request(scope, `${sessionPath(id)}/permissions/${encodeURIComponent(permissionId)}`, jsonWrite('POST', { optionId }));
};

export const renameAntigravitySession = async (sessionId: string, title: string): Promise<{ session: Session }> => {
  const scope = getAntigravityScope();
  const response = await request(scope, sessionPath(sessionId), jsonWrite('PATCH', { title }));
  const result = await readJson(scope, response, creationSchema);
  if (result.session.id !== sessionId) throw new Error('antigravity_session_invalid');
  return result;
};

export const deleteAntigravitySession = async (sessionId: string): Promise<void> => {
  await request(getAntigravityScope(), sessionPath(sessionId), { method: 'DELETE' }, true);
};
