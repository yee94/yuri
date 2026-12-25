import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assignSession,
  mapSessionToWatchStatus,
  resolveAssignDirectory,
  resolveAssignWorkerModel,
  type ExecutionTarget,
} from '../assistants/assign.ts';
import {
  isMissingResult,
  listSessionMessages,
  projectReadSessionMessages,
  readActiveSessionSet,
  toV2PromptInput,
} from '../assistants/contact-runner.ts';
import type { AssistantsAndAutomationServices } from '../assistants/index.ts';
import { createOpenCodeContactTools } from '../assistants/opencode-tools.ts';
import type { AssistantsPortsData, ScriptRunHandleResult } from '../assistants/ports.ts';
import { localProjects } from '../config/settings-store.ts';
import { runImportSession } from '../gui-customization/projects-import.ts';
import { runRemoteProjectOperation, type RemoteHostGatewayLike } from '../gui-customization/projects-remote.ts';
import type { SessionDomainServices } from '../sessions/index.ts';
import type { GitService } from '../workspace/git-service.ts';
import type { YuriPluginHostService } from '../../plugins/plugin-host.ts';
import { makeScriptApiRegistry } from './api-registry.ts';
import { builtinScriptApi } from './builtin-api.ts';
import { ScriptCallError, type JsonObject, type JsonValue, type ScriptHandler, type ScriptHandlerMap, type ScriptRunner } from './contract.ts';
import { makeAssistantsHandlers } from './handlers/assistants.ts';
import { makeGithubHandlers, type GithubRead } from './handlers/github.ts';
import { makeGitHandlers } from './handlers/git.ts';
import { makeFleetHandlers } from './handlers/fleet.ts';
import { makeHostsHandlers } from './handlers/hosts.ts';
import { makeModelsHandlers } from './handlers/models.ts';
import { makeOpenCodeHandlers } from './handlers/opencode.ts';
import type { OpenCodeToolName, OpenCodeToolRunner } from './handlers/opencode-tool.ts';
import { makeProjectsHandlers } from './handlers/projects.ts';
import { makeScriptPluginHandlers } from './handlers/plugins.ts';
import { asScriptError, type ResolveDirectory } from './handlers/script-args.ts';
import {
  makeSessionsHandlers,
  type CreateSessionInput,
  type SessionsHandlerDeps,
} from './handlers/sessions.ts';
import { makeTasksHandlers } from './handlers/tasks.ts';
import { makeTriggersHandlers } from './handlers/triggers.ts';
import { makeWebHandlers } from './handlers/web.ts';
import type { makeProjectRegistry } from './project-registry.ts';
import { listIndexedSessions, type SessionIndexSnapshotLike } from './session-list.ts';
import { probeSessionState, sessionMessageID } from './session-state.ts';

type Loose = any;

/** Existing services the `yuri.*` handlers are bound to. Late-bound pieces are getters. */
export interface ScriptWiringServices {
  readonly automation: AssistantsAndAutomationServices;
  readonly sessions: Pick<SessionDomainServices, 'index' | 'metadata'>;
  readonly ports: () => AssistantsPortsData;
  readonly dataDir: string;
  readonly readSettings: () => Promise<Record<string, unknown>>;
  readonly projectRegistry: ReturnType<typeof makeProjectRegistry>;
  readonly remoteHosts: () => RemoteHostGatewayLike | null;
  readonly git: () => Pick<GitService, 'status' | 'diff' | 'diffSummary' | 'worktrees'> | null;
  readonly github?: GithubRead;
}

interface TargetScope {
  readonly api: Loose;
  readonly remote: Loose | null;
  readonly target: ExecutionTarget | undefined;
}

const MAX_DIFF_CHARS = 200_000;

const notFound = (sessionID: string) => new ScriptCallError('not_found', `No coding session ${sessionID} was found.`);

const isNotFoundError = (error: Loose): boolean =>
  error?.code === 'not_found' ||
  error?.status === 404 ||
  error?.response?.status === 404 ||
  /NotFound/.test(String(error?.name ?? error?._tag ?? ''));

const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value ?? {})) as JsonObject;

const sameTarget = (a: unknown, b: ExecutionTarget): boolean => {
  const t = a as Loose;
  return t?.hubId === b.hubId && t?.hostId === b.hostId && t?.instanceId === b.instanceId;
};

export function makeScriptHandlerMap(services: ScriptWiringServices): ScriptHandlerMap {
  const { automation, sessions } = services;
  const { assistants, scheduledTasks } = automation;
  const ports = () => services.ports();
  const managedWorkspaceRoot = path.resolve(services.dataDir, 'assistant-workspaces');

  const unavailable = (what: string) => new ScriptCallError('unavailable', `${what} is unavailable.`);

  const withScope = async <T>(
    target: ExecutionTarget | undefined,
    signal: AbortSignal | undefined,
    work: (scope: TargetScope) => Promise<T>,
  ): Promise<T> => {
    const p = ports();
    if (!target) {
      const api = p.openCodeClient?.();
      if (!api) throw unavailable('OpenCode client');
      return work({ api: api as Loose, remote: null, target: undefined });
    }
    // Remote work fails closed: there is never a local fallback for a target.
    if (!p.acquireExecution) throw new ScriptCallError('remote_unavailable', 'Remote execution is unavailable.');
    const remote = (await p.acquireExecution(target, { signal })) as Loose;
    try {
      return await work({ api: remote.api, remote, target });
    } finally {
      try {
        remote?.release?.();
      } catch {
        // ignore release errors
      }
    }
  };

  const mutateRemoteIndex = async (remote: Loose, sessionID: string, action: 'pin' | 'settle', enabled: boolean, signal: AbortSignal) => {
    const response: Response = await remote.request(`/api/yuri/session-index/session/${encodeURIComponent(sessionID)}/${action}`, {
      method: enabled ? 'POST' : 'DELETE', signal,
    });
    if (response.status === 404) {
      const body = await response.json().catch(() => null);
      if (body?.error === 'session_not_found') {
        // The caller already verified the session. An unindexed session may have no pin to clear.
        if (action === 'pin' && !enabled) return;
        throw notFound(sessionID);
      }
    }
    if (!response.ok) throw new ScriptCallError('upstream_error', `Remote session ${action} was not confirmed.`);
  };

  const getSession = async (api: Loose, sessionID: string, signal: AbortSignal | undefined) => {
    let got: Loose;
    try {
      got = await api.session.get({ sessionID }, signal ? { signal } : undefined);
    } catch (error) {
      if (isNotFoundError(error)) throw notFound(sessionID);
      throw error;
    }
    const session = got?.data ?? got;
    if (isMissingResult(got) || got?.error || !session || typeof session !== 'object' || !session.id) throw notFound(sessionID);
    const directory = String(session.location?.directory ?? session.directory ?? '').trim();
    if (!directory) throw new ScriptCallError('validation_error', `Session ${sessionID} has no authoritative directory.`);
    return { sessionID: String(session.id), directory, title: String(session.title ?? '').trim() || sessionID, session };
  };

  const allowedRoots = () => [...(ports().allowedRoots?.() ?? [])];

  const resolveDirectory: ResolveDirectory = async ({ project, directory, target, signal }) => {
    try {
      if (target) {
        return await withScope(target, signal, async ({ remote }) => {
          if (project) {
            const found = (await remote.projects()).find((entry: Loose) => entry.id === project);
            if (!found) throw new ScriptCallError('project_not_found', 'Project is not registered on that machine.');
            return String(found.path);
          }
          return String(await remote.resolveDirectory({ directory }));
        });
      }
      let projectPath: string | undefined;
      if (project) {
        const found = localProjects(await services.readSettings()).find((entry) => entry.id === project);
        if (!found) throw new ScriptCallError('project_not_found', 'Project is not registered on this Host.');
        projectPath = found.path;
      }
      return resolveAssignDirectory({
        ...(projectPath ? { projectPath } : {}),
        ...(directory ? { directory } : {}),
        allowedRoots: allowedRoots(),
        managedWorkspaceRoot,
      }) as string;
    } catch (error) {
      throw asScriptError(error);
    }
  };

  const requireGit = () => {
    const git = services.git();
    if (!git) throw unavailable('Git service');
    return git;
  };
  // The remote gateway serves the same read-only `/api/git/*` routes as this host.
  const remoteGit = (target: ExecutionTarget, signal: AbortSignal, route: string, query: Record<string, string>) =>
    withScope(target, signal, async ({ remote }) =>
      remote.json(`/api/git/${route}?${new URLSearchParams(query).toString()}`, { signal }));

  const resolveAssistantRef = (ref: string): { assistantID: string; name: string } => {
    const all = assistants.snapshot().assistants as ReadonlyArray<Loose>;
    const byId = all.find((entry) => entry.id === ref);
    if (byId) return { assistantID: byId.id, name: byId.name };
    const named = all.filter((entry) => entry.name === ref);
    if (named.length > 1) {
      throw new ScriptCallError(
        'validation_error',
        `Several assistants are named "${ref}". Use an ID: ${named.map((entry) => entry.id).join(', ')}.`,
      );
    }
    if (!named[0]) throw new ScriptCallError('not_found', `No assistant matches "${ref}".`);
    return { assistantID: named[0].id, name: named[0].name };
  };

  const sessionDeps: SessionsHandlerDeps = {
    resolveDirectory,

    listSessions: async (input) => {
      const filter = {
        ...(input.directory ? { directory: input.directory } : {}),
        ...(input.query ? { query: input.query } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.settled !== undefined ? { settled: input.settled } : {}),
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      };
      if (!input.target) return listIndexedSessions(sessions.index.snapshot() as unknown as SessionIndexSnapshotLike, filter);
      return withScope(input.target, input.signal, async ({ remote }) => {
        const snapshot = await remote.json('/api/yuri/session-index', { signal: input.signal });
        if (snapshot?.available !== true || snapshot.supportsTaskSettle !== true || !Array.isArray(snapshot.directories)
          || snapshot.directories.some((entry: Loose) => typeof entry?.directory !== 'string' || !Array.isArray(entry.sessions))) {
          throw new ScriptCallError('upstream_error', 'Remote session index is unavailable.');
        }
        const page = listIndexedSessions(snapshot, filter);
        return { items: page.items.map((row) => ({ ...row, target: input.target })), nextCursor: page.nextCursor };
      });
    },

    listActiveSessions: ({ directory, target, signal }) =>
      withScope(target, signal, async ({ api }) => {
        const sdk = { signal };
        const active = [...(await readActiveSessionSet(api, sdk))];
        const items: JsonObject[] = [];
        for (const sessionID of active) {
          if (!directory) {
            items.push({ sessionID });
            continue;
          }
          const found = await getSession(api, sessionID, signal).catch(() => null);
          if (found && (found.directory === directory || found.directory.startsWith(`${directory}/`))) {
            items.push({ sessionID, directory: found.directory, title: found.title });
          }
        }
        return items;
      }),

    readSession: ({ sessionID, limit, before, target, signal }) =>
      withScope(target, signal, async ({ api }) => {
        const resolved = await getSession(api, sessionID, signal);
        const listed = await listSessionMessages(api, { sessionID, limit, ...(before ? { before } : {}) }, { signal });
        if (!listed.supported) throw new ScriptCallError('upstream_error', 'Session messages API is unavailable.');
        const projected = projectReadSessionMessages(listed.messages, limit);
        return json({
          ...(target ? { target } : {}),
          sessionID: resolved.sessionID,
          directory: resolved.directory,
          title: resolved.title.slice(0, 500),
          messages: projected.messages,
          nextCursor: listed.nextCursor,
          partial: projected.partial || listed.partial,
        });
      }),

    sessionChanges: ({ sessionID, target, signal }) =>
      withScope(target, signal, async ({ api }) => {
        await getSession(api, sessionID, signal);
        if (typeof api.session.diff !== 'function') throw new ScriptCallError('upstream_error', 'Session diff is unavailable.');
        const diff = await api.session.diff({ sessionID }, { signal });
        const rows: Loose[] = Array.isArray(diff?.data) ? diff.data : Array.isArray(diff) ? diff : [];
        return {
          sessionID,
          files: rows.slice(0, 500).map((row) =>
            json({
              file: row?.file ?? row?.path,
              status: row?.status,
              additions: row?.additions,
              deletions: row?.deletions,
            }),
          ),
          truncated: rows.length > 500,
          ...(target ? { target: target as unknown as JsonValue } : {}),
        };
      }),

    createSession: (input: CreateSessionInput) =>
      withScope(input.target, input.signal, async ({ api, remote, target }) => {
        const p = ports();
        const sdk = { signal: input.signal };
        const explicitModel = input.model !== undefined;
        const reuseScope = input.reuse ? await getSession(api, input.reuse, input.signal).catch((error) => {
          input.signal.throwIfAborted();
          if (input.reuseFallback && (!remote || isNotFoundError(error))) return null;
          throw error;
        }) : null;
        const defaultModel = !explicitModel && !remote ? await p.defaultModel?.().catch(() => null) : null;
        const useTargetDefaults = !explicitModel && !defaultModel;
        const modelInput = typeof input.model === 'string' ? { model: input.model } : (input.model ?? {});
        const resolveModel = async (directory: string) => {
          if (!explicitModel && defaultModel) return { ...defaultModel, source: 'default', acceptsImages: null };
          // Exact IDs go to OpenCode as-is, like the legacy executor: a location that is still warming up
          // reports an empty catalog, which must not fail a run whose model is fully specified.
          if (typeof input.model === 'object' && input.model) return { providerID: input.model.providerID, modelID: input.model.modelID, source: 'explicit', acceptsImages: null };
          if (!p.loadModels) throw new ScriptCallError('model_unavailable', 'Model catalog is unavailable.');
          const catalog = await p.loadModels({ ...(target ? { target } : {}), directory, signal: input.signal });
          return resolveAssignWorkerModel({ ...modelInput, fallback: {}, catalog });
        };
        const directory = reuseScope?.directory ?? input.directory;
        if (!directory) throw new ScriptCallError('validation_error', 'A directory is required.');
        // Bind multi-directory / explicit workspaces (`ws_*`) onto new sessions so they land in the
        // workspace rather than a single-path project that happens to share the same primary directory.
        let sessionMetadata = input.metadata;
        if (!reuseScope && !remote && input.project) {
          const found = localProjects(await services.readSettings()).find((entry) => entry.id === input.project);
          if (found && (found.id.startsWith('ws_') || (Array.isArray(found.paths) && found.paths.length > 1))) {
            const baseYuri =
              sessionMetadata?.yuri && typeof sessionMetadata.yuri === 'object' && !Array.isArray(sessionMetadata.yuri)
                ? (sessionMetadata.yuri as JsonObject)
                : {};
            sessionMetadata = {
              ...(sessionMetadata ?? {}),
              yuri: { ...baseYuri, workspaceId: found.id },
            };
          }
        }
        if (!input.prompt) {
          if (reuseScope) return { sessionID: reuseScope.sessionID, directory, title: reuseScope.title, reused: true };
          const model = typeof input.model === 'object' ? input.model : input.model ? await resolveModel(directory) : null;
          const created = await api.session.create(
            {
              ...(input.title ? { title: input.title } : {}),
              location: { directory },
              ...(input.agent ? { agent: input.agent } : {}),
              ...(model ? { model: { id: model.modelID, providerID: model.providerID, ...(input.variant ? { variant: input.variant } : {}) } } : {}),
              ...(sessionMetadata ? { metadata: sessionMetadata } : {}),
            },
            sdk,
          );
          const sessionID = created?.data?.id ?? created?.id;
          if (!sessionID) throw new ScriptCallError('upstream_error', 'Failed to create a coding session.');
          return { sessionID: String(sessionID), directory, ...(input.title ? { title: input.title } : {}) };
        }
        const assigned = (await assignSession({
          prompt: input.prompt,
          directory,
          projectPath: directory,
          ...(input.branch ? { branch: input.branch } : {}),
          ...(reuseScope ? { sessionID: reuseScope.sessionID, title: input.title ?? reuseScope.title } : input.title ? { title: input.title } : {}),
          ...(input.variant ? { variant: input.variant } : {}),
          // Always explicit: without it assignSession would stamp the assistant-contact default.
          metadata: sessionMetadata ?? {},
          useTargetDefaults,
          resolveModel,
          assistant: input.agent ? { agent: input.agent } : {},
          allowedRoots: allowedRoots(),
          managedWorkspaceRoot,
          ...(remote?.resolveDirectory ? { resolveDirectory: remote.resolveDirectory } : {}),
          listWorktrees: remote?.worktrees ?? ((dir: string) => requireGit().worktrees(dir)),
          signal: input.signal,
          createSession: (created: Loose) =>
            api.session.create(
              {
                title: created?.title,
                ...(created?.directory ? { location: { directory: created.directory } } : {}),
                ...(created?.agent ? { agent: created.agent } : {}),
                ...(created?.model
                  ? {
                      model: {
                        id: created.model.modelID ?? created.model.id,
                        providerID: created.model.providerID,
                        ...(created.variant ? { variant: created.variant } : {}),
                      },
                    }
                  : {}),
                ...(created?.metadata ? { metadata: created.metadata } : {}),
              },
              sdk,
            ),
          promptExisting: async (prompted: Loose) => {
            if (typeof api.session.switchAgent === 'function' && prompted.agent) {
              await api.session.switchAgent({ sessionID: prompted.sessionID, agent: prompted.agent }, sdk);
            }
            if (typeof api.session.switchModel === 'function' && prompted.model) {
              await api.session.switchModel(
                {
                  sessionID: prompted.sessionID,
                  model: {
                    id: prompted.model.modelID,
                    providerID: prompted.model.providerID,
                    ...(prompted.variant ? { variant: prompted.variant } : {}),
                  },
                },
                sdk,
              );
            }
            const res = await api.session.prompt(toV2PromptInput(prompted.sessionID, prompted.parts, prompted.messageID), sdk);
            if (res && typeof res === 'object' && ('error' in res || 'response' in res || 'data' in res)) return res;
            return { data: res ?? true, response: { ok: true, status: 204 } };
          },
          deleteSession: (deleted: Loose) =>
            typeof api.session.remove === 'function' ? api.session.remove({ sessionID: deleted?.sessionID }) : undefined,
        })) as Loose;
        return {
          sessionID: String(assigned.sessionID),
          directory: String(assigned.directory ?? directory),
          ...(assigned.title ? { title: String(assigned.title) } : {}),
          ...(assigned.messageID ? { messageID: String(assigned.messageID) } : {}),
          ...(reuseScope ? { reused: true } : {}),
        };
      }),

    promptSession: ({ sessionID, text, model, agent, target, signal }) =>
      withScope(target, signal, async ({ api }) => {
        const resolved = await getSession(api, sessionID, signal);
        if (agent) await api.session.switchAgent({ sessionID, agent }, { signal });
        if (model) {
          const selected = typeof model === 'string'
            ? await resolveAssignWorkerModel({ model, fallback: {}, catalog: await ports().loadModels?.({ target, directory: resolved.directory, signal }) })
            : model;
          const variant = typeof model === 'object' ? model.variant : undefined;
          await api.session.switchModel({ sessionID, model: { id: selected.modelID, providerID: selected.providerID, ...(variant ? { variant } : {}) } }, { signal });
        }
        const messageID = `msg_steer_${crypto.randomUUID()}`;
        const res = await api.session.prompt(
          toV2PromptInput(resolved.sessionID, [{ type: 'text', text }], messageID, { delivery: 'steer' }),
          { signal },
        );
        if (isMissingResult(res)) throw notFound(sessionID);
        if (res?.error) throw new ScriptCallError('upstream_error', 'Session steer was not confirmed. Do not resend automatically.');
        return { sessionID: resolved.sessionID, messageID, directory: resolved.directory };
      }),

    commandSession: ({ sessionID, name, text, wait, target, signal }) =>
      withScope(target, signal, async ({ api }) => {
        const { directory } = await getSession(api, sessionID, signal);
        let sinceMessageID: string | undefined;
        if (wait) {
          const page = await listSessionMessages(api, { sessionID, limit: 1, order: 'desc' }, { signal });
          if (!page.supported) throw new ScriptCallError('upstream_error', 'Session messages API is unavailable.');
          sinceMessageID = sessionMessageID(page.messages.at(-1));
        }
        const result = await api.session.command({ sessionID, name, text }, { signal });
        if (result?.error) throw new ScriptCallError('upstream_error', String(result.error.message ?? 'Scheduled task command rejected'));
        return { directory, ...(sinceMessageID ? { sinceMessageID } : {}) };
      }),

    getSessionState: ({ sessionID, directory, sinceMessageID, target, signal }) =>
      withScope(target, signal, ({ api }) =>
        probeSessionState(api, { sessionID, ...(directory ? { directory } : {}), ...(sinceMessageID ? { sinceMessageID } : {}), signal }),
      ),

    stopSession: ({ sessionID, target, signal }) =>
      withScope(target, signal, async ({ api }) => {
        const resolved = await getSession(api, sessionID, signal);
        if (typeof api.session.interrupt === 'function') {
          const res = await api.session.interrupt({ sessionID }, { signal });
          if (isMissingResult(res)) throw notFound(sessionID);
          if (res?.error || res?.data === false) throw new ScriptCallError('upstream_error', 'Failed to abort that coding session.');
        } else if (typeof api.session.abort === 'function') {
          await api.session.abort({ sessionID }, { signal });
        } else {
          throw new ScriptCallError('upstream_error', 'Session interrupt is unavailable.');
        }
        return { sessionID, directory: resolved.directory, aborted: true, ...(target ? { target: target as unknown as JsonValue } : {}) };
      }),

    forkSession: ({ sessionID, messageID, target, signal }) =>
      withScope(target, signal, async ({ api }) => {
        await getSession(api, sessionID, signal);
        if (typeof api.session.fork !== 'function') throw new ScriptCallError('upstream_error', 'Session fork is unavailable.');
        const forked = await api.session.fork({ sessionID, ...(messageID ? { messageID } : {}) }, { signal });
        const info = forked?.data ?? forked;
        if (!info?.id) throw new ScriptCallError('upstream_error', 'Fork did not return a session.');
        return {
          sessionID: String(info.id),
          forkedFrom: sessionID,
          directory: String(info.location?.directory ?? info.directory ?? ''),
          title: String(info.title ?? ''),
          ...(target ? { target: target as unknown as JsonValue } : {}),
        };
      }),

    updateSession: ({ sessionID, title, pinned, target, signal }) =>
      withScope(target, signal, async ({ api, remote }) => {
        await getSession(api, sessionID, signal);
        if (title !== undefined) {
          const updated = await api.session.update({ sessionID, title }, { signal });
          if (updated?.error) throw new ScriptCallError('upstream_error', 'Session rename was not confirmed.');
          const patch = { yuri: { titleAuthority: { sessionID, title, revision: crypto.randomUUID(), source: 'manual' } } };
          if (remote) {
            await remote.json(`/api/yuri/sessions/${encodeURIComponent(sessionID)}/metadata`, {
              method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patch }), signal,
            });
          } else {
            sessions.metadata.titles.cancel(sessionID);
            await sessions.metadata.metadata.set(sessionID, patch);
          }
        }
        if (pinned !== undefined) {
          if (remote) await mutateRemoteIndex(remote, sessionID, 'pin', pinned, signal);
          else if (pinned) sessions.index.setPinned(sessionID);
          else sessions.index.clearPinned(sessionID);
        }
        if (!remote) sessions.index.publishChange();
        return json({ sessionID, title, pinned, target });
      }),

    archiveSession: ({ sessionID, archived, target, signal }) =>
      withScope(target, signal, async ({ api, remote }) => {
        const resolved = await getSession(api, sessionID, signal);
        const archivedAt = archived ? Date.now() : 0;
        if (remote) {
          await remote.json(`/api/yuri/sessions/${encodeURIComponent(sessionID)}/archive`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ archivedAt, directory: resolved.directory }),
            signal,
          });
        } else {
          const archive = ports().archiveSessionHost;
          if (!archive) throw unavailable('Session archive');
          await archive({ sessionID, directory: resolved.directory, archivedAt });
          if (!archived) sessions.index.enqueue([resolved.directory]);
        }
        return { sessionID, directory: resolved.directory, archived, ...(target ? { target: target as unknown as JsonValue } : {}) };
      }),

    setSettled: async ({ sessionID, settled, target, signal }) => {
      if (target) return withScope(target, signal, async ({ api, remote }) => {
        await getSession(api, sessionID, signal);
        await mutateRemoteIndex(remote, sessionID, 'settle', settled, signal);
        return json({ sessionID, settled, target });
      });
      if (settled) sessions.index.setSettled(sessionID);
      else sessions.index.clearSettled(sessionID);
      sessions.index.publishChange();
      return { sessionID, settled };
    },

    removeSession: ({ sessionID, target, signal }) =>
      withScope(target, signal, async ({ api, remote }) => {
        await getSession(api, sessionID, signal);
        const remove = typeof api.session.remove === 'function' ? api.session.remove : api.session.delete;
        if (typeof remove !== 'function') throw new ScriptCallError('upstream_error', 'Session deletion is unavailable.');
        const res = await remove.call(api.session, { sessionID }, { signal });
        if (isMissingResult(res)) throw notFound(sessionID);
        if (res?.error || res?.data === false) throw new ScriptCallError('upstream_error', 'Failed to delete session.');
        if (!remote) await ports().forgetSessionHost?.(sessionID).catch(() => undefined);
        return { sessionID, deleted: true, ...(target ? { target: target as unknown as JsonValue } : {}) };
      }),

    importSession: async ({ session, target, signal }) =>
      target ? withScope(target, signal, async ({ remote }) => json({
        ...await remote.json('/api/yuri/sessions/import', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(session), signal,
        }), target,
      })) : json(
        await runImportSession(session, {
          createClient: () => {
            const client = ports().openCodeClient?.();
            if (!client) throw unavailable('OpenCode client');
            return client as Loose;
          },
          registerProject: async (input) => ({ project: json((await services.projectRegistry.registerProject(input)).project) }),
          onImported: (session) => { sessions.index.upsert(session); sessions.index.publishChange(); },
          signal,
        }),
      ),

    resolveAssistant: async ({ ref }) => resolveAssistantRef(ref),

    watchSession: ({ sessionID, assistantID, directory, target, signal }) =>
      withScope(target, signal, async ({ api }) => {
        const resolved = await getSession(api, sessionID, signal);
        let status = 'busy';
        try {
          const listed = await listSessionMessages(api, { sessionID, limit: 20 }, { signal });
          status = mapSessionToWatchStatus({ session: resolved.session, messages: listed.messages }) as string;
          if (status === 'complete' && (await readActiveSessionSet(api, { signal })).has(sessionID)) status = 'busy';
        } catch {
          signal?.throwIfAborted();
        }
        assistants.watchSession(assistantID, {
          sessionID: resolved.sessionID,
          directory: resolved.directory || directory,
          status,
          ...(target ? { target } : {}),
        });
        return json({
          sessionID: resolved.sessionID,
          directory: resolved.directory,
          title: resolved.title,
          status,
          watched: true,
          assistantID,
          ...(target ? { target } : {}),
        });
      }),

    configureProjectWatch: async ({ projectId, assistantID, enabled, instructions, qaModel, fixerModel, signal }) => {
      const project = localProjects(await services.readSettings()).find((entry) => entry.id === projectId);
      if (!project) throw new ScriptCallError('project_not_found', 'projectId must be a registered local project.');
      const owner = (assistants.snapshot().assistants as ReadonlyArray<Loose>).find((entry) => entry.id === assistantID);
      const fallback = { providerID: owner?.providerID, modelID: owner?.modelID };
      let directory = project.path;
      try {
        directory = fs.realpathSync(project.path);
      } catch {
        // keep the registered path when it cannot be resolved
      }
      let qa: Loose = null;
      let fixer: Loose = null;
      if (enabled) {
        let catalog: Loose = null;
        if (qaModel !== undefined || fixerModel !== undefined) {
          catalog = await ports().loadModels?.({ directory, signal });
        }
        const pick = (selection: Loose) => {
          const resolved = resolveAssignWorkerModel({
            ...(typeof selection === 'string' ? { model: selection } : selection),
            fallback,
            catalog,
          });
          const variant = typeof selection === 'object' ? selection?.variant : undefined;
          return variant ? { ...resolved, variant } : resolved;
        };
        qa = qaModel !== undefined ? pick(qaModel) : { ...fallback };
        fixer = fixerModel !== undefined ? pick(fixerModel) : null;
      }
      assistants.configureProjectWatch(assistantID, {
        projectID: projectId,
        directory,
        enabled,
        instructions: instructions ?? '',
        qaModel: qa,
        fixerModel: fixer,
      });
      return json({ configured: true, enabled, projectID: projectId, directory });
    },
  };

  const openCodeTools = createOpenCodeContactTools({
    resolveClient: () => {
      const client = ports().openCodeClient?.();
      if (!client) throw unavailable('OpenCode client');
      return client;
    },
    acquireExecution: (target: unknown, options?: { signal?: AbortSignal }) => {
      const acquire = ports().acquireExecution;
      if (!acquire) throw new ScriptCallError('remote_unavailable', 'Remote execution is unavailable.');
      return acquire(target, options);
    },
  });
  const runTool: OpenCodeToolRunner = async (name: OpenCodeToolName, params, signal) => {
    const tool = openCodeTools.find((entry: Loose) => entry.name === name);
    if (!tool) throw unavailable(name);
    const outcome = (await (tool as Loose).execute('script', params, signal)) as Loose;
    return { details: json(outcome.details), ...(outcome.isError ? { isError: true } : {}) };
  };

  const remoteHostCatalog = async (signal: AbortSignal) => {
    const gateway = services.remoteHosts();
    if (!gateway?.supported) return { hosts: [], failed: [], complete: true };
    return (await runRemoteProjectOperation(gateway, 'remote-hosts', {}, signal)) as Loose;
  };

  const scriptSession = (sessionID: string, signal: AbortSignal) =>
    withScope(undefined, signal, async ({ api }) => {
      const { session } = await getSession(api, sessionID, signal);
      if (session.metadata?.yuri?.delegatedFrom) {
        throw new ScriptCallError('delegation_recursion_denied', 'Delegated sessions cannot use Fleet or launch scripts under another identity.');
      }
      return session;
    });

  const handlers: Record<string, ScriptHandler> = {
    ...makeProjectsHandlers({
      listProjects: async ({ target }, { signal }) => {
        if (!target) {
          const saved = await services.readSettings();
          return { projects: localProjects(saved).map((entry) => json(entry)) };
        }
        const gateway = services.remoteHosts();
        if (!gateway?.supported) throw new ScriptCallError('remote_unavailable', 'Remote execution is unavailable.');
        const result = (await runRemoteProjectOperation(gateway, 'remote-projects', {}, signal)) as Loose;
        return {
          projects: (result.projects as Loose[]).filter((entry) => sameTarget(entry.target, target)).map(json),
          failed: (result.failed as Loose[]).filter((entry) => entry.hostId === target.hostId).map(json),
        };
      },
      registerProject: async (input) => {
        const added = await services.projectRegistry.registerProject({ ...input });
        return { project: json(added.project), created: added.created };
      },
      registerRemoteProject: async ({ target, path: remotePath, label }, { signal }) => {
        const added = (await runRemoteProjectOperation(
          services.remoteHosts(),
          'add-remote',
          { target, path: remotePath, ...(label ? { label } : {}) },
          signal,
        )) as Loose;
        return { project: json(added.project), created: added.created === true };
      },
      updateProject: async (input) => ({ project: json((await services.projectRegistry.updateProject({ ...input })).project) }),
      removeProject: (input) => services.projectRegistry.removeProject({ ...input }),
      managedWorkspaceRoot: () => managedWorkspaceRoot,
    }),
    ...makeSessionsHandlers(sessionDeps),
    ...makeHostsHandlers({ listRemoteHosts: ({ signal }) => remoteHostCatalog(signal) }),
    ...makeFleetHandlers({
      fleet: () => ports().fleet,
      resolveParent: async ({ task, assistantTrigger, caller, signal }) => {
        if (caller.kind !== 'session') {
          const assistantId = assistantTrigger?.assistantId ?? (caller.kind === 'assistant' ? caller.assistantID : undefined);
          if (task || !assistantId) return undefined;
          const { providerID, modelID, variant } = assistants.getAssistant(assistantId);
          return providerID && modelID ? { providerID, modelID, ...(variant ? { variant } : {}) } : undefined;
        }
        const session = await scriptSession(caller.sessionID, signal);
        const { providerID, modelID, id, variant } = session.model ?? {};
        const model = modelID ?? id;
        if (typeof providerID !== 'string' || !providerID.trim() || typeof model !== 'string' || !model.trim()) return undefined;
        return { providerID, modelID: model, ...(typeof variant === 'string' && variant ? { variant } : {}) };
      },
    }),
    ...makeGithubHandlers({
      resolveDirectory,
      local: async (endpoint, query, signal) => {
        if (!services.github) throw unavailable('GitHub service');
        return services.github(endpoint, query, signal);
      },
      remote: (target, endpoint, query, signal) => withScope(target, signal, async ({ remote }) =>
        remote.json(`/api/github/${endpoint}?${new URLSearchParams(query)}`, { signal })),
    }),
    ...makeGitHandlers({
      resolveDirectory,
      status: async ({ directory, target, signal }) => {
        if (target) return json(await remoteGit(target, signal, 'status', { directory }));
        return json(await requireGit().status(directory));
      },
      diff: async ({ directory, target, signal, path: filePath, staged, context }) => {
        const text = target
          ? String(((await remoteGit(target, signal, 'diff', {
              directory,
              path: filePath,
              staged: String(staged),
              context: String(context),
            })) as Loose)?.diff ?? '')
          : await requireGit().diff(directory, filePath, staged, context);
        return { diff: text.slice(0, MAX_DIFF_CHARS), truncated: text.length > MAX_DIFF_CHARS };
      },
      diffSummary: async ({ directory, target, signal, staged }) => {
        if (target) return json(await remoteGit(target, signal, 'diff-summary', { directory, staged: String(staged) }));
        return json(await requireGit().diffSummary(directory, staged));
      },
    }),
    ...makeAssistantsHandlers({
      listAssistants: () => assistants.snapshot().assistants as Loose,
      createAssistant: (input) => assistants.createAssistant(input) as Loose,
      updateAssistant: (id, patch) => assistants.updateAssistant(id, patch as Loose) as Loose,
      removeAssistant: async (id, expectedRevision) => {
        const result = assistants.removeAssistant(id, expectedRevision);
        await Promise.all([automation.channels.forget(id), automation.weixin.forget(id)]);
        return result;
      },
      defaultModel: async () => (await ports().defaultModel?.()) ?? null,
      deliverPeerMessage: (from, input) => assistants.deliverPeerMessage(from, input),
      deliverScriptMessage: (id, input) => assistants.deliverScriptMessage(id, input),
      watchTurn: (id, turnID, signal) => assistants.watchTurn(id, turnID, signal),
      turnReply: (id, turnID) => assistants.turnReply(id, turnID),
      clearContactMemory: (id) => assistants.clearContactMemory(id),
      resetContact: (id) => assistants.resetContact(id),
      searchMemory: (id, params) => assistants.searchContactMemory(id, params as Loose),
      readMemory: (id, params) => assistants.readContactMemory(id, params as Loose),
    }),
    ...makeTasksHandlers({
      list: (projectId) => scheduledTasks.list(projectId) as Loose,
      get: (taskId, projectId) => scheduledTasks.get(taskId, projectId) as Loose,
      upsert: (projectId, input) => scheduledTasks.upsert(projectId, input as Loose),
      patch: (taskId, input, projectId) => scheduledTasks.patch(taskId, input as Loose, projectId),
      remove: (taskId, projectId) => scheduledTasks.remove(taskId, projectId),
      setEnabled: (taskId, enabled, projectId) => scheduledTasks.setEnabled(taskId, enabled, projectId),
      runNow: (taskId, projectId) => scheduledTasks.runNow(taskId, projectId),
      listRuns: (query) => scheduledTasks.listRuns(query as Loose) as Loose,
    }),
    ...makeTriggersHandlers({
      resolveAssistant: async (ref) => resolveAssistantRef(ref),
      list: (assistantID) => assistants.listTriggers(assistantID) as unknown as ReadonlyArray<Record<string, unknown>>,
      get: (assistantID, triggerId) => assistants.getTrigger(assistantID, triggerId) as unknown as Record<string, unknown>,
      create: (assistantID, input) => assistants.createTrigger(assistantID, input) as unknown as Record<string, unknown>,
      update: (assistantID, triggerId, patch) => assistants.updateTrigger(assistantID, triggerId, patch) as unknown as Record<string, unknown>,
      remove: (assistantID, triggerId) => assistants.removeTrigger(assistantID, triggerId) as unknown as Record<string, unknown>,
      listRuns: (assistantID, triggerId, query) => assistants.listTriggerRuns(assistantID, triggerId, query),
    }),
    ...makeModelsHandlers({
      loadModels: async (input) => {
        const load = ports().loadModels;
        if (!load) throw new ScriptCallError('model_unavailable', 'Model catalog is unavailable.');
        return load(input) as Loose;
      },
      readModelPreferences: () => ports().readModelPreferences?.() ?? null,
      // The remote machine's own settings; a failure propagates and never falls back to local preferences.
      readRemoteModelPreferences: (target, signal) =>
        withScope(target, signal, async ({ remote }) => {
          const saved = (await remote.json('/api/config/settings', { signal })) as Loose;
          return {
            defaultModel: saved?.defaultModel,
            defaultVariant: saved?.defaultVariant,
            favoriteModels: Array.isArray(saved?.favoriteModels) ? saved.favoriteModels : [],
            recentModels: Array.isArray(saved?.recentModels) ? saved.recentModels : [],
          };
        }),
    }),
    ...makeWebHandlers({ runTool }),
    ...makeOpenCodeHandlers({ runTool }),
  };
  // A later scheduled or event run no longer carries the originating session's metadata.
  for (const name of ['tasks.create', 'tasks.update', 'tasks.resume', 'tasks.runNow', 'triggers.create', 'triggers.update']) {
    const handler = handlers[name]!;
    handlers[name] = async (args, ctx) => {
      if (ctx.caller.kind === 'session') await scriptSession(ctx.caller.sessionID, ctx.signal);
      return handler(args, ctx);
    };
  }
  return handlers;
}

export function makeScriptApi(pluginHost: Pick<YuriPluginHostService, 'tools' | 'getTool'>, builtin: () => ScriptHandlerMap) {
  const plugins = makeScriptPluginHandlers(pluginHost.tools, pluginHost.getTool);
  const registry = makeScriptApiRegistry(builtinScriptApi, plugins.describe);
  let previous: ReturnType<typeof pluginHost.tools> | undefined;
  let handlers: ScriptHandlerMap;
  return {
    describe: registry.describe,
    handlers: () => {
      const current = pluginHost.tools();
      if (current !== previous) {
        handlers = { ...builtin(), 'api.describe': registry.handler, ...plugins.handlers() };
        previous = current;
      }
      return handlers;
    },
  };
}

/**
 * Assistant `run_script` port: starts an adhoc run and, when `wait`, resolves with its outcome.
 * Aborting `signal` cancels the run.
 */
export function makeAssistantRunScript(getRunner: () => ScriptRunner | null) {
  return async (input: {
    readonly source: string;
    readonly name?: string;
    readonly assistantID: string;
    readonly wait: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ScriptRunHandleResult> => {
    const runner = getRunner();
    if (!runner) throw new ScriptCallError('unavailable', 'Script runtime is unavailable.');
    input.signal?.throwIfAborted();
    const handle = await runner.start({
      source: input.source,
      ...(input.name ? { name: input.name } : {}),
      trigger: 'adhoc',
      caller: { kind: 'assistant', assistantID: input.assistantID },
      task: null,
    });
    if (!input.wait) return { runId: handle.runId };
    const cancel = () => runner.cancel(handle.runId);
    input.signal?.addEventListener('abort', cancel, { once: true });
    try {
      return { runId: handle.runId, outcome: await handle.done };
    } finally {
      input.signal?.removeEventListener('abort', cancel);
    }
  };
}
