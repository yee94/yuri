import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { buildDeepLink } from '../ui/src/apps/deepLinks';
import { resolveNshBinSync } from './scripts/nsh-toolchain.mjs';

const nshRoot = path.dirname(fileURLToPath(import.meta.url));
const cli = resolveNshBinSync();

function runDesktopSmoke(steps: string, options?: { replyMarkdown?: string; platform?: 'macos' | 'windows'; leaderKey?: string; localConnection?: boolean; draftDir?: string; starPrompt?: 'browser' | 'cli' | 'starred'; urlScheme?: string; createSessionDelayMs?: number; promptDelayMs?: number; pasteImage?: boolean; quoteControls?: boolean; windowModeControls?: boolean; clock?: boolean; questionAutoDelegate?: boolean; extraSessionCount?: number; pinnedAssistant?: boolean; pagedSessions?: boolean; smartTitle?: 'local' | 'remote' | 'lagging' | 'relay-window'; relayFork?: boolean; remotePrompt?: boolean; pinnedSessions?: boolean; missedStart?: boolean; configSyncDemo?: boolean; mixedTaskOrder?: boolean; remoteRecovery?: boolean; remoteWork?: boolean; longHistoryCount?: number; completedSteps?: number; streamPromptReply?: string; invalidSchedules?: boolean; createdWriteTool?: boolean; overwrittenWriteTool?: boolean; dictation?: boolean; projectArtwork?: boolean }) {
  const temp = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-smoke-'));
  const hostPath = path.join(temp, 'desktop-host.js');
  const imagePath = path.join(temp, 'shot.png');
  if (options?.pasteImage) writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
  const hostPlatform = options?.platform ?? 'macos';
  const draftDir = options?.draftDir ?? null;
  const draftFile = draftDir && path.join(draftDir, 'drafts.json');
  const draftEntries = draftFile && existsSync(draftFile) ? JSON.parse(readFileSync(draftFile, 'utf8')) : [];
  const createSessionDelayMs = options?.createSessionDelayMs ?? 0;
  const promptDelayMs = options?.promptDelayMs ?? 0;
  const macTestDir = options?.platform || options?.clock || options?.quoteControls || options?.windowModeControls ? mkdtempSync(path.join(nshRoot, '.nsh', 'test', 'desktop-smoke-')) : null;
  writeFileSync(
    hostPath,
    `
    const drafts = ${draftFile ? `new Map(${JSON.stringify(draftEntries)})` : 'null'};
    export const params = { desktop: true, platform: ${JSON.stringify(hostPlatform)}, ...(drafts ? { draftStorage: true } : {}) };
    export function createHost(player) {
      let sent = false;
      let finishSpeech;
      let nextPrompt = '';
      const sentSessionUsers = [];
      const goals = new Map();
      function goalResponse(input) {
        const p = input.path;
        if (p.startsWith('/api/rpc/opencode.goal/get?')) return { status: 200, body: { output: goals.get(input.body.input.sessionID) ?? null } };
        if (!p.startsWith('/api/session/') || !p.includes('/command?') || input.body?.name !== 'goal') return;
        const sid = p.split('/')[3], text = input.body.text;
        if (text === 'clear') goals.delete(sid);
        else if (text === 'pause' || text === 'resume') goals.get(sid).status = text === 'pause' ? 'paused' : 'active';
        else goals.set(sid, { id: 'g', objective: text, status: 'active', rounds: 1, maxRounds: 20, boot: 'test', updatedAt: Date.now() });
        return { status: 204, body: null };
      }
      const sentContactMessages = [];
      const createdSessions = [];
      const createdMessagesBySession = {};
      let createdSessionSeq = 0;
      let savedContent = 'export const answer = 42;\\n';
      const markdownGuide = '# Relay Guide\\n\\nMigration steps';
      const savedDownloads = [];
      let appearanceRev = 0;
      let sessionModel = { id: 'claude-4', providerID: 'anthropic' };
      const relayWindow = ${options?.smartTitle === 'relay-window' || options?.relayFork === true};
      const connectionId = ${JSON.stringify(options?.localConnection ? 'local' : 'desktop-fixture')};
      const runtimeScope = { hostID: connectionId, lease: 'desktop-lease' };
      const starPrompt = ${JSON.stringify(options?.starPrompt ?? null)};
      const questionAutoDelegate = ${JSON.stringify(options?.questionAutoDelegate === true)};
      const extraSessionCount = ${JSON.stringify(options?.extraSessionCount ?? 0)};
      const pagedSessions = ${JSON.stringify(options?.pagedSessions === true)};
      const pinnedSessions = ${JSON.stringify(options?.pinnedSessions === true)};
      const configSyncDemo = ${JSON.stringify(options?.configSyncDemo === true)};
      const longHistoryCount = ${JSON.stringify(options?.longHistoryCount ?? 0)};
      const streamPromptReply = ${JSON.stringify(options?.streamPromptReply ?? '')};
      let streamReplySeq = 0;
      const createdWriteTool = ${JSON.stringify(options?.createdWriteTool === true)};
      const overwrittenWriteTool = ${JSON.stringify(options?.overwrittenWriteTool === true)};
      const configSyncApplies = [];
      let recentSearches = [];
      let qadRevision = 1;
      let qadPaused = false;
      let qadAutoReplied = false;
      const qadPauseCalls = [];
      let chatStream;
      let globalStream, remoteStream;
      let smartTitleRequests = 0;
      let manualTitleWrites = 0;
      let sessionTitle = 'Desktop smoke session';
      const remoteTarget = { hubId: 'fixture-hub', hostId: 'remote-host', instanceId: 'remote-instance', scopeGeneration: 'remote-scope' };
      let remoteTitleRequestedAt;
      let remoteTitleReads = 0;
      let serverPinnedSessionIds = pinnedSessions ? ['ses_pin_yuri', 'ses_pin_tools'] : [];
      const remoteSession = { id: 'ses_remote', directory: '/remote/repo', title: 'Remote original title', time: { updated: 10 } };
      const emitRemote = payload => player.hostEvent('runtime.events', { ...remoteStream, items: [JSON.stringify({ payload: {
        type: 'yuri:host-event', properties: { ...remoteTarget, generation: 'wire', directory: remoteSession.directory, payload },
      } })] });
      const remoteChildren = ${options?.remoteWork === true} ? Array.from({ length: 7 }, (_, i) => ({
        id: 'worker_' + i, parentID: remoteSession.id, title: 'Remote task ' + i, directory: '/remote/checkout',
      })) : [];
      let remoteBtwCalls = 0;
      const remoteRecovery = ${options?.remoteRecovery === true};
      const laggingTitle = ${options?.smartTitle === 'lagging'};
      const remotePrompt = ${options?.remotePrompt === true};
      const mixedTaskOrder = remotePrompt || laggingTitle || remoteRecovery || ${options?.mixedTaskOrder === true};
      const remoteEnabled = mixedTaskOrder || ${options?.smartTitle === 'remote'};
      let remoteFinished = false, failNextSummary = false;
      let remoteSpeechOwner, remoteSpoken = false;
      const fixtureNow = Date.now();
      const projectOrderActivity = { since: fixtureNow - 1, byId: {} };
      const hubProjectLayout = { hubId: remoteTarget.hubId, order: ['remote-project', 'proj_1'], collapsed: {} };
      const remoteRows = mixedTaskOrder ? [remoteSession, { ...remoteSession, id: 'ses_remote_history', title: 'Remote history' }].map((row, index) => ({
        ...row,
        time: { updated: fixtureNow - 10_000 - index },
        metadata: { yuri: { titleRefresh: { activityUpdatedAt: fixtureNow - (30_000 + index * 30_000) } } },
      })) : [remoteSession];
      const sessionOrder = { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} };
      const scheduleRun = id => ({ id, taskId: 'task_1', projectId: 'proj_1', taskName: 'Digest ' + id,
        status: 'success', trigger: 'scheduled', caller: { kind: 'user' }, sessionId: 'ses_desk_1', directory: '/workspace/yuri',
        startedAt: 1700000000000, finishedAt: 1700000000010, durationMs: 10, error: null });
      const qadSnapshot = () => {
        const now = Date.now();
        return {
          epoch: 'qad-desktop-smoke',
          revision: qadRevision,
          serverNow: now,
          enabled: true,
          delayMs: 30000,
          coverage: { state: 'ready', failedDirectories: [] },
          requests: [
            {
              requestID: 'frm_q1',
              sessionID: 'ses_desk_1',
              directory: '/workspace/yuri',
              questionCount: 1,
              state: qadPaused ? 'paused' : 'counting',
              deadlineAt: qadPaused ? null : now + 26000,
              pauseReason: qadPaused ? 'interaction' : null,
              submittedBy: null,
              resolution: null,
            },
            {
              requestID: 'frm_q2',
              sessionID: 'ses_desk_1',
              directory: '/workspace/yuri',
              questionCount: 1,
              state: qadAutoReplied ? 'settled' : 'paused',
              deadlineAt: null,
              pauseReason: qadAutoReplied ? null : 'goal',
              submittedBy: qadAutoReplied ? 'auto' : null,
              resolution: qadAutoReplied ? 'replied' : null,
            },
          ],
        };
      };
      return {
        call(name, input) {
          if (name === 'desktop.appIcon') {
            console.log('dock-appearance:' + input.dark);
            return null;
          }
          if (${options?.projectArtwork === true} && name === 'resources.read' && input.source?.kind === 'projectIcon') {
            if (input.source.projectID !== 'proj_1' || input.source.updatedAt !== 43) throw new Error('Wrong usage project icon');
            return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPZkAAAAASUVORK5CYII=';
          }
          if (${options?.dictation === true}) {
            if (remoteEnabled && name === 'resources.read' && input.source?.kind === 'projectIcon') {
              const source = input.source;
              if (source.projectID !== 'peer-project' || source.updatedAt !== 42 || Object.keys(remoteTarget).some(key => source.remote?.[key] !== remoteTarget[key])) throw new Error('Wrong project icon owner');
              return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPZkAAAAASUVORK5CYII=';
            }
            if (remoteEnabled && name === 'speech.prepare') {
              if (!input.expectedHost || Object.keys(remoteTarget).some(key => input.remoteTarget?.[key] !== remoteTarget[key])) throw new Error('Wrong playback host');
              remoteSpeechOwner = input.owner;
              return { visible: true, provider: 'volcengine', mode: 'sanitized', rate: 1.25 };
            }
            if (remoteEnabled && name === 'speech.play') {
              remoteSpoken = !!remoteSpeechOwner && input.owner === remoteSpeechOwner && input.rate === 1.25 && input.nodes.join('').includes('Remote needle');
              return new Promise(resolve => { finishSpeech = resolve; });
            }
            if (name === 'speech.stop' && finishSpeech) {
              finishSpeech(true);
              finishSpeech = undefined;
              return true;
            }
            if (name === 'voiceRecognition.capabilities') return { supported: true, providers: ['local', 'volcengine'], streaming: true };
            if (name === 'voiceRecognition.start') {
              if (remoteEnabled && (!remoteSpoken || input.provider !== 'volcengine' || Object.keys(remoteTarget).some(key => input.remoteTarget?.[key] !== remoteTarget[key]))) throw new Error('Wrong voice host');
              const capture = { owner: input.owner, revision: input.revision };
              player.hostEvent('voiceRecognition.partial', { ...capture, text: 'Draft from speech' });
              setTimeout(() => player.hostEvent('voiceRecognition.partial', { ...capture, text: 'Draft from speech continues' }), 700);
              return { ...capture, ok: true, provider: remoteEnabled ? 'volcengine' : 'local' };
            }
            if (name === 'voiceRecognition.finish') return { text: 'Finished speech' };
            if (name === 'voiceRecognition.cancel') return true;
            if (name === 'runtime.request' && input.path === '/api/voice/settings') return { status: 200, body: { sttProvider: 'local', dictationEnabled: !remoteEnabled } };
          }
          if (name === 'runtime.stagePastedAttachments') return { staged: [{ uri: 'local-attachment:11111111-1111-4111-8111-111111111111', name: 'shot.png', mime: 'image/png' }], fallbackPaths: [] };
          if (name === 'runtime.uploadStagedAttachment') return { uri: 'file:///fixture/yuri-prompt-attachments/' + 'a'.repeat(64) + '.png', name: input.name, mime: 'image/png' };
          if (name === 'runtime.stream' && String(input.key || '').startsWith('global')) globalStream = input;
          if ((remoteRecovery || laggingTitle || remotePrompt) && name === 'runtime.stream' && input.key.startsWith('remote-global:')) {
            remoteStream = input;
            player.hostEvent('runtime.event', { ...input, type: 'reconnected' });
          }
          if (name === 'runtime.stream' && String(input.key).startsWith('chat:')) chatStream = input;
          if (starPrompt && name === 'desktop.githubStar') {
            if (input.expectedHost?.lease !== runtimeScope.lease) throw new Error('Unexpected Host scope');
            if (input.action === 'idle') return 15_000;
            if (input.action === 'check') return starPrompt;
            if (input.action === 'star' && starPrompt === 'cli') return 'browser';
            throw new Error('Unexpected GitHub write');
          }
          if (drafts && name === 'draftStorage.read') return drafts.get(input.key) ?? null;
          if (drafts && name === 'draftStorage.write') {
            drafts.set(input.key, input.value);
            return true;
          }
          if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
          if (name === 'authorization.cache.list') return [];
          if (name === 'authorization.cache.retry') return true;
          if (name === 'desktop.localServer.ensure' && connectionId === 'local') {
            return { status: { openCodeReady: true } };
          }
          if (name === 'connection.list') {
            return {
              selected: connectionId,
              runtimeScope,
              connections: [
                { id: connectionId, transportID: 'desktop-fixture-transport', label: 'Local Yuri', url: 'http://127.0.0.1:3456', lastUsedAt: 1, ...(relayWindow ? { transport: 'relay' } : {}) },
                ...(configSyncDemo
                  ? [{ id: 'ssh:dev-box', transportID: 'ssh-dev-box', transport: 'ssh', sshHostId: 'dev-box', label: 'Dev Box', url: 'http://127.0.0.1:43456', lastUsedAt: 2 }]
                  : []),
              ],
            };
          }
          if (configSyncDemo && name === 'connection.activate') {
            const id = String(input?.id ?? '');
            return {
              runtimeScope: { hostID: id, lease: id === 'local' ? 'desktop-lease' : 'remote-lease' },
            };
          }
          if (configSyncDemo && name === 'desktop.ssh.list') {
            return {
              hosts: [{ id: 'dev-box', label: 'Dev Box', host: 'dev.internal', user: 'ops', port: 22, remotePort: 3456, createdAt: 1, updatedAt: 1 }],
              statuses: { 'dev-box': { id: 'dev-box', phase: 'connected', connectionId: 'ssh:dev-box', localPort: 43456, updatedAt: 1 } },
            };
          }
          if (name === 'desktop.ssh.list') {
            return {
              hosts: globalThis.__mockSshHosts ?? [],
              statuses: {},
            };
          }
          if (name === 'desktop.ssh.save') {
            const existing = Array.isArray(globalThis.__mockSshHosts) ? globalThis.__mockSshHosts : [];
            const rawHost = input?.host ?? {};
            const now = Date.now();
            const saved = {
              ...rawHost,
              id: rawHost.id || 'ssh_saved_' + (existing.length + 1),
              createdAt: now,
              updatedAt: now,
            };
            const next = [...existing.filter(item => item.id !== saved.id), saved];
            globalThis.__mockSshHosts = next;
            return { host: saved, hosts: next };
          }
          if (name === 'runtime.stream' || name === 'runtime.stop') return true;
          if (name === 'appearance.reset') return { revision: ++appearanceRev };
          if (name === 'appearance.apply') {
            return {
              uiFontFamily: 'system-ui',
              monoFontFamily: 'monospace',
              assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' },
              unsupportedFonts: [],
            };
          }
          if (name === 'terminal.create') return { sessionId: 'pty_1' };
          if (name === 'terminal.attach' || name === 'terminal.input' || name === 'terminal.resize' || name === 'terminal.close' || name === 'terminal.detach') return true;
          if (name === 'desktop.saveFile') {
            savedDownloads.push({ filename: input?.filename, content: input?.content });
            if (input?.filename !== 'GUIDE.md' || input?.content !== markdownGuide) {
              throw new Error('Unexpected desktop.saveFile payload: ' + JSON.stringify(input));
            }
            if (savedDownloads.length === 2) {
              return { saved: false, cancelled: true };
            }
            return { saved: true, path: '/Users/dev/Downloads/' + input.filename };
          }
          if (remoteEnabled && name === 'runtime.remoteRequest') {
            if (Object.keys(remoteTarget).some(key => input.remoteTarget?.[key] !== remoteTarget[key])) {
              return { status: 403, body: {} };
            }
            const path = input.path;
            if (remotePrompt && path === '/api/yuri/session/ses_remote/next-prompt') return { status: 200, body: { text: 'Remote suggestion' } };
            if ((laggingTitle || remotePrompt) && path === '/subscriptions') {
              const lease = { id: 'title-sub', channelId: 'title-channel', readyGeneration: 'ready' };
              if (!remotePrompt) emitRemote({ type: 'yuri:content-ready', properties: { ...lease, sessionId: remoteSession.id } });
              return { status: 200, body: lease };
            }
            if (remoteChildren.length) {
              if (path === '/api/session/active') return { status: 200, body: { data: Object.fromEntries([remoteSession, ...remoteChildren].map(s => [s.id, { type: 'running' }])) } };
              if (path.startsWith('/api/session?') && path.includes('parentID=')) return { status: 200, body: { data: path.includes('parentID=ses_remote') ? remoteChildren : [] } };
              const child = remoteChildren.find(s => path.split(/[/?]/)[3] === s.id);
              if (child && path.includes('/message?') && path.includes('directory=%2Fremote%2Fcheckout')) return { status: 200, body: { complete: true, data: [
                { id: 'child-answer', type: 'assistant', content: [{ type: 'text', text: 'Reply from the remote checkout' }] },
              ] } };
              if (child) return { status: 200, body: { data: child } };
            }
            if (remoteRecovery && path === '/api/session/active') return { status: 200, body: { data: remoteFinished ? {} : { ses_remote: { type: 'running' } } } };
            if (path === '/api/session/ses_remote/generate' && input.method === 'POST') {
              const prompt = input.body.prompt;
              if (++remoteBtwCalls === 1 && prompt.endsWith('Is the task still running?')) return { status: 200, body: { data: { text: 'Remote answer' } } };
              if (remoteBtwCalls === 2 && prompt.includes('Remote answer') && prompt.endsWith('What remains?')) return { status: 200, body: { data: { text: 'Remote follow-up' } } };
              return { status: 400, body: {} };
            }
            if (path === '/api/voice/settings') return { status: 200, body: { sttProvider: 'volcengine', dictationEnabled: true, configured: true, voiceProvider: 'volcengine', showMessageTTSButtons: true, ttsInputMode: 'sanitized' } };
            if (path.startsWith('/api/session/ses_remote/message')) return { status: 200, body: { complete: true, data: [
              { id: 'remote-msg', type: 'assistant', parentID: 'remote-user', finish: 'stop', content: [
                { type: 'text', text: 'Remote needle' },
                ...remoteChildren.slice(0, 2).map((child, index) => ({ type: 'tool', id: 'task-' + index, name: 'task', state: {
                  status: index ? 'completed' : 'running', input: { description: child.title, subagent_type: 'general' }, metadata: { sessionId: child.id },
                } })),
              ] },
              { id: 'remote-user', type: 'user', text: 'Remote question' },
            ] } };
            if (path.startsWith('/api/yuri/content-search?')) return { status: 200, body: { hits: [{ sessionID: 'ses_remote', messageID: 'remote-msg', directory: remoteSession.directory, title: remoteSession.title, snippet: 'Remote needle', role: 'assistant', createdAt: 12 }] } };
            const goal = goalResponse(input);
            if (goal) return goal;
            if (remoteRecovery && path === '/summaries') {
              if (failNextSummary) { failNextSummary = false; return { status: 503, body: {} }; }
              const sessionStatus = { type: remoteFinished ? 'idle' : 'busy', changedAt: fixtureNow };
              const row = { ...remoteRows[0], title: remoteFinished ? 'Remote completed' : 'Remote running', metadata: { yuri: { sessionStatus } } };
              return { status: 200, body: { hostId: remoteTarget.hostId, stale: false, pinnedSessionIds: [], unread: { sessions: {} },
                directories: [{ directory: row.directory, lastSyncedAt: fixtureNow, sessions: [row] }] } };
            }
            if (mixedTaskOrder && path === '/summaries') return { status: 200, body: { hostId: remoteTarget.hostId, stale: false, projects: [] } };
            if (mixedTaskOrder && path === '/api/yuri/session-index') return { status: 200, body: {
              available: true, revision: 1, pinnedSessionIds: [], directories: [{ directory: '/remote/repo', lastSyncedAt: fixtureNow, hasMore: true,
                sessions: [...remoteRows, { ...remoteSession, id: 'settled', time: { updated: fixtureNow, settled: fixtureNow } }] }],
            } };
            if (mixedTaskOrder && path.startsWith('/api/session?')) return { status: 200, body: { data: [
              ...remoteRows, { ...remoteSession, id: 'settled', title: 'Settled remote' }, { ...remoteSession, id: 'outside-index', title: 'Historical remote' },
            ], cursor: {} } };
            if (mixedTaskOrder && path === '/api/session-folders/order') return { status: 200, body: {
              revision: 2, sessionOrderByScope: { '/remote/repo': input.body?.order ?? [] }, sessionOrderActivityByScope: { '/remote/repo': input.body?.activity ?? {} },
            } };
            if (path.startsWith('/api/git/worktrees?')) return { status: 200, body: [] };
            if (path.startsWith('/api/session?')) return { status: 200, body: { data: remoteRows, cursor: {} } };
            if (path === '/api/yuri/sessions/ses_remote/metadata' && input.method === 'PUT') {
              const refresh = input.body?.patch?.yuri?.titleRefresh;
              if (input.body?.directory !== remoteSession.directory || refresh?.lastAutoTitle !== remoteSession.title || typeof refresh.requestedAt !== 'number') {
                return { status: 400, body: {} };
              }
              remoteTitleRequestedAt = refresh.requestedAt;
              return { status: 200, body: { metadata: { yuri: { titleRefresh: refresh } } } };
            }
            if (path.startsWith('/api/session/ses_remote?') && input.method === 'PATCH') {
              const nextTitle = typeof input.body?.title === 'string' ? input.body.title.trim() : '';
              if (nextTitle) {
                remoteSession.title = nextTitle;
                if (remoteRows[0]) remoteRows[0].title = nextTitle;
              }
              return { status: 200, body: { data: remoteRows[0] ?? remoteSession } };
            }
            if (path === '/api/session/ses_remote?directory=%2Fremote%2Frepo' && remoteTitleRequestedAt) {
              if (++remoteTitleReads === 1) return { status: 200, body: { data: { ...remoteSession, metadata: { yuri: { titleRefresh: { requestedAt: remoteTitleRequestedAt } } } } } };
              remoteSession.title = 'Generated remote title';
              return { status: 200, body: { data: remoteSession } };
            }
            if (laggingTitle && path.startsWith('/api/session/ses_remote?')) return { status: 200, body: { data: { ...remoteRows[0], title: 'Generated remote title' } } };
            if (mixedTaskOrder && path.startsWith('/api/session/ses_remote?')) return { status: 200, body: { data: remoteRows[0] } };
            return { status: 404, body: {} };
          }
          if (name !== 'runtime.request') return null;

          const p = input.path;
          const goal = goalResponse(input);
          if (goal) return goal;
          let body = {};
          if (remoteEnabled && p === '/api/hosts') {
            body = {
              supported: true, hubId: remoteTarget.hubId,
              hosts: [{ id: remoteTarget.hostId, instanceId: remoteTarget.instanceId, scopeGeneration: remoteTarget.scopeGeneration, generation: 'wire', name: 'Remote Host', source: 'relay', state: 'connected' }],
              projects: [{ id: 'remote-project', hostId: remoteTarget.hostId, remoteProjectId: 'peer-project', path: '/remote/repo', remoteState: 'ok', ...(${options?.dictation === true} ? { iconImage: { updatedAt: 42, mime: 'image/png', source: 'custom' } } : {}) }],
            };
          } else if (configSyncDemo && p === '/api/yuri/config-sync/remote/dev-box/inspect') {
            const dir = input.body?.direction === 'pull' ? 'pull' : 'push';
            body = {
              connectionId: 'ssh:dev-box',
              direction: dir,
              sourceInventory: {
                files: [
                  { path: dir === 'push' ? 'opencode.jsonc' : 'opencode.json', bytes: 256 },
                  { path: 'AGENTS.md', bytes: 80 },
                ],
                directories: [{ path: 'skills', fileCount: 2, bytes: 1024 }],
                agentsRoot: { fileCount: 3, bytes: 2048 },
                providerCredentials: { count: 1, providers: ['openai'] },
                magpie: { configured: true, fileCount: 1, bytes: 320 },
              },
              destinationExisting: dir === 'push' ? ['opencode.json', 'AGENTS.md'] : ['AGENTS.md'],
              destinationAgentsRootExists: false,
              destinationProviderCredentialsExists: false,
              destinationMagpieExists: false,
              runs: configSyncApplies,
            };
          } else if (configSyncDemo && p === '/api/yuri/config-sync/remote/dev-box/apply') {
            const run = {
              id: 'sync-smoke-' + (configSyncApplies.length + 1),
              instanceId: 'ssh:dev-box',
              direction: input.body?.direction === 'pull' ? 'pull' : 'push',
              status: 'success',
              startedAt: Date.now() - 50,
              endedAt: Date.now(),
              summary: {
                files: Array.isArray(input.body?.selections?.files) ? input.body.selections.files.length : 0,
                directories: Array.isArray(input.body?.selections?.directories) ? input.body.selections.directories.length : 0,
                agentsRoot: input.body?.selections?.agentsRoot === true,
                providerCredentials: input.body?.selections?.providerCredentials === true,
                magpie: input.body?.selections?.magpie === true,
              },
            };
            configSyncApplies.unshift(run);
            body = { ok: true, syncRunId: run.id, run, runs: configSyncApplies };
          } else if (p === '/api/config/settings') {
            if (mixedTaskOrder && input.body?.promoteProjects) {
              Object.assign(projectOrderActivity.byId, input.body.promoteProjects.activity);
              hubProjectLayout.order.sort((a, b) => (projectOrderActivity.byId[b] || 0) - (projectOrderActivity.byId[a] || 0));
            }
            if (input.method === 'PUT' && Array.isArray(input.body?.recentSearches)) recentSearches = [...input.body.recentSearches];
            body = { recentSearches: [...recentSearches], ...${JSON.stringify(options?.leaderKey ? { shortcutOverrides: { leader_key: options.leaderKey } } : {})}, projects: [
              { id: 'proj_1', name: 'Yuri Workspace', path: '/workspace/yuri', ...(${options?.projectArtwork === true} ? { iconImage: { updatedAt: 43, mime: 'image/png', source: 'custom' } } : {}) },
              ...(pinnedSessions ? [{ id: 'proj_2', name: 'Tools Workspace', path: '/workspace/tools' }] : []),
            ], ...(mixedTaskOrder ? { hubProjectLayout, projectOrderActivity } : {}) };
          } else if (p === '/api/agent' || p === '/api/agent?location%5Bdirectory%5D=%2Fworkspace%2Fyuri') {
            body = { data: [{ name: p === '/api/agent' ? 'global-agent' : 'project-agent', mode: 'primary' }] };
          } else if (p.startsWith('/api/config/agents/metadata')) {
            body = { agents: { 'global-agent': { scope: 'user' }, 'project-agent': { scope: 'project' } } };
          } else if (p.startsWith('/api/config/agents/project-agent/config')) {
            body = { scope: 'project', source: 'json', config: {} };
          } else if (p === '/api/config/plugins') {
            body = { entries: [{ id: 'fixture-plugin', spec: 'fixture-plugin', scope: 'user', options: { enabled: true } }], files: [] };
          } else if (p === '/api/config/plugins/entry/fixture-plugin' && input.method === 'PATCH') {
            if (input.body?.scope !== 'user' || input.body?.options?.enabled !== false || Object.keys(input.body).length !== 2) {
              return { status: 400, body: { error: 'Unexpected plugin options patch' } };
            }
            body = { ok: true };
          } else if (p === '/api/plugin') {
            body = { data: [] };
          } else if (p.startsWith('/api/config/plugins/registry?')) {
            body = { results: [] };
          } else if (p === '/api/yuri/swarm/status') {
            body = {
              available: true,
              connected: false,
              workspaceReady: false,
              accountState: 'signed_out',
              membershipEpoch: 0,
              devices: [],
            };
          } else if (p === '/api/yuri/swarm/account/redeemLoginTicket' && input.method === 'POST') {
            body = {
              state: 'pending',
              accountId: 'alice',
              networkId: 'net-1',
              joinRequest: {
                requestId: 'jr-deeplink-1',
                appId: 'yuri',
                networkId: 'net-1',
                deviceIdentity: 'dev-b',
                displayName: input.body?.displayName || 'Desk',
                expiresAt: Date.now() + 120_000,
              },
            };
          } else if (p === '/api/yuri/session-index') {
            body = {
              available: true,
              ...(serverPinnedSessionIds.length > 0 || pinnedSessions ? { pinnedSessionIds: [...serverPinnedSessionIds] } : {}),
              directories: [{
                directory: '/workspace/yuri',
                ...(pagedSessions ? { hasMore: true, nextCursor: 'cur_page_2' } : {}),
                sessions: [
                  ...createdSessions,
                  { id: 'ses_desk_1', title: sessionTitle, model: { providerID: 'magpie-agy-tui', id: 'gemini-4-neon' }, time: { updated: mixedTaskOrder ? fixtureNow : Date.now() } },
                  { id: 'ses_desk_run', title: 'Live running task', time: { updated: Date.now() - 120_000 } },
                  ...(pinnedSessions ? [{ id: 'ses_pin_yuri', title: 'Review changes', metadata: { branch: 'main' }, time: { created: Date.now() - 1000, updated: Date.now() - 1000 } }] : []),
                  ...Array.from({ length: extraSessionCount }, (_, idx) => ({
                    id: 'ses_scroll_' + (idx + 1),
                    title: 'Sidebar scroll item ' + (idx + 1),
                    time: { updated: Date.now() - (idx + 3) * 60_000 },
                  })),
                  { id: 'ses_desk_settled', title: 'Settled archive task', time: { updated: Date.now() - 3_600_000, settled: Date.now() - 1_800_000 } },
                ],
              }, ...(${options?.relayFork === true} ? [{
                directory: '/worktrees/topic/yuri', checkout: { path: '/worktrees/topic/yuri', linked: true, branch: 'feat/topic' },
                sessions: [{ id: 'ses_fork', title: 'Topic (fork #1)', fork: { sessionID: 'source' }, projectID: 'repo-id',
                  metadata: { yuri: { workspaceId: 'proj_1' } }, time: { updated: fixtureNow + 10 } }],
              }] : []), ...(pinnedSessions ? [{
                directory: '/workspace/tools',
                sessions: [{ id: 'ses_pin_tools', title: 'Review changes', time: { created: Date.now() - 2000, updated: Date.now() - 2000 } }],
              }] : [])],
            };
          } else if (p.startsWith('/api/yuri/session-index/session/') && p.endsWith('/pin')) {
            const sid = decodeURIComponent(p.slice('/api/yuri/session-index/session/'.length, -'/pin'.length));
            if (input.method === 'POST') {
              if (laggingTitle) {
                emitRemote({ type: 'session.updated', properties: { info: { ...remoteRows[0], title: 'Live remote title', time: { updated: fixtureNow } } } });
                emitRemote({ type: 'session.updated', properties: { info: remoteRows[0] } });
              }
              if (remoteRecovery) {
                remoteFinished = failNextSummary = true;
                emitRemote({ type: 'session.execution.succeeded', properties: { sessionID: remoteSession.id } });
              }
              serverPinnedSessionIds = [sid, ...serverPinnedSessionIds.filter(id => id !== sid)];
              body = {};
            } else if (input.method === 'DELETE') {
              const existed = serverPinnedSessionIds.includes(sid);
              serverPinnedSessionIds = serverPinnedSessionIds.filter(id => id !== sid);
              if (!existed) return { status: 404, body: { error: 'not found' } };
              body = {};
            }
            if (globalStream) {
              player.hostEvent('runtime.event', {
                key: globalStream.key,
                expectedHost: runtimeScope,
                data: JSON.stringify({ type: 'yuri:session-index-changed', properties: { revision: Date.now(), occurredAt: Date.now() } }),
              });
            }
          } else if (p === '/api/session-folders/order') {
            if (input.method === 'POST') {
              const { scopeKey, order, activity } = input.body;
              sessionOrder.sessionOrderByScope[scopeKey] = order;
              sessionOrder.sessionOrderActivityByScope[scopeKey] = activity;
              sessionOrder.revision++;
            }
            body = sessionOrder;
          } else if (p === '/api/yuri/assistants/capability') {
            body = { supported: true, enabled: true };
          } else if (p === '/api/yuri/assistants/snapshot') {
            body = {
              enabled: true,
              revision: 1,
              assistants: [
                ...(${JSON.stringify(options?.pinnedAssistant === true)}
                  ? [{ id: 'bot_desk_pinned', name: 'Pinned Bot', pinnedAt: Date.now() - 1000, effectiveWorkspacePath: '/workspace/yuri', modelID: 'claude-4' }]
                  : []),
                { id: 'bot_desk_1', name: 'Desktop Bot', effectiveWorkspacePath: '/workspace/yuri', modelID: 'claude-4' },
              ],
            };
          } else if (p === '/api/yuri/scheduled-tasks') {
            body = ${options?.invalidSchedules === true} ? { tasks: [{ projectId: '', task: {} }] } : {
              tasks: [
                { projectId: 'proj_1', task: { id: 'task_1', name: 'Daily digest', cron: '0 9 * * *', enabled: true } },
                { projectId: '', task: { id: 'task_global', name: 'Global reminder', enabled: true,
                  schedule: { kind: 'cron', cron: '* * * * *', timezone: 'Asia/Shanghai' },
                  execution: { kind: 'script', source: 'return 1' },
                  state: { lastStatus: 'success', lastRunAt: Date.now() - 120000, nextRunAt: Date.now() - 60000 } } },
              ],
              failedProjectIds: [],
            };
          } else if (p.startsWith('/api/yuri/scheduled-task-runs')) {
            body = { runs: ['first', 'second'].map(scheduleRun), complete: true, nextCursor: null };
          } else if (p.startsWith('/api/yuri/scripts/runs/')) {
            const id = p.split('/').pop();
            body = { run: { ...scheduleRun(id), logs: 'Log for ' + id, trace: [] } };
          } else if (p === '/api/session/active') {
            body = { data: {
              ...(remoteRecovery || (${options?.missedStart === true} && !serverPinnedSessionIds.length) ? {} : { ses_desk_run: { type: 'running' } }),
              ...(pinnedSessions ? { ses_pin_yuri: { type: 'running' } } : {}),
            } };
          } else if (longHistoryCount && p.startsWith('/api/session/ses_desk_run/message')) {
            body = { complete: true, data: [
              { id: 'run_usr_2', type: 'user', text: 'Active navigation prompt' },
              { id: 'run_ast_1', type: 'assistant', parentID: 'run_usr_1', finish: 'stop', content: [{ type: 'text', text: 'First reply' }] },
              { id: 'run_usr_1', type: 'user', text: 'First prompt' },
            ] };
          } else if (p.startsWith('/api/session/ses_link/message')) {
            body = { data: [{ id: 'linked_reply', role: 'assistant', time: { created: Date.now() }, content: [{ type: 'text', text: 'Linked conversation opened' }] }] };
          } else if (p === '/api/session/ses_link?directory=%2Fworkspace%2Ftools' || p === '/api/session/ses_link?directory=%2Fworkspace%2Fyuri') {
            body = { id: 'ses_link', title: 'Linked task', directory: decodeURIComponent(p.split('directory=')[1]) };
          } else if (p.startsWith('/api/session/ses_desk_1/message')) {
            const olderTurns = [];
            for (let i = longHistoryCount; i >= 1; i--) {
              const tall = Array.from({ length: 12 }, (_, k) => 'Line ' + (k + 1) + ' of older assistant reply #' + i + ' with extra prose to force tall virtualized row remeasurement.').join('\\n');
              olderTurns.push(
                { id: 'older_ast_' + i, type: 'assistant', parentID: 'older_usr_' + i, finish: 'stop', content: [{ type: 'text', text: tall }] },
                { id: 'older_usr_' + i, type: 'user', text: 'Older user prompt #' + i },
              );
            }
            body = {
              data: [
                ...sentSessionUsers,
                { id: 'turn_idle_1', type: 'idle', outcome: 'succeeded' },
                {
                  id: 'msg_1',
                  type: 'assistant',
                  parentID: 'msg_user_1',
                  finish: 'stop',
                  snapshot: { start: 'snap_a', end: 'snap_b', files: ['snapshot-only.ts'] },
                  content: [
                    ...(createdWriteTool ? [{
                      type: 'tool',
                      id: 'tool_write_new',
                      name: 'write',
                      executed: true,
                      state: {
                        status: 'completed',
                        input: {
                          path: '/external/worktree/oauth.ts',
                          content: 'export const oauth = true;\\nexport const scope = "read";\\n',
                        },
                        content: [{ type: 'text', text: 'Created file successfully: /external/worktree/oauth.ts' }],
                        metadata: { truncated: false },
                      },
                    }] : []),
                    ...(overwrittenWriteTool ? [{
                      type: 'tool',
                      id: 'tool_write_overwrite',
                      name: 'write',
                      executed: true,
                      state: {
                        status: 'completed',
                        input: {
                          path: '/workspace/yuri/nsh.json',
                          content: '{\\n  "name": "BetterMac",\\n  "version": "1.0.0"\\n}\\n',
                        },
                        content: [{ type: 'text', text: 'Wrote file successfully: nsh.json' }],
                        metadata: { truncated: false },
                      },
                    }] : []),
                    { type: 'text', text: sent && !${!!options?.completedSteps} ? 'Desktop reply received' : ${JSON.stringify(options?.replyMarkdown ?? 'Welcome to Yuri Desktop NSH')} },
                  ],
                },
                ...Array.from({ length: ${JSON.stringify(options?.completedSteps ?? 0)} }, (_, i) => ({
                  id: 'completed_step_' + i, type: 'assistant', parentID: 'msg_user_1', finish: 'tool-calls',
                  content: [{ type: 'reasoning', text: 'Completed reasoning ' + i }],
                })),
                {
                  id: 'msg_user_1',
                  type: 'user',
                  text: 'Update snapshot file',
                },
                ...olderTurns,
              ],
              complete: true,
            };
          } else if (p.startsWith('/api/session/ses_desk_1/diff')) {
            body = {
              data: [
                {
                  file: 'snapshot-only.ts',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                  patch: '@@ -1,1 +1,1 @@\\n-export const turnSnap = 1;\\n+export const turnSnap = 2;\\n',
                },
              ],
            };
          } else if (p.startsWith('/api/yuri/sessions/ses_desk_1/changes')) {
            body = {
              files: [
                {
                  file: 'snapshot-only.ts',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                },
              ],
              diff: {
                file: 'snapshot-only.ts',
                status: 'modified',
                patch: '@@ -1,1 +1,1 @@\\n-export const turnSnap = 1;\\n+export const turnSnap = 2;\\n',
              },
            };
          } else if (questionAutoDelegate && p === '/api/question-auto-delegate') {
            body = qadSnapshot();
          } else if (questionAutoDelegate && p === '/api/question-auto-delegate/requests/frm_q1/pause' && input.method === 'POST') {
            qadPauseCalls.push(input.body);
            qadPaused = true;
            qadRevision += 1;
            body = { outcome: 'paused', snapshot: qadSnapshot() };
            if (globalStream) {
              setTimeout(() => {
                qadAutoReplied = true;
                qadRevision += 1;
                player.hostEvent('runtime.event', {
                  key: globalStream.key,
                  expectedHost: globalStream.expectedHost,
                  data: JSON.stringify({
                    directory: '/workspace/yuri',
                    payload: { type: 'yuri:question-auto-delegate-changed', properties: { epoch: 'qad-desktop-smoke', revision: qadRevision } },
                  }),
                });
              }, 80);
            }
          } else if (questionAutoDelegate && p.includes('/form')) {
            body = {
              data: [
                {
                  id: 'frm_q1',
                  sessionID: 'ses_desk_1',
                  title: '',
                  metadata: { kind: 'question' },
                  fields: [{
                    key: 'q0',
                    type: 'string',
                    title: 'Storage',
                    description: 'Choose storage backend',
                    options: [
                      { label: 'SQLite (Recommended)', value: 'sqlite', description: 'Keep transactional index' },
                      { label: 'JSON file', value: 'json' },
                    ],
                  }],
                },
                {
                  id: 'frm_q2',
                  sessionID: 'ses_desk_1',
                  title: '',
                  metadata: { kind: 'question' },
                  fields: [{
                    key: 'q0',
                    type: 'string',
                    title: 'Deploy',
                    description: 'Ship automatically?',
                    options: [{ label: 'Yes', value: 'yes' }],
                  }],
                },
              ],
            };
          } else if (p.startsWith('/api/session/ses_desk_1/inbox') || p.includes('/permission') || p.includes('/form')) {
            body = { data: [] };
          } else if (p === '/api/yuri/session/ses_desk_1/next-prompt') {
            body = { text: nextPrompt };
          } else if (p.startsWith('/api/session/ses_desk_1/prompt')) {
            nextPrompt = '';
            sent = true;
            sentSessionUsers.unshift({ id: input.body.id, type: 'user', text: input.body.text, files: input.body.files });
            if (streamPromptReply && chatStream) {
              const { key, ownerID, expectedHost } = chatStream;
              const userId = input.body.id;
              const replySeq = ++streamReplySeq;
              const asstId = 'asst_stream_' + replySeq;
              const replyText = replySeq === 1 ? streamPromptReply : streamPromptReply + '_' + replySeq;
              const emitPayload = payload => player.hostEvent('runtime.event', {
                key, ownerID, expectedHost,
                data: JSON.stringify({ directory: '/workspace/yuri', payload }),
              });
              setTimeout(() => {
                emitPayload({ type: 'session.status', properties: { sessionID: 'ses_desk_1', status: { type: 'busy' } } });
                emitPayload({ type: 'message.updated', properties: { info: { id: userId, sessionID: 'ses_desk_1', role: 'user', time: { created: Date.now() } } } });
              }, 40);
              setTimeout(() => {
                const now = Date.now();
                sentSessionUsers.unshift({
                  id: asstId,
                  type: 'assistant',
                  parentID: userId,
                  finish: 'stop',
                  modelID: 'claude-4',
                  providerID: 'anthropic',
                  time: { created: now, completed: now + 180 },
                  content: [{ type: 'text', text: replyText }],
                });
                emitPayload({ type: 'message.updated', properties: { info: { id: asstId, sessionID: 'ses_desk_1', parentID: userId, role: 'assistant', modelID: 'claude-4', providerID: 'anthropic', time: { created: now } } } });
                emitPayload({ type: 'message.part.updated', properties: { part: { id: 'p_' + asstId, sessionID: 'ses_desk_1', messageID: asstId, type: 'text', text: replyText } } });
              }, 220);
              setTimeout(() => {
                const now = Date.now();
                emitPayload({ type: 'message.updated', properties: { info: { id: asstId, sessionID: 'ses_desk_1', parentID: userId, role: 'assistant', modelID: 'claude-4', providerID: 'anthropic', finish: 'stop', time: { created: now - 180, completed: now } } } });
                emitPayload({ type: 'session.status', properties: { sessionID: 'ses_desk_1', status: { type: 'idle' } } });
              }, 420);
            }
            const suggest = input.body.text === 'Check the implementation';
            if ((starPrompt || suggest) && chatStream) {
              const { key, ownerID, expectedHost } = chatStream;
              if (suggest) player.hostEvent('runtime.event', { key, ownerID, expectedHost, type: 'reconnected' });
              const emit = (type, id, sessionID) => player.hostEvent('runtime.event', {
                key, ownerID, expectedHost,
                data: JSON.stringify({ directory: '/workspace/yuri', payload: { type, id, properties: { sessionID } } }),
              });
              setTimeout(() => {
                emit('session.execution.succeeded', input.body.id, 'ses_desk_1');
                emit('session.execution.succeeded', input.body.id, 'ses_desk_1');
                emit('session.execution.succeeded', input.body.id + '-background', 'ses_desk_run');
                emit('session.idle', input.body.id + '-idle', 'ses_desk_1');
                if (suggest) {
                  nextPrompt = 'Run the regression tests';
                  if (relayWindow) {
                    player.hostEvent('runtime.events', { ...globalStream, items: [JSON.stringify({
                      type: 'yuri:session-next-prompt-changed', properties: { sessionID: 'ses_desk_1' },
                    })] });
                  } else emit('yuri:session-next-prompt-changed', input.body.id + '-suggestion', 'ses_desk_1');
                }
              }, suggest ? 650 : 120);
            }
            body = { id: input.body.id, sessionID: 'ses_desk_1', type: 'user', payload: { text: input.body.text } };
            if (${promptDelayMs} > 0) {
              const delayed = { status: 200, body };
              return new Promise(resolve => setTimeout(() => resolve(delayed), ${promptDelayMs}));
            }
          } else if (p.startsWith('/api/session/ses_desk_1/model')) {
            if (input.body?.model) {
              sessionModel = {
                id: input.body.model.id,
                providerID: input.body.model.providerID,
                ...(input.body.model.variant ? { variant: input.body.model.variant } : {}),
              };
            }
            body = { ok: true, model: sessionModel };
          } else if (p === '/api/yuri/sessions/other_archive/archive' && input.method === 'PUT' && input.body?.archivedAt === 0 && input.body?.directory === '/workspace/other') {
            body = { session: { id: 'other_archive', directory: '/workspace/other', time: { updated: Date.now() } } };
          } else if (p.startsWith('/api/session/wt_archived_early/message')) {
            body = {
              data: [
                { id: 'arch_msg_1', role: 'user', time: { created: Date.now() - 260_000 }, content: [{ type: 'text', text: 'Archived preview prompt' }] },
                { id: 'arch_msg_2', role: 'assistant', time: { created: Date.now() - 255_000 }, content: [{ type: 'text', text: 'Archived preview reply' }] },
              ],
            };
          } else if (p === '/api/session/wt_archived_early' || p.startsWith('/api/session/wt_archived_early?')) {
            body = {
              id: 'wt_archived_early',
              title: 'Early archived session',
              location: { directory: '/workspace/yuri' },
              time: { updated: Date.now() - 300_000, archived: Date.now() - 250_000 },
            };
          } else if (${options?.smartTitle === 'local'} && p === '/api/yuri/sessions/ses_desk_1/metadata' && input.method === 'PUT') {
            const refresh = input.body?.patch?.yuri?.titleRefresh;
            if (manualTitleWrites || input.body?.directory !== '/workspace/yuri' || refresh?.lastAutoTitle !== 'Desktop smoke session' || typeof refresh.requestedAt !== 'number') {
              return { status: 400, body: { error: 'Unexpected smart title request' } };
            }
            if (++smartTitleRequests === 1) return { status: 503, body: {} };
            sessionTitle = 'Title generated from the conversation';
            const { key, ownerID, expectedHost } = globalStream;
            player.hostEvent('runtime.event', {
              key, ownerID, expectedHost,
              data: JSON.stringify({ directory: '/workspace/yuri', payload: { type: 'session.renamed', properties: { sessionID: 'ses_desk_1', title: sessionTitle } } }),
            });
            body = { metadata: {} };
          } else if (p === '/api/session/ses_desk_1' || p.startsWith('/api/session/ses_desk_1?')) {
            if (input.method === 'PATCH' && input.body?.title) manualTitleWrites++;
            body = { data: { id: 'ses_desk_1', title: relayWindow ? 'Updated relay title' : sessionTitle, location: { directory: '/workspace/yuri' }, execution: { type: 'idle' }, model: sessionModel, agent: 'build', contextUsage: { percentage: 24, totalTokens: 48000, contextLimit: 200000 } } };
          } else if (p.startsWith('/api/config/catalog/providers')) {
            body = {
              schemaVersion: 1,
              providers: [
                { id: 'anthropic', name: 'Anthropic', models: { 'claude-4': { id: 'claude-4', name: 'Claude 4' } } },
                { id: 'openai', name: 'OpenAI', models: { 'gpt-5': { id: 'gpt-5', name: 'GPT 5' } } },
              ],
            };
          } else if (p.startsWith('/api/config/models/preferences') || p.startsWith('/api/yuri/model-preferences')) {
            body = { favorites: [], recents: [] };
          } else if (p.startsWith('/api/agent?')) {
            body = { data: [{ id: 'build', name: 'Build', mode: 'primary' }, { id: 'plan', name: 'Plan', mode: 'primary' }] };
          } else if (p.startsWith('/api/command')) {
            body = { data: [] };
          } else if (p === '/api/session' && (input.method || 'GET') === 'POST') {
            createdSessionSeq += 1;
            const id = 'ses_desk_new_' + createdSessionSeq;
            const title = 'Created desktop session ' + createdSessionSeq;
            const dir = input.body?.location?.directory || '/workspace/yuri';
            const now = Date.now();
            createdSessions.unshift({ id, title, time: { created: now, updated: now } });
            createdMessagesBySession[id] = [];
            const res = { status: 200, body: { data: { id, title, location: { directory: dir }, time: { created: now, updated: now } } } };
            if (${createSessionDelayMs} > 0) {
              return new Promise(resolve => setTimeout(() => resolve(res), ${createSessionDelayMs}));
            }
            return res;
          } else if (/^\\/api\\/session\\/ses_desk_new_\\d+\\/prompt/.test(p) && (input.method || 'GET') === 'POST') {
            const sid = p.split('/')[3];
            createdMessagesBySession[sid] = createdMessagesBySession[sid] || [];
            createdMessagesBySession[sid].unshift({ id: input.body.id, type: 'user', text: input.body.text });
            body = { id: input.body.id, sessionID: sid, type: 'user', payload: { text: input.body.text } };
          } else if (/^\\/api\\/session\\/ses_desk_new_\\d+\\/(agent|model)/.test(p) && (input.method || 'GET') === 'POST') {
            body = { ok: true };
          } else if (/^\\/api\\/session\\/ses_desk_new_\\d+\\/message/.test(p)) {
            const sid = p.split('/')[3];
            body = { data: createdMessagesBySession[sid] || [] };
          } else if (/^\\/api\\/session\\/ses_desk_new_\\d+\\/inbox/.test(p)) {
            body = { data: [] };
          } else if (/^\\/api\\/session\\/ses_desk_new_\\d+(\\?|$)/.test(p)) {
            const sid = p.split('/')[3].split('?')[0];
            const found = createdSessions.find(s => s.id === sid);
            body = { data: { id: sid, title: found?.title || sid, execution: { type: 'idle' }, model: sessionModel, agent: 'build' } };
          } else if (p.startsWith('/api/session?') || p.startsWith('/api/yuri/session-index/archives?')) {
            if (pagedSessions && p.includes('directory=%2Fworkspace%2Fyuri') && p.includes('cursor=cur_page_2') && !p.includes('search=')) {
              body = {
                data: [
                  { id: 'ses_older_21', title: 'Older worktree session 21', location: { directory: '/workspace/yuri' }, time: { updated: Date.now() - 86_400_000 } },
                ],
                cursor: {},
              };
            } else if (pagedSessions && p.includes('search=early')) {
              if (p.includes('directory=%2Fworkspace%2Fyuri') && p.includes('cursor=wt_p2')) {
                body = {
                  data: [
                    { id: 'wt_early_page2', title: 'Early worktree page 2 session', location: { directory: '/workspace/yuri' }, time: { updated: Date.now() - 400_000 } },
                  ],
                  cursor: {},
                };
              } else if (p.includes('directory=%2Fworkspace%2Fyuri')) {
                body = {
                  data: [
                    { id: 'wt_archived_early', title: 'Early archived session', location: { directory: '/workspace/yuri' }, time: { updated: Date.now() - 300_000, archived: Date.now() - 250_000 } },
                    ...Array.from({ length: 29 }, (_, idx) => ({
                      id: 'wt_early_' + idx,
                      title: 'Early worktree filler ' + idx,
                      location: { directory: '/workspace/yuri' },
                      time: { updated: Date.now() - (idx + 10) * 1000 },
                    })),
                  ],
                  cursor: { next: 'wt_p2' },
                };
              } else if (p.includes('cursor=global_p2')) {
                body = {
                  data: [
                    { id: 'global_early_page2', title: 'Early global page 2 session', location: { directory: '/other/repo' }, time: { updated: Date.now() - 500_000 } },
                  ],
                  cursor: {},
                };
              } else {
                body = {
                  data: Array.from({ length: 30 }, (_, idx) => ({
                    id: 'global_early_' + idx,
                    title: 'Early other repo ' + idx,
                    location: { directory: '/other/repo' },
                    time: { updated: Date.now() - idx * 1000 },
                  })),
                  cursor: { next: 'global_p2' },
                };
              }
            } else if (p.startsWith('/api/yuri/session-index/archives?')) {
              body = p.includes('cursor=archive-next') ? {
                data: [{ id: 'later', title: 'Previously settled job', location: { directory: '/workspace/yuri' }, time: { settled: 1000 } }], cursor: {},
              } : {
                data: [
                  { id: 'wt_archived_early', title: 'Early archived session', location: { directory: '/workspace/yuri' }, time: { updated: Date.now() - 300_000, archived: Date.now() - 250_000 } },
                  { id: 'wt_archived_second', title: 'Second archived session', location: { directory: '/worktrees/topic' }, time: { updated: Date.now() - 900_000, settled: Date.now() - 800_000 }, metadata: { yuri: { workspaceId: 'proj_1', worktree: { branch: 'refs/heads/fix/archive' }, scheduledTask: { taskID: 'job', visible: true } } } },
                  { id: 'other_archive', title: 'Another project', directory: '/workspace/other', time: { archived: Date.now() - 400_000 } },
                ],
                cursor: { next: 'archive-next' },
              };
            } else {
              body = {
                data: p.includes('search=vps')
                  ? [{ id: 'ses_desk_1', title: 'Desktop smoke session', location: { directory: '/workspace/yuri' }, time: { updated: Date.now() } }]
                  : [],
              };
            }
          } else if (p.startsWith('/api/yuri/content-search')) {
            body = {
              hits: p.includes('q=vps')
                ? [{
                    sessionID: 'ses_desk_1',
                    messageID: 'msg_1',
                    role: 'assistant',
                    createdAt: Date.now() - 5000,
                    title: 'Desktop smoke session',
                    directory: '/workspace/yuri',
                    snippet: 'Switched tunnel to vps-us node successfully',
                  }]
                : [],
              index: { phase: 'ready', initializationRequired: false, sessions: 1, messages: 2 },
            };
          } else if (p.startsWith('/api/fs/find')) {
            body = {
              root: '/workspace/yuri',
              count: p.includes('query=vps') ? 1 : 0,
              files: p.includes('query=vps')
                ? [{ path: '/workspace/yuri/vps-config.ts', relativePath: 'vps-config.ts', type: 'file' }]
                : [],
              data: p.includes('query=vps')
                ? [{ path: 'vps-config.ts', type: 'file' }]
                : [],
            };
          } else if (p.startsWith('/api/fs/list')) {
            body = {
              entries: [
                { name: 'index.ts', path: '/workspace/yuri/index.ts', isDirectory: false },
                { name: 'GUIDE.md', path: '/workspace/yuri/GUIDE.md', isDirectory: false },
              ],
            };
          } else if (p.startsWith('/api/fs/read')) {
            body = { content: p.includes('GUIDE.md') ? markdownGuide : savedContent };
          } else if (p === '/api/fs/write') {
            savedContent = input.body.content;
            body = { ok: true };
          } else if (p.startsWith('/api/git/status')) {
            body = pinnedSessions && p.includes('directory=%2Fworkspace%2Ftools')
              ? { isGitRepository: false }
              : { isGitRepository: true, current: 'main', isClean: false, files: [{ path: 'index.ts', index: ' ', working_dir: 'M' }] };
          } else if (p.startsWith('/api/git/file-diff')) {
            body = { original: 'export const answer = 41;\\n', modified: 'export const answer = 42;\\n', isBinary: false };
          } else if (p.startsWith('/api/git/diff')) {
            body = { diff: '@@ -1,1 +1,1 @@\\n-export const answer = 41;\\n+export const answer = 42;\\n' };
          } else if (p.startsWith('/api/git/remotes')) {
            body = [];
          } else if (p.startsWith('/api/yuri/assistants/bot_desk_pinned/contact/messages')) {
            body = { messages: [], nextCursor: null, complete: true, generation: 1, revision: 1 };
          } else if (p.startsWith('/api/yuri/assistants/bot_desk_1/contact/messages')) {
            body = { messages: sentContactMessages, nextCursor: null, complete: true, generation: 1, revision: 1 + sentContactMessages.length };
          } else if (p === '/api/yuri/assistants/bot_desk_1/messages') {
            sentContactMessages.push({
              messageID: input.body.messageID,
              role: 'user',
              createdAt: Date.now(),
              parts: input.body.parts ?? [],
            });
            body = { admitted: true, messageID: input.body.messageID };
          } else if (p.startsWith('/api/usage/analytics')) {
            const now = Date.UTC(2026, 11, 7, 12, 0, 0);
            const is30d = p.includes('range=30d');
            const cost = is30d ? 148.5 : 42.25;
            body = {
              summary: {
                costUsd: cost,
                totalTokens: is30d ? 24_000_000 : 6_800_000,
                inputTokens: 2_000_000,
                outputTokens: 800_000,
                reasoningTokens: 200_000,
                cacheReadTokens: 3_800_000,
                cacheWriteTokens: 0,
                cacheHitRate: 0.72,
                sessions: is30d ? 64 : 18,
                turns: is30d ? 410 : 126,
                errors: 0,
                avgTokensPerTurn: 53968,
                avgCostPerSession: 2.35,
                activeDays: 21,
                currentStreakDays: 5,
                longestStreakDays: 12,
              },
              previousPeriod: {
                costUsd: 35,
                totalTokens: 5_200_000,
                sessions: 14,
                turns: 98,
                costDeltaPct: 20.7,
                tokensDeltaPct: 30.8,
                sessionsDeltaPct: 28.6,
                turnsDeltaPct: 28.6,
              },
              buckets: [
                {
                  ts: now - 86400_000,
                  label: '12/6',
                  totalCostUsd: cost * 0.45,
                  totalTokens: 3_000_000,
                  inputTokens: 900_000,
                  outputTokens: 350_000,
                  reasoningTokens: 90_000,
                  cacheReadTokens: 1_660_000,
                  cacheWriteTokens: 0,
                  sessions: 8,
                  turns: 54,
                  breakdown: {
                    anthropic: { costUsd: cost * 0.3, tokens: 2_000_000, sessions: 5, turns: 36 },
                    openai: { costUsd: cost * 0.15, tokens: 1_000_000, sessions: 3, turns: 18 },
                  },
                },
                {
                  ts: now,
                  label: '12/7',
                  totalCostUsd: cost * 0.55,
                  totalTokens: 3_800_000,
                  inputTokens: 1_100_000,
                  outputTokens: 450_000,
                  reasoningTokens: 110_000,
                  cacheReadTokens: 2_140_000,
                  cacheWriteTokens: 0,
                  sessions: 10,
                  turns: 72,
                  breakdown: {
                    anthropic: { costUsd: cost * 0.35, tokens: 2_400_000, sessions: 6, turns: 48 },
                    openai: { costUsd: cost * 0.2, tokens: 1_400_000, sessions: 4, turns: 24 },
                  },
                },
              ],
              series: [
                { key: 'anthropic', label: 'Anthropic' },
                { key: 'openai', label: 'OpenAI' },
              ],
              providers: [
                { id: 'anthropic', label: 'Anthropic', costUsd: cost * 0.65, totalTokens: 4_400_000, sessions: 11, turns: 84, share: 0.65 },
                { id: 'openai', label: 'OpenAI', costUsd: cost * 0.35, totalTokens: 2_400_000, sessions: 7, turns: 42, share: 0.35 },
              ],
              models: [
                { id: 'claude-4-sonnet', label: 'Claude 4 Sonnet', providerId: 'anthropic', providerLabel: 'Anthropic', costUsd: cost * 0.65, totalTokens: 4_400_000, sessions: 11, turns: 84, share: 0.65 },
              ],
              projects: [
                { dir: '/workspace/yuri', label: 'Yuri Workspace', costUsd: cost, totalTokens: 6_800_000, sessions: 18, turns: 126, share: 1 },
              ],
              heatmap: Array.from({ length: 14 }, (_, i) => ({
                date: \`2026-11-\${String(i + 10).padStart(2, '0')}\`,
                costUsd: i * 1.5,
                totalTokens: i * 250_000,
                sessions: i % 4,
                turns: i * 3,
                level: (i % 5),
              })),
              availableFilters: {
                providers: [{ id: 'anthropic', label: 'Anthropic' }, { id: 'openai', label: 'OpenAI' }],
                models: [{ id: 'claude-4-sonnet', label: 'Claude 4 Sonnet' }],
                projects: [{ dir: '/workspace/yuri', label: 'Yuri Workspace' }],
              },
              meta: {
                range: is30d ? '30d' : '7d',
                groupBy: 'provider',
                bucketGranularity: 'day',
                startTs: now - 6 * 86400_000,
                endTs: now,
                sourcesCount: 1,
                lastSyncedAt: now,
                backfilling: false,
                backfillEarliestTs: now - 30 * 86400_000,
                emptyReason: null,
                generatedAt: now,
              },
            };
          } else if (p === '/api/quota/claude') {
            body = {
              providerId: 'claude',
              providerName: 'Claude',
              ok: true,
              configured: true,
              fetchedAt: Date.now(),
              usage: {
                windows: {
                  '5h': { usedPercent: 86, remainingPercent: 14, windowSeconds: 18000, resetAfterSeconds: 4200, resetAt: Date.now() + 4200_000, resetAtFormatted: '19:30', resetAfterFormatted: '1h 10m' },
                },
                models: {
                  'claude-opus-4': {
                    windows: {
                      weekly: { usedPercent: 40, remainingPercent: 60, windowSeconds: 604800, resetAfterSeconds: 86400, resetAt: Date.now() + 86400_000, resetAtFormatted: 'Mon', resetAfterFormatted: '1d' },
                    },
                  },
                },
              },
            };
          } else if (p === '/api/quota/codex') {
            body = {
              providerId: 'codex',
              providerName: 'Codex',
              ok: true,
              configured: true,
              fetchedAt: Date.now(),
              usage: {
                accountLabel: 'demo@example.com',
                windows: {
                  weekly: { usedPercent: 22, remainingPercent: 78, windowSeconds: 604800, resetAfterSeconds: 259200, resetAt: Date.now() + 259200_000, resetAtFormatted: 'Thu', resetAfterFormatted: '3d' },
                },
              },
            };
          } else if (p.startsWith('/api/quota/magpie')) {
            body = { sources: [{ id: 'qa', identified: true, results: [{
              providerId: 'magpie:qa:agy', providerName: 'Antigravity · Magpie', source: 'magpie', sourceId: 'qa',
              ok: true, configured: true, fetchedAt: Date.now(), usage: { windows: {}, accounts: ['first', 'second'].map(id => ({
                id, name: id, user: id + '@example.com', plan: 'Pro', manualRefresh: true,
                windows: { weekly: { usedPercent: 25, remainingPercent: 75, windowSeconds: 604800 } },
              })) },
            }] }] };
          } else if (p.startsWith('/api/quota/')) {
            const id = decodeURIComponent(p.slice('/api/quota/'.length).split('?')[0]);
            body = { providerId: id, providerName: id, ok: true, configured: false, fetchedAt: Date.now(), usage: null };
          } else if (p.startsWith('/api/yuri/usage')) {
            body = { ok: true, providers: [] };
          }
          return { status: 200, body };
        },
      };
    }
    `,
  );

  try {
    const result = macTestDir
      ? (() => {
          const testFile = path.join(macTestDir, 'smoke.test.ts');
          let entryPath = options?.quoteControls
            ? (() => {
                const wrapperPath = path.join(macTestDir, 'quote-entry.tsx');
                writeFileSync(
                  wrapperPath,
                  `import { mount, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeStartup } from ${JSON.stringify(path.join(nshRoot, 'native-startup'))};
import { desktopAddConversationQuote } from ${JSON.stringify(path.join(nshRoot, 'desktop-selection-core'))};
mount(() => (
  <View style={{ flex: 1, position: 'relative' }}>
    <NativeStartup forceDesktop />
    <View style={{ position: 'absolute', top: 0, right: 0, flexDirection: 'row', zIndex: 9999 }}>
      <Button testID="test-stage-quote" style={{ width: 8, height: 8 }} onPress={() => { desktopAddConversationQuote('- TOOL_CHARS = 8_000', undefined, { focusComposer: false }); }} />
      <Button testID="test-stage-quote-2" style={{ width: 8, height: 8 }} onPress={() => { desktopAddConversationQuote('Second quoted passage', undefined, { focusComposer: false }); }} />
    </View>
  </View>
));
`,
                );
                return wrapperPath;
              })()
            : options?.windowModeControls
              ? (() => {
                  const wrapperPath = path.join(macTestDir, 'window-mode-entry.tsx');
                  writeFileSync(
                    wrapperPath,
                    `import { mount, View } from 'nsh';
import { Button } from 'nsh/base';
import { currentWindow } from 'nsh/desktop';
import { NativeStartup } from ${JSON.stringify(path.join(nshRoot, 'native-startup'))};
mount(() => {
  const win = currentWindow();
  return (
    <View style={{ flex: 1, position: 'relative' }}>
      <NativeStartup forceDesktop />
      <View style={{ position: 'absolute', bottom: 0, right: 0, flexDirection: 'row', zIndex: 9999 }}>
        <Button testID="test-enter-fullscreen" style={{ width: 8, height: 8 }} onPress={() => { win.setMode('fullScreen'); }} />
        <Button testID="test-exit-fullscreen" style={{ width: 8, height: 8 }} onPress={() => { win.setMode('normal'); }} />
      </View>
    </View>
  );
});
`,
                  );
                  return wrapperPath;
                })()
            : path.join(nshRoot, 'desktop-test-app.tsx');
          if (draftFile) {
            entryPath = path.join(macTestDir, 'draft-entry.tsx');
            writeFileSync(entryPath, `import { mount, host, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeStartup } from ${JSON.stringify(path.join(nshRoot, 'native-startup'))};
import { installNativeDraftStorage } from ${JSON.stringify(path.join(nshRoot, 'draft-storage'))};
const writes = new Map();
installNativeDraftStorage(async (name, args) => {
  const result = await host.call(name, args);
  if (name === 'draftStorage.write' && result === true) writes.set(args.key, args.value);
  return result;
});
const snapshot = signal('');
mount(() => <View style={{ flex: 1 }}>
  <NativeStartup forceDesktop />
  <View style={{ position: 'absolute', top: 0, right: 0, zIndex: 9999 }}>
    <Button testID="dump-drafts" style={{ width: 8, height: 8 }} onPress={() => snapshot.set('smoke-drafts:' + encodeURIComponent(JSON.stringify([...writes])))} />
    <Text>{snapshot()}</Text>
  </View>
</View>);`);
          }
          writeFileSync(
            testFile,
            `import { expect, open, test } from "nsh/test";
test("steps", async () => {
  const app = await open(${JSON.stringify(entryPath)}, { platform: ${JSON.stringify(options?.platform ?? 'macos')}, width: 1280, height: 800, network: "live", urlScheme: ${JSON.stringify(options?.urlScheme)}${options?.clock ? ', clock: {}' : ''} });
  const TEST_IMAGE_PATH = ${JSON.stringify(imagePath)};
  ${steps}
});
`,
          );
          return spawnSync(
            cli,
            ['test', testFile, '--web-host', hostPath],
            { cwd: nshRoot, encoding: 'utf8', timeout: 60_000 },
          );
        })()
      : spawnSync(
          cli,
          ['test', 'desktop-test-app.tsx', '--web-host', hostPath],
          { cwd: nshRoot, input: steps, encoding: 'utf8', timeout: 60_000 },
        );
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    // The NSH web host has no Node filesystem. Persist its actual writes between CLI processes here.
    if (draftFile && !draftEntries.length) {
      const snapshot = [...(result.stdout + result.stderr).matchAll(/smoke-drafts:(\S+)/g)].at(-1)?.[1];
      if (!snapshot) throw new Error('Missing draft write trace from the first desktop process');
      writeFileSync(draftFile, decodeURIComponent(snapshot));
    }
    return result.stdout + result.stderr;
  } finally {
    rmSync(temp, { recursive: true, force: true });
    if (macTestDir) rmSync(macTestDir, { recursive: true, force: true });
  }
}

describe('Yuri NSH Desktop PC client', () => {
  test('switches from a saved light palette to the default dark palette in General settings', () => {
    const trace = runDesktopSmoke(`
      const key = 'desktop-appearance-v1.main.desktop-fixture-transport';
      const restored = await open(${JSON.stringify(path.join(nshRoot, 'desktop-test-app.tsx'))}, {
        platform: 'macos', width: 1280, height: 800, network: 'live',
        storage: { [key]: JSON.stringify({ codeFontSize: 100, editorFontSize: 13, useSystemTheme: false,
          themeVariant: 'light', lightThemeId: 'jetbrains-light', themeId: 'jetbrains-light' }) },
      });
      await restored.waitFor('id:desktop-sidebar-brand-button');
      await restored.press('id:desktop-sidebar-brand-button');
      await restored.waitFor('id:settings-general-theme-mode-dark');
      const saved = () => JSON.parse(restored.storage()[key]);
      await restored.press('id:settings-general-theme-mode-dark');
      await restored.waitUntil(() => saved().themeVariant === 'dark');
      expect(restored.viewStyle('id:desktop-app-root').backgroundColor).toBe('#1a1a1aff');
      await restored.press('id:settings-general-theme-mode-system');
      await restored.waitUntil(() => saved().useSystemTheme === true);
      await restored.setColorScheme('light');
      await restored.waitUntil(() => restored.viewStyle('id:desktop-app-root').backgroundColor !== '#1a1a1aff');
      expect(saved().lightThemeId).toBe('jetbrains-light');
    `, { platform: 'macos', localConnection: true });
    expect(trace).toMatch(/dock-appearance:false[\s\S]*dock-appearance:true[\s\S]*dock-appearance:false/);
  }, 30000);

  test('outgoing image captions and About controls follow the window palette', () => {
    runDesktopSmoke(`
      await app.waitFor('Desktop smoke session');
      await app.press('Desktop smoke session');
      await app.waitFor('Welcome to Yuri Desktop NSH');
      for (const mode of ['dark', 'light']) {
        await app.press('id:desktop-sidebar-brand-button');
        const button = 'id:settings-general-theme-mode-' + mode;
        await app.waitFor(button);
        await app.press(button);
        await app.waitUntil(() => app.viewStyle('id:desktop-app-root')?.backgroundColor === (mode === 'light' ? '#ffffffff' : '#1a1a1aff'));
        await app.press('id:desktop-settings-nav-about');
        await app.waitFor('id:about-feedback');
        const ink = mode === 'light' ? '#212121ff' : '#dededeff';
        expect(app.spanStyle('id:about-brand-name >> text:Yuri').color).toBe(ink);
        for (const action of ['about-feedback', 'about-clear-cache']) {
          expect(app.viewStyle('id:' + action)?.backgroundColor).toBe(mode === 'light' ? '#0000000b' : '#ffffff11');
        }
        const updateAction = 'id:about-client-check';
        const solidFill = mode === 'light' ? '#f4f4f4ff' : '#2e2e2eff';
        expect(app.viewStyle(updateAction)?.backgroundColor).toBe(solidFill);
        await app.hover(updateAction);
        await app.waitUntil(() => {
          const fill = app.viewStyle(updateAction)?.backgroundColor;
          return fill?.endsWith('ff') && fill !== solidFill;
        });
        await app.press('id:desktop-settings-close');
        await app.waitFor('id:desktop-settings-window', { state: 'gone' });
      }
      const input = 'id:desktop-composer-input';
      await app.paste(input, { files: [TEST_IMAGE_PATH] });
      await app.waitFor('id:desktop-composer-attachments');
      await app.type(input, '这些地方还有残留啊');
      await app.press('id:desktop-composer-send');
      await app.waitFor('id:user-attachments-bubble');
      await app.waitFor('id:session-send-flight', { state: 'gone' });
      const caption = 'id:user-attachments-bubble >> text:这些地方还有残留啊';
      await app.waitFor('Desktop reply received');
      expect(app.accessibility('id:user-attachments-bubble >> id:message-reference-image').name).toBe('shot.png');
      expect(app.texts().some(value => value.includes('a'.repeat(64)))).toBe(false);
      await app.hover('id:user-attachments-bubble >> id:message-reference-image');
      await app.waitFor('id:message-reference-copy-path');
      expect(app.texts()).toContain('/fixture/yuri-prompt-attachments/' + 'a'.repeat(64) + '.png');
      await app.press('id:message-reference-copy-path');
      expect(app.clipboard()).toBe('/fixture/yuri-prompt-attachments/' + 'a'.repeat(64) + '.png');
      await app.hover(input);
      // Pasting the copied raw wire citation back into the composer restores the short image chip + attachment strip.
      await app.paste(input, { text: '[/fixture/yuri-prompt-attachments/' + 'a'.repeat(64) + '.png] 再次粘贴测试' });
      await app.waitFor('id:desktop-composer-attachments');
      expect(app.value(input)).toBe('[image-1.png] 再次粘贴测试');
      await app.clear(input);
      expect(app.spanStyle(caption).color).toBe('#212121ff');
      expect(app.viewStyle('id:user-attachments-bubble').effectiveOpacity).toBe(1);
      await app.setColorScheme('dark');
      expect(app.spanStyle(caption).color).toBe('#212121ff');
      expect(app.viewStyle('id:user-attachments-bubble').backgroundColor).toBe('#f4f4f7ff');
      await app.keyboard.press('mod+/');
      await app.waitUntil(() => app.spanStyle(caption).color === '#dededeff');
      await app.setColorScheme('light');
      expect(app.spanStyle(caption).color).toBe('#dededeff');
      await app.press('id:desktop-nav-assistants');
      await app.waitFor('id:desktop-assistants-create');
      await app.press('id:desktop-assistants-create');
      await app.waitFor('id:bot-editor-scroll');
      const avatar = app.spanStyle('id:bot-editor-scroll >> text:Avatar >> nth=0');
      const random = app.spanStyle('id:bot-editor-scroll >> text:Generate a random avatar');
      expect(avatar.color).toBe(random.color);
    `, { platform: 'macos', localConnection: true, promptDelayMs: 1800, pasteImage: true });
  }, 30000);
  test('services popover selections follow the window appearance when reopened', () => {
    runDesktopSmoke(`
      await app.waitFor('Desktop smoke session');
      for (const mode of ['light', 'dark', 'light']) {
        await app.press('id:desktop-sidebar-brand-button');
        const button = 'id:settings-general-theme-mode-' + mode;
        await app.waitFor(button);
        await app.press(button);
        await app.waitUntil(() => app.viewStyle('id:desktop-app-root')?.backgroundColor === (mode === 'light' ? '#ffffffff' : '#1a1a1aff'));
        await app.press('id:desktop-settings-close');
        await app.waitFor('id:desktop-settings-window', { state: 'gone' });
        expect(app.count('id:desktop-header-host-button')).toBe(0);
        await app.keyboard.press('mod+shift+s');
        await app.keyboard.press('mod+alt+shift+s');
        expect(app.count('id:desktop-services-popover')).toBe(0);
        await app.press('id:desktop-header-more-button');
        await app.waitFor('id:desktop-header-menu-services');
        await app.press('id:desktop-header-menu-services');
        await app.waitFor('id:desktop-services-tab-mcp');
        expect(app.count('id:desktop-services-tab-instance')).toBe(0);
        expect(app.viewStyle('id:desktop-services-tab-mcp')?.backgroundColor).toBe(mode === 'light' ? '#00000013' : '#ffffff1c');
        await app.keyboard.press('escape');
        await app.waitFor('id:desktop-services-popover', { state: 'gone' });
      }
    `, { platform: 'macos', localConnection: true, configSyncDemo: true });
  }, 30000);

  test('the Git sidebar and reopened model picker follow the workspace through opposite color modes', () => {
    runDesktopSmoke(`
      await app.waitFor('Desktop smoke session');
      await app.press('Desktop smoke session');
      await app.waitFor('Welcome to Yuri Desktop NSH');
      await app.press('id:desktop-header-right-panel-button');
      await app.waitFor('index.ts');
      await app.press('id:desktop-right-rail-git');
      await app.waitFor('id:changes-working-index.ts');
      for (const [mode, background, ink] of [['dark','#1a1a1aff','#dededeff'], ['light','#ffffffff','#212121ff'], ['dark','#1a1a1aff','#dededeff']]) {
        await app.press('id:desktop-sidebar-brand-button');
        const button = 'id:settings-general-theme-mode-' + mode;
        await app.waitFor(button);
        await app.press(button);
        await app.waitUntil(() => app.viewStyle('id:desktop-app-root')?.backgroundColor === background);
        await app.press('id:desktop-settings-close');
        await app.waitFor('id:desktop-settings-window', { state: 'gone' });
        expect(app.spanStyle('id:changes-working-index.ts >> text:index.ts').color).toBe(ink);
        await app.press('id:desktop-composer-model-button');
        await app.waitFor('GPT 5');
        expect(app.spanStyle('id:desktop-model-picker-modal >> text:GPT 5').color).toBe(ink);
        await app.keyboard.press('escape');
        await app.waitFor('id:desktop-model-picker-modal', { state: 'gone' });
      }
    `, { platform: 'macos', localConnection: true });
  }, 30000);

  test('isolates the second window palette, brand and typography on the same connection', () => {
    runDesktopSmoke(`
      const first = 'id:desktop-app-root >> nth=0';
      const second = 'id:desktop-app-root >> nth=1';
      const target = second + ' >> id:';
      await app.waitFor(first + ' >> id:desktop-new-session-welcome');
      await app.keyboard.press('mod+shift+n');
      await app.waitFor(target + 'desktop-new-session-welcome');
      await app.press(target + 'desktop-sidebar-brand-button');
      await app.waitFor(target + 'settings-general-theme-mode-dark');
      const background = () => app.viewStyle(second)?.backgroundColor;
      const highlight = () => app.viewStyle(target + 'settings-target-appearance.sidebar-brand')?.backgroundColor;
      const original = app.viewStyle(first)?.backgroundColor;
      await app.keyboard.press('mod+/');
      await app.waitUntil(() => background() === '#ffffffff');
      const lightHighlight = highlight();
      await app.keyboard.press('mod+/');
      await app.waitUntil(() => background() === '#1a1a1aff');
      expect(highlight()).not.toBe(lightHighlight);
      expect(app.viewStyle(first)?.backgroundColor).toBe(original);
      await app.press(target + 'settings-general-theme-mode-light');
      await app.waitUntil(() => background() === '#ffffffff');
      expect(highlight()).toBe(lightHighlight);
      await app.press(target + 'settings-general-theme-mode-dark');
      await app.waitUntil(() => background() === '#1a1a1aff');
      expect(app.viewStyle(first)?.backgroundColor).toBe(original);
      await app.clear(target + 'settings-general-fontSize');
      await app.type(target + 'settings-general-fontSize', '125');
      await app.clear(target + 'settings-basics-sidebarBrandName');
      await app.type(target + 'settings-basics-sidebarBrandName', 'Studio');
      await app.press(target + 'settings-general-save');
      await app.waitFor(target + 'desktop-sidebar-brand-mark', { state: 'gone' });
      await app.waitFor(first + ' >> id:desktop-sidebar-brand-mark');
      await app.press(target + 'desktop-settings-close');
      await app.waitFor(target + 'desktop-settings-window', { state: 'gone' });
      await app.press(target + 'desktop-sidebar-brand-button');
      await app.waitUntil(() => app.value(target + 'settings-general-fontSize') === '125');
    `, { platform: 'windows', localConnection: true });
  }, 65_000);
  test.each([
    ['shortcut', 'await app.keyboard.press("mod+shift+n");'],
    ['Dock menu', 'await app.host.send("test.selectDockNewWindow", {});'],
  ])('keeps workspace content isolated when opening a new window from the %s', (_entry, openWindow) => {
    runDesktopSmoke(`
      const source = "id:desktop-app-root >> nth=0";
      const opened = "id:desktop-app-root >> nth=1";
      const welcome = " >> id:desktop-new-session-welcome";
      const transcript = " >> id:desktop-chat-transcript";
      await app.waitFor("id:desktop-new-session-welcome");
      await app.press("id:desktop-session-row-ses_desk_1");
      await app.waitFor(source + transcript);
      ${openWindow}
      await app.waitUntil(() => app.windowIds().includes("main-2"));
      await app.waitFor(opened + welcome);
      expect(app.layout(opened + transcript)).toBeNull();
      expect(app.layout(source + welcome)).toBeNull();
      expect(app.layout(source + transcript)?.hidden).toBe(false);
      expect(app.viewStyle(opened)?.backgroundColor?.slice(-2)).toBe("ff");
      await app.window("main-2").pressClose();
      await app.waitFor(source + transcript);
      expect(app.layout(opened)).toBeNull();
    `, { platform: 'macos', localConnection: true });
  }, 65_000);

  test('Windows Ctrl+X yields to native cut with a selection and otherwise arms the leader in both composers', () => {
    runDesktopSmoke(`
      const hint = 'id:desktop-leader-key-hint-anchor';
      async function checkCut(input) {
        await app.waitFor(input);
        await app.type(input, 'abc');
        await app.keyboard.press('ctrl+a');
        await app.keyboard.press('ctrl+x');
        expect(app.layout(hint)).toBeNull();
        // Headless NSH supports Select All but leaves native clipboard editing to the OS.
        await app.keyboard.press('a');
        expect(app.value(input)).toBe('a');
        await app.keyboard.press('ctrl+x');
        await app.waitFor(hint);
        expect(app.value(input)).toBe('a');
        await app.keyboard.press('escape');
        await app.waitFor(hint, { state: 'gone' });
      }
      await checkCut('id:desktop-new-session-input');
      await app.press('id:desktop-session-row-ses_desk_1');
      await checkCut('id:desktop-composer-input');
    `, { platform: 'windows', localConnection: true });
  }, 65_000);

  test.each(['macos', 'windows'] as const)('keeps Settings and leader model search focus in the second window on %s', platform => {
    runDesktopSmoke(`
      const first = 'id:desktop-app-root >> nth=0 >> id:';
      const second = 'id:desktop-app-root >> nth=1 >> id:';
      await app.waitFor(first + 'desktop-new-session-welcome');
      await app.keyboard.press('mod+shift+n');
      await app.waitFor(second + 'desktop-new-session-welcome');
      await app.waitUntil(() => app.window('main-2').state()?.focused === true);
      await app.press(second + 'desktop-footer-settings');
      await app.waitFor(second + 'desktop-settings-nav-providers');
      await app.press(second + 'desktop-settings-nav-providers');
      expect(app.layout(first + 'desktop-settings-window')).toBeNull();
      await app.press(second + 'desktop-settings-close');
      await app.waitFor(second + 'desktop-settings-window', { state: 'gone' });
      await app.keyboard.press('mod+x');
      const hint = 'desktop-leader-key-hint-anchor';
      await app.waitFor(second + hint);
      expect(app.layout(first + hint)).toBeNull();
      await app.keyboard.press('m');
      await app.waitFor(second + hint, { state: 'gone' });
      await app.waitFor('id:new-session-selection-search');
      await app.keyboard.press('g');
      await app.waitUntil(() => app.value('id:new-session-selection-search') === 'g');
      expect(app.layout('id:new-session-selection-search >> nth=1')).toBeNull();
      await app.keyboard.press('escape');
      await app.waitFor('id:desktop-new-session-model-picker-modal', { state: 'gone' });
      await app.press(second + 'desktop-session-row-ses_desk_1');
      await app.waitFor(second + 'desktop-chat-transcript');
      await app.keyboard.press('mod+x');
      await app.waitFor(second + hint);
      expect(app.layout(first + hint)).toBeNull();
      await app.keyboard.press('m');
      // Popovers live outside the window's layout tree. Only the second window has a session.
      await app.waitFor('id:model-search');
      await app.keyboard.press('g');
      await app.waitUntil(() => app.value('id:model-search') === 'g');
      expect(app.layout('id:new-session-selection-search')).toBeNull();
      expect(app.value(second + 'desktop-composer-input')).toBe('');
      await app.keyboard.press('escape');
      await app.waitFor('id:desktop-model-picker-modal', { state: 'gone' });
      await app.wait(220);
      await app.keyboard.press('h');
      await app.waitUntil(() => app.value(second + 'desktop-composer-input') === 'h');
      // A printable key without a shortcut must not reach an editable IME target while armed.
      await app.keyboard.press('mod+x');
      await app.waitFor(second + hint);
      await app.keyboard.press('z');
      expect(app.value(second + 'desktop-composer-input')).toBe('h');
      await app.keyboard.press('escape');
      await app.waitFor(second + hint, { state: 'gone' });
      await app.keyboard.press('i');
      await app.waitUntil(() => app.value(second + 'desktop-composer-input') === 'hi');
      await app.keyboard.press('mod+x');
      await app.waitFor(second + hint);
      await app.waitFor(second + hint, { state: 'gone' });
      await app.keyboard.press('j');
      await app.waitUntil(() => app.value(second + 'desktop-composer-input') === 'hij');
      await app.keyboard.press('mod+x');
      await app.keyboard.press('m');
      await app.waitFor('id:model-search');
      await app.keyboard.press('p');
      await app.waitUntil(() => app.value('id:model-search').endsWith('p'));
      expect(app.value(second + 'desktop-composer-input')).toBe('hij');
      await app.keyboard.press('escape');
      await app.waitFor('id:desktop-model-picker-modal', { state: 'gone' });
      await app.keyboard.press('mod+x');
      await app.waitFor(second + hint);
      await app.press(first + 'desktop-sidebar-toggle-button');
      await app.waitUntil(() => app.window('main').state()?.focused === true);
      expect(app.layout(second + hint)).toBeNull();
      await app.keyboard.press('mod+x');
      await app.waitFor(first + hint);
      expect(app.layout(second + hint)).toBeNull();
      await app.keyboard.press('escape');
      await app.waitFor(first + hint, { state: 'gone' });
      await app.window('main-2').pressClose();
    `, { platform, localConnection: true, leaderKey: 'mod+x' });
  }, 65_000);

  test.each(['/workspace/yuri', '/workspace/tools'])('opens a session in %s from an assistant Markdown link', directory => {
    runDesktopSmoke(`
      await app.waitFor('Follow linked conversation');
      await app.press('Follow linked conversation');
      await app.waitFor('Linked conversation opened');
    `, {
      platform: 'macos', localConnection: true, pinnedSessions: true, urlScheme: 'yuri://session/ses_desk_1',
      replyMarkdown: `[Follow linked conversation](${buildDeepLink({ type: 'session', sessionId: 'ses_link', directory })})`,
    });
  }, 65_000);

  test('keeps the source chat visible when the linked session directory does not match', () => {
    runDesktopSmoke(`
      await app.waitFor('Stale conversation link');
      await app.press('Stale conversation link');
      await app.waitFor('Unable to open this conversation. Check the host connection and project path.');
      expect(app.shows('Stale conversation link')).toBe(true);
    `, {
      platform: 'macos', localConnection: true, urlScheme: 'yuri://session/ses_desk_1',
      replyMarkdown: '[Stale conversation link](yuri://session/ses_desk_1?directory=%2Fworkspace%2Ftools)',
    });
  }, 65_000);

  test('opens an external deep link at startup and another in the running workspace', () => {
    const loginLink = buildDeepLink({
      type: 'login',
      login: { issuerId: 'a'.repeat(64), ticket: 'b'.repeat(64) },
    });
    runDesktopSmoke(`
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.openWithUrl("yuri://new-session?directory=%2Fworkspace%2Fyuri&prompt=Draft%20from%20link");
      await app.waitFor("id:desktop-new-session-input");
      await app.waitUntil(() => app.value("id:desktop-new-session-input") === "Draft from link");
      await app.openWithUrl("yuri://settings/providers");
      await app.waitFor("id:desktop-settings-window");
      await app.openWithUrl(${JSON.stringify(loginLink)});
      await app.waitFor("id:desktop-login-redeem-dialog");
      await app.waitFor("id:desktop-login-redeem-confirm-hint");
      expect(app.shows("id:desktop-login-redeem-pending")).toBe(false);
      expect(app.texts().join("\\n")).not.toContain("bbbbbbbbbbbbbbbb");
      await app.press("id:desktop-login-redeem-confirm");
      await app.waitFor("id:desktop-login-redeem-pending");
      await app.waitFor("text:alice · net-1 · jr-deeplink-1");
    `, { platform: 'macos', localConnection: true, urlScheme: 'yuri://session/ses_desk_1' });
  }, 65_000);

  test.each([
    { mode: 'browser', outcome: 'dismisses the browser prompt' },
    { mode: 'cli', outcome: 'opens GitHub after a failed CLI Star' },
    { mode: 'starred', outcome: 'stays hidden if already starred' },
  ] as const)('GitHub Star prompt $outcome after five unique viewed successes', ({ mode }) => {
    const finish = mode === 'starred' ? `
      await app.waitUntil(() => app.storage()["yuri.github-star"] === "dismissed");
      expect(app.shows("id:desktop-github-star")).toBe(false);
    ` : `
      await app.waitFor("id:desktop-github-star-action");
      await app.press("id:desktop-github-star-${mode === 'cli' ? 'action' : 'dismiss'}");
      await app.waitFor("id:desktop-github-star", { state: "gone" });
      await app.waitUntil(() => app.storage()["yuri.github-star"] === "dismissed");
      expect(app.openedUrls()).toEqual(${mode === 'cli' ? '["https://github.com/yee94/yuri"]' : '[]'});
    `;
    runDesktopSmoke(`
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      for (let i = 1; i <= 5; i++) {
        const message = "Star prompt turn " + i;
        await app.type("id:desktop-composer-input", message);
        await app.press("id:desktop-composer-send");
        if (i < 5) {
          await app.waitUntil(() => JSON.parse(app.storage()["yuri.github-star"] ?? "[]").length === i);
          expect(app.shows("id:desktop-github-star")).toBe(false);
        }
      }
      ${finish}
    `, { platform: 'macos', starPrompt: mode });
  }, 60_000);

  test('switches desktop Settings scope next to Close and keeps plugins global', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.press("id:desktop-footer-settings");
      await app.press("id:desktop-settings-nav-agents");
      await app.waitFor("global-agent");
      const scope = "id:desktop-settings-project-scope";
      const close = "id:desktop-settings-close";
      const checkPlacement = () => expect(app.layout(scope).x + app.layout(scope).width <= app.layout(close).x).toBe(true);
      checkPlacement();
      await app.press(scope);
      await app.press("Yuri Workspace");
      await app.waitFor("project-agent");
      await app.press("id:desktop-settings-master-list >> text:project-agent >> nth=0");
      await app.waitFor("id:settings-description");
      checkPlacement();
      await app.type("id:settings-description", "Unsaved draft");
      await app.waitUntil(() => app.enabled(scope));
      const dialogsBefore = app.dialogs().length;
      app.onDialog(() => "Cancel");
      await app.press(scope);
      await app.press("Global");
      expect(app.dialogs().length).toBe(dialogsBefore + 1);
      expect(app.value("id:settings-description")).toContain("Unsaved draft");
      app.onDialog(() => "Discard");
      await app.press(scope);
      await app.press("Global");
      expect(app.dialogs().length).toBe(dialogsBefore + 2);
      await app.waitFor("global-agent");
      await app.waitFor("id:desktop-settings-master-detail-empty");
      await app.press("id:desktop-settings-nav-plugins");
      await app.waitFor("fixture-plugin");
      expect(app.shows(scope)).toBe(false);
      await app.press("fixture-plugin");
      await app.waitFor("id:settings-plugin-options");
      expect(app.value("id:settings-plugin-options")).toContain('"enabled": true');
      await app.type("id:settings-plugin-options", "!");
      await app.waitFor("text:Invalid JSON");
      expect(app.shows("label:Save")).toBe(false);
      await app.clear("id:settings-plugin-options");
      await app.type("id:settings-plugin-options", '{"enabled": false}');
      await app.waitFor("label:Save");
      await app.press("label:Save");
      await app.waitFor("label:Done");
      expect(app.shows(scope)).toBe(false);
    `, { platform: 'macos' });
  }, 60_000);

  test('shows the schedule failure and a separate explanation for an invalid response', () => {
    runDesktopSmoke(`
      await app.waitFor('Yuri Workspace');
      await app.press('id:desktop-nav-assistants');
      await app.press('id:desktop-nav-schedules');
      await app.waitFor('id:desktop-error-toast-description');
      await app.waitFor('Failed to load schedules');
      await app.waitFor('The server returned an incomplete or incorrectly formatted list. Refresh to try again.');
    `, { platform: 'windows', invalidSchedules: true });
  }, 60_000);

  test.each(['windows', 'macos'] as const)('%s opens schedule run details beside history in the editor inspector', platform => {
    runDesktopSmoke(`
      await app.setViewport(1365, 850);
      await app.waitFor('Yuri Workspace');
      await app.press('id:desktop-nav-schedules');
      await app.waitFor('Daily digest');
      await app.waitFor('Global reminder');
      expect(app.layout('id:desktop-error-toast')).toBeNull();
      await app.press('id:desktop-schedules-tab-history');
      await app.waitFor('id:desktop-run-open-first');
      await app.press('id:desktop-run-open-first');
      await app.waitFor('Log for first');
      const panel = app.layout('id:desktop-schedules-inspector');
      const row = app.layout('id:scheduled-run-first');
      expect(panel.x).toBeGreaterThanOrEqual(row.x + row.width);
      expect(app.layout('id:scheduled-run-detail').x).toBeGreaterThanOrEqual(panel.x);
      await app.press('id:desktop-run-open-second');
      await app.waitFor('Log for second');
      await app.waitFor('Log for first', { state: 'gone' });
      await app.press('id:desktop-run-close');
      await app.waitFor('id:desktop-schedules-inspector', { state: 'gone' });
      await app.press('id:desktop-run-open-first');
      await app.waitFor('Log for first');
      await app.press('text:Open session');
      await app.waitFor('Welcome to Yuri Desktop NSH');
    `, { platform });
  }, 60_000);

  test('renders Electron-aligned 3-column layout, opens session, workbench, terminal, views, settings, and command palette', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("Desktop smoke session");

      // Open session from left sidebar and verify transcript
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Toggle Right Workbench Panel -> Files tree -> open index.ts in native Editor
      await app.press("id:desktop-header-right-panel-button");
      await app.waitFor("index.ts");
      await app.press("index.ts");
      await app.waitFor("id:desktop-file-editor-pane");

      // The composer and the right rail both offer access to pending changes.
      await app.waitFor("id:desktop-composer-changes");
      await app.press("id:desktop-right-rail-git");
      await app.waitFor("id:desktop-git-sidebar");
      await app.press("id:changes-working-index.ts");
      await app.waitFor("id:desktop-diff-pane");
      await app.waitFor("id:desktop-diff-layout-toggle");
      await app.waitFor("id:desktop-diff-wrap-toggle");

      // Open historical turn snapshot changes from the transcript card and verify scope selector + snapshot file + snapshot diff text
      await app.waitFor("id:turn-changes-open");
      await app.press("id:turn-changes-open");
      await app.waitFor("id:desktop-diff-scope-selector");
      await app.waitFor("id:desktop-diff-file-header-snapshot-only.ts");
      await app.waitFor("export const turnSnap = 2;");

      // Verify Model picker popover opens and closes cleanly on Escape (matching Electron Popover)
      await app.press("id:desktop-composer-model-button");
      await app.waitFor("id:desktop-model-picker-modal");
      await app.keyboard.press("escape");

      // Toggle Bottom Terminal Dock via Command Palette (matching Electron: no standalone header button)
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.press("id:desktop-palette-item-cmd:toggle-terminal");
      await app.waitFor("id:desktop-terminal-dock");
      await app.press("id:desktop-terminal-close");

      // Switch Sidebar Tasks <-> Projects view and verify running elapsed timer + git branch footer + settled shelf
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor("Live running task");
      await app.waitFor("main");
      await app.waitFor("id:desktop-task-running-elapsed");
      await app.waitFor("id:desktop-sidebar-settled-shelf");
      await app.press("id:desktop-sidebar-settled-toggle");
      await app.waitFor("id:desktop-sidebar-settled-list");
      await app.waitFor("id:desktop-settled-row-ses_desk_settled");
      await app.waitFor("Settled archive task");
      await app.press("id:desktop-sidebar-settled-toggle");
      await app.press("id:desktop-sidebar-view-projects");

      // Switch to Exclusive Primary Views (Assistants, Schedules, Usage)
      await app.press("id:desktop-nav-assistants");
      await app.waitFor("Desktop Bot");
      await app.press("id:desktop-nav-schedules");
      await app.waitFor("Daily digest");
      await app.press("id:desktop-footer-usage");
      await app.waitFor("id:desktop-usage-view");
      await app.waitFor("id:desktop-usage-hero-spend");
      await app.waitFor("id:usage-rank-project-0 >> id:native-project-image");
      await app.waitFor("$42.25");
      await app.waitFor("Anthropic");
      await app.press("id:usage-rank-provider-0");
      await app.waitFor("Claude 4 Sonnet");

      // Switch range (30d) and currency (CNY) on Overview tab
      await app.press("id:desktop-usage-range-30d");
      await app.waitFor("$148.5");
      await app.press("id:desktop-usage-currency-cny");
      await app.waitFor("¥1,077");

      // Verify provider cards, display mode, model expansion and low quota filtering.
      await app.press("id:desktop-usage-tab-limits");
      await app.waitFor("id:desktop-usage-limits-panel");
      await app.waitFor("id:desktop-usage-limit-card-claude");
      await app.waitFor("id:desktop-usage-limit-card-codex");
      await app.waitFor("demo@example.com");
      await app.waitFor("id:desktop-usage-limit-card-magpie:qa:agy");
      await app.waitFor("first@example.com");
      await app.waitFor("second@example.com");
      expect(app.shows("id:desktop-usage-limit-card-magpie:qa:agy-second")).toBe(false);
      await app.press("id:desktop-usage-limit-expand-magpie:qa:agy-second");
      await app.press("id:desktop-usage-limit-expand-magpie:qa:agy-second");
      await app.press("id:desktop-usage-limits-mode-usage");
      await app.press("id:desktop-usage-limit-expand-claude");
      await app.waitFor("claude-opus-4");
      await app.press("id:desktop-usage-limits-filter-low");
      await app.waitFor("id:desktop-usage-limit-card-claude");

      // Open Settings Modal Window
      await app.press("id:desktop-footer-settings");
      await app.waitFor("id:desktop-settings-window");
      await app.press("id:desktop-settings-close");

      // Open Shortcuts Help Dialog
      await app.press("id:desktop-footer-shortcuts");
      await app.waitFor("id:desktop-shortcuts-dialog");
      await app.press("id:desktop-shortcuts-close");

      // Open Command Palette and verify global content search + file search + message navigation
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.type("id:desktop-command-palette-input", "vps");
      await app.waitFor("id:desktop-palette-item-msg:ses_desk_1:msg_1");
      await app.waitFor("Assistant: Switched tunnel to vps-us node successfully");
      await app.press("id:desktop-palette-tab-files");
      await app.waitFor("id:desktop-palette-item-file:/workspace/yuri:vps-config.ts");
      await app.press("id:desktop-palette-tab-sessions");
      await app.press("id:desktop-palette-item-msg:ses_desk_1:msg_1");
      await app.waitFor("id:desktop-command-palette", { state: "gone" });
      await app.waitFor("id:desktop-chat-transcript");
    `, { platform: 'macos', projectArtwork: true });
  }, 60_000);

  test('reopens the command palette on the previous search and replays synced recent searches', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("id:desktop-sidebar");
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      expect(app.shows("id:desktop-palette-recents")).toBe(false);
      await app.type("id:desktop-command-palette-input", "vps");
      await app.waitFor("id:desktop-palette-item-msg:ses_desk_1:msg_1");
      await app.press("id:desktop-palette-tab-sessions");
      await app.press("id:desktop-palette-item-msg:ses_desk_1:msg_1");
      await app.waitFor("id:desktop-command-palette", { state: "gone" });
      await app.waitFor("id:desktop-chat-transcript");

      // Reopening restores the query, the filter and the results.
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      expect(app.value("id:desktop-command-palette-input")).toBe("vps");
      await app.waitFor("id:desktop-palette-item-msg:ses_desk_1:msg_1");
      expect(app.shows("id:desktop-palette-item-cmd:toggle-terminal")).toBe(false);

      // An empty query shows the recorded search; choosing it runs the query again.
      await app.clear("id:desktop-command-palette-input");
      await app.waitFor("id:desktop-palette-recent-vps");
      await app.press("id:desktop-palette-recent-vps");
      expect(app.value("id:desktop-command-palette-input")).toBe("vps");
      await app.waitFor("id:desktop-palette-item-msg:ses_desk_1:msg_1");

      // Removing the last recent search hides the section.
      await app.clear("id:desktop-command-palette-input");
      await app.press("id:desktop-palette-recent-remove-vps");
      await app.waitFor("id:desktop-palette-recents", { state: "gone" });
    `);
  }, 60_000);

  test('opens the archived sessions page from the command palette', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("id:desktop-sidebar");
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.type("id:desktop-command-palette-input", "查看已归档");
      await app.press("id:desktop-palette-item-cmd:open-archived-sessions");
      await app.waitFor("id:desktop-command-palette", { state: "gone" });
      await app.waitFor("id:desktop-settings-window");
      await app.waitFor("Archived sessions");
      await app.press("id:desktop-settings-nav-general");
      await app.press("id:desktop-settings-nav-archived-sessions");
      await app.waitFor("Early archived session");
      await app.waitFor("Second archived session");
      await app.waitFor("id:archived-session-row-wt_archived_early >> id:native-project-image");
      await app.waitFor("id:archived-session-meta-wt_archived_second >> id:native-project-image");
      await app.waitFor("text:fix/archive");
      expect(app.texts().some(text => text.includes('/worktrees/topic'))).toBe(true);
      const other = app.layout("id:archived-session-preview-other_archive");
      const second = app.layout("id:archived-session-preview-wt_archived_second");
      const previewBox = app.layout("id:archived-session-preview-wt_archived_early");
      const restoreBox = app.layout("id:archived-session-restore-wt_archived_early");
      expect(previewBox.y < other.y && other.y < second.y).toBe(true);
      expect(previewBox.x === other.x && other.x === second.x && restoreBox.x > previewBox.x).toBe(true);
      const checkFilterAlignment = () => {
        const search = app.layout('id:archived-sessions-search');
        const filter = app.layout('id:archived-sessions-project-filter');
        expect(filter.height).toBe(search.height);
        expect(filter.y).toBe(search.y);
      };
      checkFilterAlignment();
      await app.hover('id:archived-sessions-project-filter');
      checkFilterAlignment();
      await app.press("id:archived-sessions-project-filter");
      checkFilterAlignment();
      await app.type("label:Search projects...", "Yuri");
      await app.waitFor("role:option[Yuri Workspace] >> id:native-project-image");
      await app.waitFor("role:option[other]", { state: "gone" });
      await app.press("role:option[Yuri Workspace]");
      await app.waitFor("id:archived-sessions-project-filter >> id:native-project-image");
      checkFilterAlignment();
      await app.waitFor("Another project", { state: "gone" });
      expect(app.shows("Second archived session")).toBe(true);
      await app.press("id:archived-sessions-project-filter");
      await app.press("role:option[All projects]");
      await app.waitFor("Another project");
      await app.press("id:archived-session-restore-other_archive");
      await app.waitFor("Another project", { state: "gone" });
      // Search filters sessions inside the project cleanly.
      await app.type("id:archived-sessions-search-input", "fix/archive");
      await app.waitFor("Early archived session", { state: "gone" });
      await app.waitFor("Second archived session");
      await app.press("id:archived-sessions-search-clear");
      await app.type("id:archived-sessions-search-input", "Previously");
      await app.waitFor("Previously settled job");
      await app.press("id:archived-sessions-search-clear");
      await app.waitFor("Early archived session");
      // Clicking preview opens the archived transcript with localized roles and restore button.
      await app.press("id:archived-session-preview-wt_archived_early");
      await app.waitFor("Archived preview prompt");
      await app.waitFor("Archived preview reply");
      await app.waitFor("id:archived-session-restore");
      // Returning from preview keeps the archive accessible.
      await app.press("id:desktop-settings-back");
      await app.waitFor("Early archived session");
      await app.waitFor("Second archived session");
    `, { platform: 'macos', projectArtwork: true });
  }, 60_000);

  test('collapses and reopens sidebar and bottom terminal smoothly without layout conflict', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("id:desktop-sidebar");
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Open Bottom Terminal Dock
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.press("id:desktop-palette-item-cmd:toggle-terminal");
      await app.waitFor("id:desktop-terminal-dock");
      await app.wait(260);

      const openHeader = app.layout("id:desktop-header");
      if (!openHeader || !(openHeader.x > 0 && openHeader.width < 1280)) {
        throw new Error("Expected header to sit beside open sidebar: " + JSON.stringify(openHeader));
      }
      const openTerm = app.layout("id:desktop-terminal-dock");
      if (!openTerm || !(openTerm.height >= 180)) {
        throw new Error("Expected bottom terminal dock to be visible: " + JSON.stringify(openTerm));
      }

      // Close sidebar and terminal back-to-back without waiting between them
      await app.press("id:desktop-sidebar-toggle-button");
      await app.press("id:desktop-terminal-close");
      await app.wait(320);

      const expandedHeader = app.layout("id:desktop-header");
      // Collapsed resizable panels keep a one-point divider on each edge.
      if (!expandedHeader || expandedHeader.x > 1 || expandedHeader.x < 0 || Math.abs(expandedHeader.x + expandedHeader.width - 1280) > 1) {
        throw new Error("Expected header to expand across full width after sidebar close: " + JSON.stringify(expandedHeader));
      }
      const closedSidebar = app.layout("id:desktop-sidebar");
      if (closedSidebar && !closedSidebar.hidden && closedSidebar.width > 0) {
        throw new Error("Expected sidebar to settle hidden after close: " + JSON.stringify(closedSidebar));
      }
      const closedTerm = app.layout("id:desktop-terminal-dock");
      if (closedTerm && !closedTerm.hidden && closedTerm.height > 0) {
        throw new Error("Expected terminal dock to settle hidden after close: " + JSON.stringify(closedTerm));
      }
      const chatRoot = app.layout("id:desktop-chat-transcript");
      if (!chatRoot || !(chatRoot.height > 550)) {
        throw new Error("Expected transcript to reclaim bottom terminal height: " + JSON.stringify(chatRoot));
      }

      // Re-open sidebar and terminal cleanly
      await app.press("id:desktop-sidebar-toggle-button");
      await app.waitFor("id:desktop-sidebar");
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.press("id:desktop-palette-item-cmd:toggle-terminal");
      await app.waitFor("id:desktop-terminal-dock");
      await app.wait(280);

      const restoredHeader = app.layout("id:desktop-header");
      if (!restoredHeader || !(restoredHeader.x > 0 && restoredHeader.width < 1280)) {
        throw new Error("Expected header to shift right when sidebar reopens: " + JSON.stringify(restoredHeader));
      }
      const restoredTerm = app.layout("id:desktop-terminal-dock");
      if (!restoredTerm || !(restoredTerm.height >= 180)) {
        throw new Error("Expected bottom terminal dock to restore full height: " + JSON.stringify(restoredTerm));
      }
    `);
  }, 60_000);

  test('keeps the desktop terminal open during Relay recovery and shows an actual exit', () => {
    runDesktopSmoke(`
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.press("id:desktop-palette-item-cmd:toggle-terminal");
      const surface = "id:desktop-terminal-surface-term-1";
      await app.waitFor(surface);
      await app.waitFor("text:Connecting...", { state: "gone" });

      const terminalEvent = type => app.host.send("terminal.event", {
        sessionId: "pty_1",
        hostID: "desktop-fixture",
        expectedHost: { hostID: "desktop-fixture", lease: "desktop-lease" },
        event: { type },
      });
      await terminalEvent("reconnecting");
      await app.waitFor("Connection lost. Reconnecting…");
      await app.waitFor(surface);
      await app.waitFor("Terminal session ended", { state: "gone" });
      await terminalEvent("ready");
      await app.waitFor("Connection lost. Reconnecting…", { state: "gone" });
      await app.waitFor(surface);
      await terminalEvent("exit");
      await app.waitFor("Terminal session ended");
    `);
  }, 60_000);

  test('supports full keyboard model switching flow via leader chord (auto-focus search and return focus to composer)', () => {
    runDesktopSmoke(`
      await app.waitFor("id:desktop-sidebar");
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Focus composer first via shortcut, then trigger Ctrl+X M chord
      await app.keyboard.press("mod+i");
      await app.keyboard.press("ctrl+x");
      await app.keyboard.press("m");
      await app.waitFor("id:desktop-model-picker-modal");
      await app.waitFor("id:model-search");
      await app.waitFor("GPT 5");

      // Typing immediately goes to model search without clicking it
      await app.keyboard.press("g");
      await app.keyboard.press("p");
      await app.keyboard.press("t");
      await app.waitUntil(() => app.value("id:model-search") === "gpt");
      expect(app.value("id:desktop-composer-input")).toBe("");

      // Press Enter to pick highlighted GPT 5 and close the picker
      await app.keyboard.press("enter");
      await app.waitFor("id:desktop-model-picker-modal", { state: "gone" });
      await app.waitFor("GPT 5");

      // Wait past popover exit transition and verify focus returned to composer input
      await app.wait(220);
      await app.keyboard.press("h");
      await app.keyboard.press("i");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "hi");

      // Re-open with Ctrl+X M, dismiss with Escape, and verify focus returns to composer
      await app.keyboard.press("ctrl+x");
      await app.keyboard.press("m");
      await app.waitFor("id:desktop-model-picker-modal");
      await app.waitFor("id:model-search");
      await app.keyboard.press("escape");
      // Reopen while the previous popover is still fading out.
      await app.keyboard.press("ctrl+x");
      await app.keyboard.press("m");
      await app.wait(50);
      await app.waitFor("id:model-search");
      await app.keyboard.press("g");
      await app.waitUntil(() => app.value("id:model-search") === "g");
      expect(app.value("id:desktop-composer-input")).toBe("hi");
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-model-picker-modal", { state: "gone" });
      await app.wait(220);
      await app.keyboard.press("shift+1");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "hi!");

      // Verify Mod+Shift+M opens & toggles closed and returns focus to composer
      await app.keyboard.press("mod+shift+m");
      await app.waitFor("id:desktop-model-picker-modal");
      await app.waitFor("id:model-search");
      await app.keyboard.press("mod+shift+m");
      await app.waitFor("id:desktop-model-picker-modal", { state: "gone" });
      await app.wait(220);
      await app.keyboard.press("k");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "hi!k");

      // Verify the same keyboard flow on the New Session draft composer
      await app.keyboard.press("mod+n");
      await app.waitFor("id:desktop-new-session-input");
      await app.keyboard.press("ctrl+x");
      await app.keyboard.press("m");
      await app.waitFor("id:desktop-new-session-model-picker-modal");
      await app.waitFor("id:new-session-selection-search");
      await app.waitFor("GPT 5");

      await app.keyboard.press("g");
      await app.keyboard.press("p");
      await app.keyboard.press("t");
      await app.waitUntil(() => app.value("id:new-session-selection-search") === "gpt");
      expect(app.value("id:desktop-new-session-input")).toBe("");

      await app.keyboard.press("enter");
      await app.waitFor("id:desktop-new-session-model-picker-modal", { state: "gone" });
      await app.wait(220);
      await app.keyboard.press("o");
      await app.keyboard.press("k");
      await app.waitUntil(() => app.value("id:desktop-new-session-input") === "ok");

      // The New Session composer owns the same slash and mention popups as a chat
      await app.clear("id:desktop-new-session-input");
      await app.type("id:desktop-new-session-input", "/");
      await app.waitFor("id:desktop-slash-popup");
      await app.waitFor("id:desktop-slash-row-debug");
      await app.clear("id:desktop-new-session-input");
      await app.waitFor("id:desktop-slash-popup", { state: "gone" });
      await app.type("id:desktop-new-session-input", "@");
      await app.waitFor("id:desktop-mention-popup");
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-mention-popup", { state: "gone" });

      // Enter accepts the highlighted row without also sending the draft
      await app.clear("id:desktop-new-session-input");
      await app.type("id:desktop-new-session-input", "/deb");
      await app.waitFor("id:desktop-slash-row-debug");
      await app.keyboard.press("enter");
      await app.waitUntil(() => app.value("id:desktop-new-session-input").trim().endsWith("debug"));
      await app.waitFor("id:desktop-slash-popup", { state: "gone" });
      await app.wait(220);
      expect(app.value("id:desktop-new-session-input").trim().endsWith("debug")).toBe(true);
    `, { platform: 'macos' });
  }, 60_000);

  test('renders Electron-aligned SVG Yuri brand in sidebar topbar, opens General settings on click, and updates live from settings', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("id:desktop-sidebar");
      await app.waitFor("id:desktop-sidebar-brand-button");
      await app.waitFor("id:desktop-sidebar-brand-mark");
      await app.waitFor("id:desktop-sidebar-brand-wordmark");
      expect(app.texts()).not.toContain("Yuri");

      // Clicking the brand opens Settings -> General focused on sidebar-brand
      await app.press("id:desktop-sidebar-brand-button");
      await app.waitFor("id:desktop-settings-window");
      await app.waitFor("id:settings-target-appearance.sidebar-brand");
      await app.waitFor("id:settings-basics-sidebarBrandName");

      // Custom name without Yuri hides both portrait mark and SVG wordmark
      await app.clear("id:settings-basics-sidebarBrandName");
      await app.type("id:settings-basics-sidebarBrandName", "My Studio");
      await app.press("id:settings-general-save");
      await app.waitFor("My");
      await app.waitFor("Studio");
      await app.waitFor("id:desktop-sidebar-brand-mark", { state: "gone" });
      await app.waitFor("id:desktop-sidebar-brand-wordmark", { state: "gone" });

      // Mixed name containing standalone Yuri restores portrait + SVG wordmark beside custom word
      await app.clear("id:settings-basics-sidebarBrandName");
      await app.type("id:settings-basics-sidebarBrandName", "Yee Yuri");
      await app.press("id:settings-general-save");
      await app.waitFor("Yee");
      await app.waitFor("id:desktop-sidebar-brand-mark");
      await app.waitFor("id:desktop-sidebar-brand-wordmark");

      // Whitespace-only brand hides the sidebar brand slot completely (no fallback to Yuri)
      await app.clear("id:settings-basics-sidebarBrandName");
      await app.type("id:settings-basics-sidebarBrandName", "   ");
      await app.press("id:settings-general-save");
      await app.waitFor("id:desktop-sidebar-brand-button", { state: "gone" });

      // Reset restores the default Yuri brand even after hiding the sidebar brand slot
      await app.press("id:settings-reset-sidebarBrandName");
      await app.press("id:settings-general-save");
      await app.waitFor("id:desktop-sidebar-brand-button");
      await app.waitFor("id:desktop-sidebar-brand-mark");
      await app.waitFor("id:desktop-sidebar-brand-wordmark");
      await app.press("id:desktop-settings-close");
    `, { platform: 'macos' });
  }, 60_000);

  test('aligns sidebar brand and collapsed titlebar controls flush left in macOS fullscreen and restores traffic-light clearance on exit', () => {
    runDesktopSmoke(`
      await app.waitFor("id:desktop-sidebar-brand-mark");
      await app.waitFor("id:desktop-nav-new-session");

      const navWindowed = app.layout("id:desktop-nav-new-session");
      const brandMarkWindowed = app.layout("id:desktop-sidebar-brand-mark");
      expect(navWindowed).not.toBeNull();
      expect(brandMarkWindowed).not.toBeNull();
      // Windowed macOS keeps left clearance for traffic lights
      expect(brandMarkWindowed.x).toBeGreaterThan(navWindowed.x + 40);

      // Enter macOS fullscreen: brand aligns flush left with nav row icons (x = nav.x + 8)
      await app.press("id:test-enter-fullscreen");
      await app.waitUntil(() => app.window("main").state()?.mode === "fullScreen");
      await app.waitUntil(() => {
        const nav = app.layout("id:desktop-nav-new-session");
        const mark = app.layout("id:desktop-sidebar-brand-mark");
        return Boolean(nav && mark && Math.abs(mark.x - (nav.x + 8)) <= 1);
      });

      // Collapsing sidebar in fullscreen keeps floating left controls flush left (no traffic-light gap)
      await app.press("id:desktop-sidebar-toggle-button");
      await app.waitFor("id:desktop-sidebar-brand-mark", { state: "gone" });
      await app.waitUntil(() => {
        const controls = app.layout("id:desktop-titlebar-left-controls");
        return Boolean(controls && controls.x <= 20);
      });

      // Exit fullscreen: collapsed controls and expanded brand restore traffic-light clearance
      await app.press("id:test-exit-fullscreen");
      await app.waitUntil(() => app.window("main").state()?.mode === "normal");
      await app.waitUntil(() => {
        const controls = app.layout("id:desktop-titlebar-left-controls");
        return Boolean(controls && controls.x >= 76);
      });

      await app.press("id:desktop-sidebar-toggle-button");
      await app.waitFor("id:desktop-sidebar-brand-mark");
      await app.waitUntil(() => {
        const nav = app.layout("id:desktop-nav-new-session");
        const mark = app.layout("id:desktop-sidebar-brand-mark");
        return Boolean(nav && mark && mark.x > nav.x + 40);
      });
    `, { platform: 'macos', windowModeControls: true });
  }, 60_000);

  test('reorders sidebar sessions with a Windows mouse drag without opening the session', () => {
    runDesktopSmoke(`
      const source = 'id:desktop-session-row-ses_desk_1';
      const target = 'id:desktop-session-row-ses_desk_run';
      await app.waitFor(source);
      await app.waitFor(target);
      const distance = app.layout(target).y - app.layout(source).y;
      expect(distance).toBeGreaterThan(8);
      await app.dragAndHold(source, { y: distance }, { hold: 0 });
      await app.waitFor('id:desktop-sidebar-drag-overlay', { timeout: 1000 });
      await app.drop();
      await app.waitUntil(() => app.layout(source).y > app.layout(target).y, { timeout: 1500 });
      const width = app.layout('id:desktop-header').width;
      await app.keyboard.press('ctrl+minus');
      await app.waitUntil(() => app.layout('id:desktop-header').width > width, { timeout: 1500 });
      await app.dragAndHold(source, { y: app.layout(target).y - app.layout(source).y }, { hold: 0 });
      await app.waitFor('id:desktop-sidebar-drag-overlay', { timeout: 1000 });
      await app.drop();
      await app.waitUntil(() => app.layout(source).y < app.layout(target).y, { timeout: 1500 });
      expect(app.shows('Welcome to Yuri Desktop NSH')).toBe(false);
    `, { platform: 'windows' });
  }, 60_000);

  test('reorders macOS Tasks view sessions after switching sidebar views with recycled list cells', () => {
    runDesktopSmoke(`
      const first = 'id:desktop-session-row-ses_desk_1';
      const second = 'id:desktop-session-row-ses_desk_run';
      const fourth = 'id:desktop-session-row-ses_scroll_2';
      await app.press('id:desktop-sidebar-view-tasks');
      await app.waitFor(first);
      await app.waitFor(fourth);
      // Toggling Tasks -> Projects -> Tasks leaves spare recycled cells parked offscreen in <List>.
      await app.press('id:desktop-sidebar-view-projects');
      await app.waitFor('id:desktop-project-row-proj_1');
      await app.press('id:desktop-sidebar-view-tasks');
      await app.waitFor(first);
      await app.waitFor(fourth);

      const downDistance = app.layout(fourth).y - app.layout(first).y;
      expect(downDistance).toBeGreaterThan(8);
      await app.dragAndHold(first, { y: downDistance }, { hold: 0 });
      await app.waitFor('id:desktop-sidebar-drag-overlay', { timeout: 1000 });
      await app.drop();
      await app.waitUntil(() => app.layout(first).y > app.layout(fourth).y, { timeout: 1500 });

      const upDistance = app.layout(second).y - app.layout(first).y;
      expect(upDistance).toBeLessThan(-8);
      await app.dragAndHold(first, { y: upDistance }, { hold: 0 });
      await app.waitFor('id:desktop-sidebar-drag-overlay', { timeout: 1000 });
      await app.drop();
      await app.waitUntil(() => app.layout(first).y < app.layout(second).y, { timeout: 1500 });
      expect(app.shows('Welcome to Yuri Desktop NSH')).toBe(false);
    `, { platform: 'macos', extraSessionCount: 120 });
  }, 60_000);

  test('leaves Windows caption buttons to the host across views and keeps Ctrl shortcuts', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("id:desktop-app-menu-button");
      const checkCaption = (id) => {
        expect(app.layout("id:desktop-windows-window-controls")).toBeFalsy();
        const button = app.layout("id:" + id);
        expect(button.x + button.width).toBeLessThanOrEqual(1280 - 3 * 46);
      };
      checkCaption("desktop-header-right-panel-button");
      checkCaption("desktop-header-more-button");
      await app.press("id:test-enter-fullscreen");
      await app.waitUntil(() => app.window("main").state()?.mode === "fullScreen");
      await app.waitUntil(() => app.layout("id:desktop-header-more-button").x > 1280 - 3 * 46);
      await app.press("id:test-exit-fullscreen");
      await app.waitUntil(() => app.window("main").state()?.mode === "normal");

      // Open session and verify Ctrl+P command palette (Windows Mod = Ctrl)
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      checkCaption("desktop-header-right-panel-button");
      checkCaption("desktop-header-more-button");
      await app.keyboard.press("ctrl+p");
      await app.waitFor("id:desktop-command-palette");
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-command-palette", { state: "gone" });

      // The session header spans both panes. Panel actions stay below native caption buttons.
      const checkPanel = () => {
        checkCaption("desktop-header-right-panel-button");
        checkCaption("desktop-header-more-button");
        const header = app.layout("id:desktop-header");
        expect(header.x + header.width).toBe(1280);
        for (const id of ["desktop-workbench-close", "desktop-workbench-expand", "desktop-right-rail-files"]) {
          expect(app.layout("id:" + id).y).toBeGreaterThanOrEqual(header.y + header.height);
        }
      };
      await app.press("id:desktop-header-right-panel-button");
      await app.waitFor("index.ts");
      checkPanel();
      const originalWidth = app.layout("id:desktop-workbench").width;
      await app.press("id:desktop-workbench-expand");
      await app.waitUntil(() => app.layout("id:desktop-workbench").width > originalWidth);
      checkPanel();
      await app.press("id:desktop-workbench-close");
      await app.waitFor("id:desktop-workbench-close", { state: "gone" });
      checkCaption("desktop-header-right-panel-button");

      // Exclusive views also leave the caption to the host.
      await app.press("id:desktop-nav-assistants");
      await app.waitFor("Desktop Bot");
      expect(app.layout("id:desktop-windows-window-controls")).toBeFalsy();
      await app.press("id:desktop-nav-schedules");
      await app.waitFor("Daily digest");
      expect(app.layout("id:desktop-windows-window-controls")).toBeFalsy();
      await app.press("id:desktop-footer-usage");
      await app.waitFor("id:desktop-usage-view");
      checkCaption("desktop-usage-settings");
    `, { platform: 'windows', windowModeControls: true });
  }, 60_000);

  test('keeps Windows setup and mini chat actions clear of the caption and closes each child independently', () => {
    runDesktopSmoke(`
      await app.waitFor("Yuri Workspace");
      const checkChild = async (id, headerId, lastActionId) => {
        await app.waitFor("id:" + lastActionId);
        const header = app.layout("id:" + headerId);
        const action = app.layout("id:" + lastActionId);
        expect(action.x + action.width).toBeLessThanOrEqual(header.x + header.width - 3 * 46);
        await app.window(id).pressClose();
        await app.waitUntil(() => !app.windowIds().includes(id));
        expect(app.windowIds()).toEqual(["main"]);
      };
      await app.keyboard.press("ctrl+p");
      await app.waitFor("id:desktop-command-palette-input");
      await app.type("id:desktop-command-palette-input", "onboarding");
      await app.press("id:desktop-palette-item-cmd:open-setup-tour");
      await checkChild("yuri-setup-tour", "desktop-tour-stage-header", "desktop-tour-step-tab-4");
      await app.press("id:desktop-session-row-ses_desk_1");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.wait(450);
      await app.press("id:desktop-session-row-ses_desk_1");
      await app.press("id:desktop-session-row-ses_desk_1");
      await checkChild("mini-chat:desktop-fixture:ses_desk_1", "desktop-mini-chat-header", "desktop-mini-chat-open-main-button");
    `, { platform: 'windows' });
  }, 60_000);

  test('opens pending changes above the composer into the diff tab and the Git sidebar', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("id:desktop-composer-changes");
      const row = app.layout("id:desktop-composer-status-row");
      const card = app.layout("id:desktop-composer-card");
      expect(row.y + row.height <= card.y).toBe(true);
      expect(row.width).toBe(card.width);
      await app.press("id:desktop-composer-changes");
      await app.waitFor("id:desktop-composer-change-index.ts");
      await app.press("id:desktop-composer-change-index.ts");
      await app.waitFor("id:desktop-native-diff-view");
      for (const background of ['#ffffffff', '#1a1a1aff']) {
        await app.keyboard.press('mod+/');
        await app.waitUntil(() => app.viewStyle('id:desktop-app-root')?.backgroundColor === background);
        expect(app.shows('id:desktop-native-diff-view')).toBe(true);
        expect(app.shows('id:desktop-composer-card')).toBe(true);
      }
      await app.press("id:desktop-composer-changes");
      await app.press("id:desktop-composer-changes-commit");
      await app.waitFor("id:desktop-git-sidebar");
      await app.waitUntil(() => app.shows("id:changes-stage-index.ts") && app.enabled("id:changes-stage-index.ts"));
    `);
  }, 60_000);

  test('next prompt stays out of the native draft until Tab and sends only on Enter', () => {
    runDesktopSmoke(`
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      const input = "id:desktop-composer-input";
      await app.type(input, "Check the implementation");
      await app.press("id:desktop-composer-send");
      await app.waitFor("Check the implementation");
      await app.waitFor("id:desktop-next-prompt-key");
      const text = app.layout("id:desktop-next-prompt-text"), tag = app.layout("id:desktop-next-prompt-key");
      expect(Math.abs(tag.x - text.x - text.width - 6)).toBeLessThan(2);
      expect(tag.x).toBeLessThan(text.x + 280);
      await app.keyboard.press("mod+i");
      await app.keyboard.press("escape");
      expect(app.shows("id:desktop-next-prompt-key")).toBe(true);
      await app.type(input, "my draft");
      expect(app.shows("id:desktop-next-prompt-key")).toBe(false);
      await app.clear(input);
      await app.waitFor("id:desktop-next-prompt-key");
      expect(app.value(input)).toBe("");
      await app.keyboard.press("tab");
      await app.waitUntil(() => app.value(input) === "Run the regression tests");
      await app.keyboard.press("enter");
      await app.waitFor("Run the regression tests");
      expect(app.value(input)).toBe("");
    `, { platform: 'macos' });
  }, 60_000);

  test('next prompt accepts a click on the inline Tab key without sending', () => {
    runDesktopSmoke(`
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.type("id:desktop-composer-input", "Check the implementation");
      await app.press("id:desktop-composer-send");
      await app.waitFor("id:desktop-next-prompt-key");
      await app.press("id:desktop-next-prompt-key");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "Run the regression tests");
      expect(app.shows("id:desktop-next-prompt-key")).toBe(false);
    `, { platform: 'macos' });
  }, 60_000);

  test.each(['macos', 'windows'] as const)('remote BTW opens a side chat and keeps follow-ups on the same host during a running turn on %s', platform => {
    const editor = platform === 'macos' ? 'id:desktop-composer-editor' : 'id:desktop-composer-input';
    runDesktopSmoke(`
      await app.setViewport(1180, 680);
      const row = 'id:desktop-remote-session-remote-project-ses_remote';
      await app.waitFor(row);
      await app.press(row);
      await app.waitFor('${editor}');
      await app.waitFor('id:desktop-composer-stop');
      await app.setViewport(1600, 800);
      const resume = 'id:desktop-work-status-resume-btw';
      await app.waitFor('id:desktop-work-status-panel');
      expect(app.shows(resume)).toBe(false);
      await app.type('${editor}', '/btw Is the task still running?');
      await app.press('id:desktop-composer-send');
      await app.waitFor('id:desktop-btw-panel');
      await app.waitFor('Remote answer');
      await app.press('id:desktop-workbench-close');
      await app.waitFor('id:desktop-workbench-close', { state: 'gone' });
      await app.waitFor(resume);
      const panel = app.layout('id:desktop-work-status-panel');
      const button = app.layout(resume);
      expect(button.x >= panel.x && button.x + button.width <= panel.x + panel.width).toBe(true);
      const arrow = 'id:desktop-work-status-btw-arrow';
      expect(app.shows(arrow)).toBe(false);
      await app.hover(resume);
      await app.waitFor(arrow);
      await app.hover(row);
      await app.waitFor(arrow, { state: 'gone' });
      await app.press('id:desktop-session-row-ses_desk_1');
      await app.waitFor(resume, { state: 'gone' });
      await app.press(row);
      await app.waitFor(resume);
      await app.setViewport(900, 800);
      await app.waitFor('id:desktop-work-status-panel', { state: 'gone' });
      await app.press('id:desktop-header-work-status-toggle');
      await app.waitFor(resume);
      await app.press(resume);
      await app.waitFor('id:desktop-btw-panel');
      await app.waitFor('Remote answer');
      expect(app.shows('id:desktop-work-status-backdrop')).toBe(false);
      expect(app.texts().filter(t => /Unavailable|不可用/i.test(t))).toEqual([]);
      expect(app.value('${editor}')).toBe('');
      await app.type('id:desktop-btw-input', 'What remains?');
      await app.press('id:desktop-btw-send');
      await app.waitFor('Remote follow-up');
      expect(app.shows('id:desktop-composer-stop')).toBe(true);
    `, { remoteRecovery: true, platform, localConnection: true });
  }, 60_000);

  test('remote background capsule lists six live children, excludes the foreground tool and opens the correct checkout', () => {
    runDesktopSmoke(`
      await app.setViewport(1180, 680);
      const row = 'id:desktop-remote-session-remote-project-ses_remote';
      await app.waitFor(row);
      await app.press(row);
      await app.waitFor('Remote needle');
      await app.waitFor('id:desktop-composer-stop');
      await app.waitFor('id:chat-background-work', { timeout: 3000 });
      await app.waitFor('label:6 background task(s) running');
      await app.press('id:chat-background-work');
      await app.waitFor('id:chat-background-work-popover');
      expect(app.shows('id:background-subagent-worker_0')).toBe(false);
      for (let i = 1; i <= 6; i++) await app.waitFor('id:background-subagent-worker_' + i);
      await app.press('id:background-subagent-worker_6');
      await app.waitFor('Reply from the remote checkout');
    `, { remoteWork: true, remoteRecovery: true, platform: 'macos' });
  }, 60_000);

  test('desktop Goal controls follow the remote project and preserve the draft', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      const row = 'id:desktop-remote-session-remote-project-ses_remote';
      await app.waitFor(row);
      await app.press(row);
      await app.waitFor('id:desktop-composer-input');
      await app.type('id:desktop-composer-input', '/goal Verify remote');
      await app.press('id:desktop-composer-send');
      await app.waitFor('Verify remote');
      await app.type('id:desktop-composer-input', 'Keep draft');
      await app.press('id:chat-goal-toggle');
      await app.waitFor('Paused');
      await app.press('id:chat-goal-toggle');
      await app.waitFor('Active');
      await app.press('id:chat-goal-remove');
      await app.waitFor('id:chat-goal-row', { state: 'gone' });
      expect(app.value('id:desktop-composer-input')).toBe('Keep draft');
    `, { mixedTaskOrder: true, platform: 'windows' });
  }, 60_000);

  test('desktop Goal sends from an existing chat and a new session', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.type("id:desktop-composer-input", "/goal Verify existing");
      await app.press("id:desktop-composer-send");
      await app.waitFor("Verify existing");
      expect(app.value("id:desktop-composer-input")).toBe("");
      await app.press("id:chat-goal-remove");
      await app.waitFor("id:chat-goal-row", { state: "gone" });
      await app.keyboard.press("mod+n");
      await app.waitFor("id:desktop-new-session-input");
      await app.type("id:desktop-new-session-input", "/goal Verify new");
      await app.press("id:desktop-new-session-send-button");
      await app.waitFor("Verify new");
    `);
  }, 60_000);

  test('opens a linked project and conversation from search with dictation enabled only on the remote machine', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor('Desktop smoke session');
      await app.waitFor('id:desktop-remote-project-remote-project >> id:native-project-image');
      await app.press('id:desktop-global-search-button');
      await app.type('id:desktop-command-palette-input', 'remote');
      const projectKey = JSON.stringify(['fixture-hub', 'remote-host', 'remote-project']);
      const project = 'id:desktop-palette-item-remote-project:' + projectKey;
      const chat = 'id:desktop-palette-item-' + JSON.stringify([projectKey, 'remote-instance', 'ses_remote', 'remote-msg']);
      await app.waitFor(project);
      await app.waitFor(project + ' >> id:native-project-image');
      await app.waitFor(chat);
      await app.press(project);
      await app.waitFor('id:desktop-draft-project-chip >> id:native-project-image');
      await app.waitFor('id:desktop-new-session-dictation');
      await app.press('id:desktop-global-search-button');
      await app.waitFor(chat);
      await app.press(chat);
      await app.waitFor('id:speech-remote-msg');
      await app.waitFor('id:desktop-composer-dictation');
      await app.press('id:speech-remote-msg');
      await app.waitFor('id:tts-player-close');
      const checkPlayer = () => {
        const pill = app.layout('id:tts-media-player-pill');
        const editor = app.layout('id:desktop-composer-editor');
        expect(pill.height).toBeGreaterThan(0);
        expect(pill.y + pill.height).toBeLessThan(editor.y);
        expect(Math.abs(pill.x + pill.width / 2 - editor.x - editor.width / 2)).toBeLessThan(8);
      };
      checkPlayer();
      await app.press('Desktop smoke session');
      await app.waitFor('id:desktop-composer-editor');
      checkPlayer();
      await app.press('id:desktop-global-search-button');
      await app.waitFor(chat);
      await app.press(chat);
      await app.waitFor('id:speech-remote-msg');
      checkPlayer();
      await app.press('id:tts-player-close');
      await app.waitFor('id:tts-media-player-pill', { state: 'gone' });
      await app.waitFor('id:desktop-composer-dictation');
      await app.press('id:desktop-composer-dictation');
      await app.waitUntil(() => app.value('id:desktop-composer-input') === 'Draft from speech');
    `, { dictation: true, mixedTaskOrder: true });
  }, 60_000);

  test('keeps the desktop microphone beside attachments while the send button follows draft readiness', () => {
    const screenshot = process.env.NSH_DESKTOP_DICTATION_SCREENSHOT;
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      const mic = "id:desktop-composer-dictation", send = "id:desktop-composer-send", input = "id:desktop-composer-input";
      await app.waitFor(mic);
      await app.waitFor(send);
      expect(app.enabled(send)).toBe(false);
      const micX = app.layout(mic).x;
      expect(micX > app.layout("id:desktop-composer-attach").x).toBe(true);
      expect(app.layout(send).x > micX).toBe(true);
      ${screenshot ? `await app.screenshot(${JSON.stringify(screenshot)});` : ''}
      await app.press(mic);
      await app.waitUntil(() => app.value(input) === "Draft from speech");
      await app.waitFor("id:desktop-dictation-caret");
      expect(app.layout("id:desktop-dictation-caret").width).toBe(2);
      expect(app.shows("id:desktop-dictation-caret-trail")).toBe(false);
      await app.waitUntil(() => app.value(input) === "Draft from speech continues");
      expect(app.layout(mic).x).toBe(micX);
      expect(app.enabled(send)).toBe(false);
      await app.press(mic);
      await app.waitUntil(() => app.value(input) === "Finished speech");
      await app.waitUntil(() => app.enabled(send));
      expect(app.layout(mic).x).toBe(micX);
      await app.keyboard.press("a");
      expect(app.value(input)).toBe("Finished speecha");
      await app.clear(input);
      await app.waitUntil(() => !app.enabled(send));
      expect(app.layout(mic).x).toBe(micX);
      await app.dragAndHold(input, { x: 0, y: 0 }, { hold: 600 });
      await app.waitFor("id:desktop-listening-cursor");
      const cursor = app.layout("id:desktop-listening-cursor");
      expect(cursor.width).toBe(27);
      expect(cursor.height).toBe(21);
      await app.drop();
      await app.waitFor("id:desktop-listening-cursor", { state: "gone" });

      await app.keyboard.press("mod+n");
      const newMic = "id:desktop-new-session-dictation", newSend = "id:desktop-new-session-send-button";
      await app.waitFor(newMic);
      expect(app.enabled(newSend)).toBe(false);
      const newMicX = app.layout(newMic).x;
      await app.type("id:desktop-new-session-input", "New draft");
      await app.waitUntil(() => app.enabled(newSend));
      expect(app.layout(newMic).x).toBe(newMicX);

      await app.press("id:desktop-nav-assistants");
      const assistantMic = "id:desktop-assistant-dictation";
      await app.waitFor(assistantMic);
      expect(app.enabled(send)).toBe(false);
      const assistantMicX = app.layout(assistantMic).x;
      await app.type(input, "Assistant draft");
      await app.waitUntil(() => app.enabled(send));
      expect(app.layout(assistantMic).x).toBe(assistantMicX);
    `, { dictation: true });
  }, 60_000);

  test('runs native send-flight animation on outgoing messages in both session and assistant chats', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      const assertFlight = async (flightId, text) => {
        await app.type("id:desktop-composer-input", text);
        await app.waitUntil(() => app.value("id:desktop-composer-input") === text);
        await app.clock.pause();
        await app.press("id:desktop-composer-send");
        // Unified native spring send-flight runs across New Session, Session, and Assistant chats: still mid-flight after 340ms, then settles cleanly.
        await app.clock.runFor(100);
        expect(app.shows(flightId)).toBe(true);
        await app.clock.runFor(240);
        expect(app.shows(flightId)).toBe(true);
        await app.clock.resume();
        await app.waitFor(flightId, { state: "gone" });
        await app.waitFor(text);
        expect(app.value("id:desktop-composer-input")).toBe("");
      };

      // Session send: type and press send, verify native send-flight pose activates and bubble settles.
      await assertFlight("id:session-send-flight", "hello desktop flight");

      // Assistant send: open Assistants view (Desktop Bot is auto-selected), send first message from empty state and second from populated list.
      await app.press("id:desktop-nav-assistants");
      await app.waitFor("id:desktop-assistant-empty-card");
      await app.waitFor("id:desktop-composer-input");
      await assertFlight("id:assistant-send-flight", "hello bot flight");
      await assertFlight("id:assistant-send-flight", "second bot flight");
    `, { platform: 'macos', clock: true });
  }, 60_000);

  test('prompt navigation gives the wave and preview the same space in narrow and wide panes', () => {
    runDesktopSmoke(`
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      const gutter = "id:desktop-prompt-navigator-gutter";
      const preview = "id:desktop-prompt-navigator-preview";
      await app.waitFor(gutter);
      const checkPreview = async (width, idleWidth) => {
        await app.setViewport(width, 800);
        await app.waitUntil(() => app.layout(gutter).width === idleWidth);
        await app.hover(gutter);
        await app.waitFor(preview);
        expect(app.layout(gutter).width).toBe(28);
        expect(app.layout(preview).x - app.layout(gutter).x).toBe(40);
        await app.hover("id:desktop-composer-input");
        await app.waitFor(preview, { state: "gone" });
      };
      await checkPreview(1900, 28);
      await checkPreview(1100, 12);
      await app.press("id:desktop-session-row-ses_desk_run");
      await app.waitFor("Active navigation prompt");
      await app.waitFor("id:desktop-composer-stop");
      await app.waitFor(gutter);
      await checkPreview(1100, 12);
      await app.press("id:desktop-session-row-ses_desk_1");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("id:desktop-composer-stop", { state: "gone" });
      await app.waitFor(gutter);
      await checkPreview(1100, 12);
    `, { platform: 'macos', longHistoryCount: 8 });
  }, 60_000);

  test.each([false, true])('keeps the completed long turn visible while the next prompt is in flight (image %s)', pasteImage => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor('Desktop smoke session');
      await app.press('Desktop smoke session');
      const reply = 'Welcome to Yuri Desktop NSH';
      await app.waitFor(reply);
      await app.wait(500);
      const baseline = app.layout(reply).y;
      if (${pasteImage}) {
        await app.paste('id:desktop-composer-input', { files: [TEST_IMAGE_PATH] });
        await app.waitFor('id:desktop-composer-attachments');
      }
      await app.type('id:desktop-composer-input', 'Continue here');
      await app.clock.pause();
      await app.press('id:desktop-composer-send');
      for (const ms of [1, 15, 16, 80, 240, 500, 1000]) {
        await app.clock.runFor(ms);
        expect(app.shows(reply)).toBe(true);
        expect(Math.abs(app.layout(reply).y - baseline)).toBeLessThan(250);
      }
      expect(app.shows(${pasteImage} ? 'id:user-attachments-bubble' : 'Continue here')).toBe(true);
      await app.clock.resume();
    `, { platform: 'macos', clock: true, completedSteps: 90, pasteImage, localConnection: true });
  }, 60_000);

  test('runs native send-flight animation after snapping to bottom from detached older history', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Scroll far up into older history so scroll.following() detaches.
      for (let i = 0; i < 20 && !app.shows("Older user prompt #1"); i++) {
        await app.scroll("id:desktop-chat-transcript", -1200);
      }
      await app.waitFor("Older user prompt #1");

      await app.type("id:desktop-composer-input", "detached flight check");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "detached flight check");
      await app.clock.pause();
      await app.press("id:desktop-composer-send");
      await app.clock.runFor(120);
      expect(app.shows("id:session-send-flight")).toBe(true);
      await app.clock.runFor(240);
      expect(app.shows("id:session-send-flight")).toBe(true);
      await app.clock.resume();
      await app.waitFor("id:session-send-flight", { state: "gone" });
      await app.waitFor("detached flight check");
      expect(app.value("id:desktop-composer-input")).toBe("");
    `, { platform: 'macos', clock: true, longHistoryCount: 40 });
  }, 60_000);

  test('optimistically clears composer quotes and runs native send-flight animation on quoted sends', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // 1. Quote + text send while HTTP POST is still in flight (promptDelayMs = 600).
      await app.press("id:test-stage-quote");
      await app.waitFor("id:composer-quote-chip-0");
      await app.type("id:desktop-composer-input", "Is this a hardcoded constant?");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "Is this a hardcoded constant?");
      await app.clock.pause();
      await app.press("id:desktop-composer-send");
      await app.clock.runFor(100);
      // Quote chip clears optimistically before host admission and native send-flight runs.
      expect(app.shows("id:composer-quote-chip-0")).toBe(false);
      expect(app.shows("id:session-send-flight")).toBe(true);
      await app.clock.runFor(240);
      expect(app.shows("id:session-send-flight")).toBe(true);
      expect(app.shows("id:composer-quote-chip-0")).toBe(false);
      await app.clock.resume();
      await app.waitFor("id:session-send-flight", { state: "gone" });
      await app.waitFor("id:conversation-quotes");
      await app.waitFor("Is this a hardcoded constant?");
      expect(app.shows("id:composer-quote-chip-0")).toBe(false);
      expect(app.value("id:desktop-composer-input")).toBe("");

      // 2. Adding a second quote while the first send is still in flight displays only the new quote and survives admission.
      await app.press("id:test-stage-quote-2");
      await app.waitFor("id:composer-quote-chip-0");
      expect(app.shows("id:composer-quote-chip-1")).toBe(false);
      await app.wait(300);
      expect(app.shows("id:composer-quote-chip-0")).toBe(true);
      expect(app.shows("id:composer-quote-chip-1")).toBe(false);

      // 3. Quote-only send (empty text input) also clears optimistically and runs send-flight.
      await app.clock.pause();
      await app.press("id:desktop-composer-send");
      await app.clock.runFor(100);
      expect(app.shows("id:composer-quote-chip-0")).toBe(false);
      expect(app.shows("id:session-send-flight")).toBe(true);
      await app.clock.runFor(240);
      expect(app.shows("id:session-send-flight")).toBe(true);
      await app.clock.resume();
      await app.waitFor("id:session-send-flight", { state: "gone" });
      expect(app.shows("id:composer-quote-chip-0")).toBe(false);
      await app.wait(300);

      // 4. Re-quoting the previously admitted passage works immediately.
      await app.press("id:test-stage-quote");
      await app.waitFor("id:composer-quote-chip-0");
    `, { platform: 'macos', clock: true, promptDelayMs: 600, quoteControls: true });
  }, 60_000);

  test('persists session and new-session composer drafts across conversation switches and app restarts', () => {
    const sharedDraftDir = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-draft-restart-'));
    try {
      // Process 1: type in New Session, Session A, and Session B; verify switching preserves each draft.
      runDesktopSmoke(`
        await app.setViewport(1280, 800);
        await app.waitFor("Yuri Workspace");
        await app.waitFor("id:desktop-new-session-input");

        await app.type("id:desktop-new-session-input", "new session draft body");
        await app.waitUntil(() => app.value("id:desktop-new-session-input") === "new session draft body");

        await app.press("Desktop smoke session");
        await app.waitFor("Welcome to Yuri Desktop NSH");
        await app.type("id:desktop-composer-input", "session A unfinished draft");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session A unfinished draft");

        await app.press("Live running task");
        await app.waitFor("id:desktop-composer-input");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "");
        await app.type("id:desktop-composer-input", "session B draft note");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session B draft note");

        // Switch back to Session A -> restores Session A draft
        await app.press("Desktop smoke session");
        await app.waitFor("Welcome to Yuri Desktop NSH");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session A unfinished draft");

        // Switch back to New Session -> restores New Session draft
        await app.keyboard.press("mod+n");
        await app.waitFor("id:desktop-new-session-input");
        await app.waitUntil(() => app.value("id:desktop-new-session-input") === "new session draft body");

        // Wait past debounce so all writes are flushed before simulated process restart
        await app.wait(450);
        await app.press('id:dump-drafts');
        await app.waitUntil(() => app.texts().some(text => text.startsWith('smoke-drafts:')));
        console.log(app.texts().find(text => text.startsWith('smoke-drafts:')));
      `, { platform: 'macos', draftDir: sharedDraftDir });

      // Process 2 (fresh restart): all three drafts must restore from persistent DraftStorage.
      runDesktopSmoke(`
        await app.setViewport(1280, 800);
        await app.waitFor("Yuri Workspace");
        await app.waitFor("id:desktop-new-session-input");
        await app.waitUntil(() => app.value("id:desktop-new-session-input") === "new session draft body");

        await app.press("Desktop smoke session");
        await app.waitFor("Welcome to Yuri Desktop NSH");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session A unfinished draft");

        await app.press("Live running task");
        await app.waitFor("id:desktop-composer-input");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session B draft note");
      `, { platform: 'macos', draftDir: sharedDraftDir });
    } finally {
      rmSync(sharedDraftDir, { recursive: true, force: true });
    }
  }, 120_000);

  test('creates and opens a new session after visiting an existing chat, refreshes the sidebar list, and shows no error toast', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("Desktop smoke session");

      // Open an existing session first so LazyDesktopChat is already resolved
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Open New Session draft and submit a message
      await app.keyboard.press("mod+n");
      await app.waitFor("id:desktop-new-session-input");
      await app.type("id:desktop-new-session-input", "hello newly created session");
      await app.waitUntil(() => app.value("id:desktop-new-session-input") === "hello newly created session");
      await app.press("id:desktop-new-session-send-button");

      // New session opens cleanly, shows the sent message, appears in the sidebar list, and never triggers an error toast
      await app.waitFor("hello newly created session");
      await app.waitUntil(
        () => app.texts().filter(text => text === "Created desktop session 1").length >= 2,
        { timeout: 5000 },
      );
      expect(app.texts().join("\\n")).not.toContain("The operation could not complete");
    `, { platform: 'macos' });
  }, 60_000);

  test('choreographs message send-flight and composer glide from New Session into the opened chat', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("id:desktop-new-session-composer");
      await app.waitFor("id:desktop-new-session-input");

      const welcomeBounds = app.layout("id:desktop-new-session-welcome");
      const beforeComposer = app.layout("id:desktop-new-session-composer");
      expect(beforeComposer.y).toBeLessThan(500);

      // Long multi-line prompt must stay constrained to the chat column (never overflow over the sidebar) AND run the native send-flight.
      const longPrompt = "nsh gui plugin loading behavior should align with mobile across .eficy previews and regular source files like .md .html .tsx without flashing raw code first when opening from the sidebar";
      await app.type("id:desktop-new-session-input", longPrompt);
      await app.waitUntil(() => app.value("id:desktop-new-session-input") === longPrompt);
      await app.clock.pause();
      await app.press("id:desktop-new-session-send-button");

      // Advance into mid-flight: native send-flight must be actively running (not aborted via revealNaturally).
      await app.clock.runFor(120);
      expect(app.shows("id:desktop-new-session-send-preview")).toBe(true);
      expect(app.shows("id:session-send-flight")).toBe(true);

      // Advance past the native spring flight deadline (up to 600ms on wide horizontal launches) while session creation (750ms) is still in flight so we can verify landed preview geometry.
      await app.clock.runFor(520);
      expect(app.shows("id:session-send-flight")).toBe(false);
      await app.waitFor("id:session-user-text-bubble");
      const previewBubble = app.layout("id:session-user-text-bubble");
      expect(previewBubble.y).toBeLessThan(120);
      expect(previewBubble.x).toBeGreaterThanOrEqual(welcomeBounds.x);
      expect(previewBubble.width).toBeLessThanOrEqual(800);

      // Resume clock and hand off cleanly to DesktopChat at identical bubble & composer coordinates.
      await app.clock.resume();
      await app.waitFor("id:desktop-composer-card");
      await app.waitFor(longPrompt);

      const chatBubble = app.layout("id:session-user-text-bubble");
      expect(Math.abs(chatBubble.y - previewBubble.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(chatBubble.x - previewBubble.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(chatBubble.width - previewBubble.width)).toBeLessThanOrEqual(2);
      expect(Math.abs(chatBubble.height - previewBubble.height)).toBeLessThanOrEqual(2);

      const afterComposer = app.layout("id:desktop-composer-card");
      expect(afterComposer.y).toBeGreaterThan(beforeComposer.y + 100);
      expect(Math.abs(afterComposer.x - beforeComposer.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(afterComposer.width - beforeComposer.width)).toBeLessThanOrEqual(2);
      expect(app.value("id:desktop-composer-input")).toBe("");
      expect(app.texts().join("\\n")).not.toContain("The operation could not complete");

      // Switching from New Session directly into an existing sidebar session also transitions cleanly
      await app.keyboard.press("mod+n");
      await app.waitFor("id:desktop-new-session-composer");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("id:desktop-composer-card");
      const existingComposer = app.layout("id:desktop-composer-card");
      expect(existingComposer.y).toBeGreaterThan(beforeComposer.y + 100);
      expect(Math.abs(existingComposer.x - beforeComposer.x)).toBeLessThanOrEqual(2);
    `, { platform: 'macos', clock: true, createSessionDelayMs: 750 });
  }, 60_000);

  test('generates a smart title from inline rename and preserves the draft when the request fails', () => {
    runDesktopSmoke(`
      const row = "id:desktop-session-row-ses_desk_1";
      const input = "id:desktop-session-rename-input";
      const smartTitle = "id:desktop-session-smart-title";
      await app.waitFor(row);
      await app.rightClick(row);
      await app.chooseMenuItem("Rename");
      await app.waitFor(input);
      await app.clear(input);
      await app.type(input, "Unsaved draft");
      await app.press(smartTitle);
      await app.waitUntil(() => app.enabled(smartTitle));
      expect(app.value(input)).toBe("Unsaved draft");
      await app.press(smartTitle);
      await app.waitFor(input, { state: "gone" });
      await app.waitFor("Title generated from the conversation");
    `, { platform: 'macos', smartTitle: 'local' });
  }, 60_000);

  test('generates a smart title on the remote Host and refreshes the unopened chat row', () => {
    runDesktopSmoke(`
      const row = "id:desktop-remote-session-remote-project-ses_remote";
      await app.waitFor(row);
      await app.rightClick(row);
      await app.chooseMenuItem("Generate titles automatically");
      await app.waitFor("Generated remote title", { timeout: 10000 });
      expect(app.shows("Remote original title")).toBe(false);
    `, { platform: 'macos', smartTitle: 'remote' });
  }, 60_000);

  test('promotes the active local project, then the remote project after a confirmed session move', () => {
    runDesktopSmoke(`
      const local = 'id:desktop-session-row-ses_desk_1';
      const remote = 'id:desktop-remote-session-remote-project-ses_remote';
      await app.press('id:desktop-sidebar-view-projects');
      await app.waitFor(remote);
      await app.waitFor(local);
      await app.waitUntil(() => app.layout(local).y < app.layout(remote).y);
      await app.press(remote);
      await app.waitFor('id:desktop-composer-input');
      await app.keyboard.press('mod+shift+down');
      await app.waitUntil(() => app.layout(remote).y < app.layout(local).y);
    `, { platform: 'macos', mixedTaskOrder: true });
  }, 60_000);

  test('moves local and remote tasks with the keyboard while keeping remote history in place', () => {
    runDesktopSmoke(`
      const local = "id:desktop-session-row-ses_desk_1";
      const remote = "id:desktop-remote-task-remote-project-ses_remote";
      const history = "id:desktop-remote-task-remote-project-ses_remote_history";
      const ordered = (...rows) => rows.every((row, i) => i === 0 || app.layout(rows[i - 1]).y < app.layout(row).y);
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor(history);
      expect(app.shows('id:desktop-remote-task-remote-project-outside-index')).toBe(false);
      expect(app.shows('id:desktop-remote-task-remote-project-settled')).toBe(false);
      expect(ordered(local, remote, history)).toBe(true);
      await app.press(local);
      await app.waitFor("id:desktop-composer-input");
      await app.keyboard.press("mod+shift+down");
      await app.waitUntil(() => ordered(remote, local, history));
      await app.press("Remote original title");
      await app.keyboard.press("mod+shift+down");
      await app.waitUntil(() => ordered(local, remote, history));
      await app.press('id:desktop-sidebar-view-projects');
      const projectRemote = 'id:desktop-remote-session-remote-project-ses_remote';
      const projectHistory = 'id:desktop-remote-session-remote-project-ses_remote_history';
      await app.waitFor('id:desktop-remote-project-more-remote-project');
      await app.press('id:desktop-remote-project-more-remote-project');
      await app.waitFor('id:desktop-remote-session-remote-project-outside-index');
      await app.keyboard.press('mod+shift+down');
      await app.waitUntil(() => ordered(projectHistory, projectRemote));
      await app.press('id:desktop-sidebar-view-tasks');
      await app.waitFor(history);
      expect(ordered(local, remote, history)).toBe(true);
      expect(app.shows('id:desktop-remote-task-remote-project-outside-index')).toBe(false);
      expect(app.shows('id:desktop-remote-task-remote-project-settled')).toBe(false);
    `, { platform: 'macos', mixedTaskOrder: true });
  }, 60_000);

  test('shows the pin icon, project and known branch for pinned sessions in Projects', () => {
    runDesktopSmoke(`
      await app.waitFor("id:desktop-sidebar-view-projects");
      await app.press("id:desktop-sidebar-view-projects");
      const yuriProject = "id:desktop-pinned-session-project-ses_pin_yuri";
      const toolsProject = "id:desktop-pinned-session-project-ses_pin_tools";
      const yuriBranch = "id:desktop-pinned-session-checkout-ses_pin_yuri";
      await app.waitFor("id:desktop-session-pin-ses_pin_yuri");
      await app.waitFor("id:desktop-session-pin-ses_pin_tools");
      await app.waitFor(yuriProject);
      await app.waitFor(toolsProject);
      await app.waitFor(yuriBranch);
      expect(app.shows("Yuri Workspace")).toBe(true);
      expect(app.shows("Tools Workspace")).toBe(true);
      expect(app.shows("main")).toBe(true);
      expect(app.shows("id:desktop-pinned-session-checkout-ses_pin_tools")).toBe(false);
      expect(app.layout(yuriBranch).x).toBeGreaterThan(app.layout(yuriProject).x);
      expect(app.layout(toolsProject).y).toBeGreaterThan(app.layout(yuriProject).y);

      // Unpinning a server-pinned session via context menu sends DELETE /pin and removes it from Pinned.
      await app.rightClick("id:desktop-session-pin-ses_pin_yuri");
      await app.chooseMenuItem("Unpin");
      await app.waitUntil(() => !app.shows("id:desktop-session-pin-ses_pin_yuri"), { timeout: 5000 });

      // Pinning a regular session via context menu sends POST /pin and shows it in Pinned.
      await app.rightClick("id:desktop-session-row-ses_desk_1");
      await app.chooseMenuItem("Pin");
      await app.waitFor("id:desktop-session-pin-ses_desk_1", { timeout: 5000 });
    `, { platform: 'macos', pinnedSessions: true });
  }, 60_000);

  test('updates the running indicator from the bound desktop root stream without opening the chat', () => {
    runDesktopSmoke(`
      await app.waitFor('Live running task');
      await app.press('id:desktop-sidebar-view-tasks');
      const indicator = 'id:desktop-task-running-elapsed';
      const unread = 'id:desktop-task-unread-dot-ses_desk_run';
      const stream = { key: 'global:desktop-fixture', expectedHost: { hostID: 'desktop-fixture', lease: 'desktop-lease' } };
      const frame = type => JSON.stringify({ payload: { type: 'yuri:session-work', properties: {
        type, properties: { sessionID: 'ses_desk_run' },
      } } });
      await app.waitFor(indicator);
      await app.host.send('runtime.event', { ...stream, data: frame('session.execution.succeeded') });
      await app.waitFor(indicator, { state: 'gone' });
      await app.waitFor(unread);
      await app.host.send('runtime.events', { ...stream, items: [frame('session.execution.started')] });
      await app.waitFor(indicator);
      expect(app.shows(unread)).toBe(false);
      await app.host.send('runtime.event', { ...stream, data: frame('session.execution.succeeded') });
      await app.waitFor(indicator, { state: 'gone' });
      await app.waitFor(unread);
    `, { platform: 'macos' });
  }, 60_000);

  test('a Relay window keeps a linked worktree fork under its workspace through live metadata updates', () => {
    runDesktopSmoke(`
      await app.waitFor('Desktop smoke session');
      await app.press('id:desktop-sidebar-view-tasks');
      await app.waitFor('Topic (fork #1)');
      expect(app.shows('No project')).toBe(false);
      const stream = { key: 'global:local', expectedHost: { hostID: 'local', lease: 'desktop-lease' } };
      await app.host.send('runtime.event', { ...stream, data: JSON.stringify({ type: 'yuri:session-metadata', properties: {
        sessionID: 'ses_fork', metadata: { yuri: { titleRefresh: { activityUpdatedAt: Date.now() } } },
      } }) });
      await app.hover('id:desktop-session-row-ses_fork');
      await app.waitFor('id:desktop-session-hover-details-ses_fork');
      expect(app.shows('No project')).toBe(false);
      expect(app.shows('feat/topic')).toBe(true);
      await app.press('id:desktop-sidebar-view-projects');
      await app.waitFor('Topic (fork #1)');
    `, { platform: 'macos', relayFork: true, localConnection: true });
  }, 60_000);

  test('a Relay window receives a next prompt through the Host global feed alone', () => {
    runDesktopSmoke(`
      await app.waitFor('Desktop smoke session');
      await app.press('Desktop smoke session');
      const input = 'id:desktop-composer-editor';
      await app.waitFor(input);
      await app.type(input, 'Check the implementation');
      await app.press('id:desktop-composer-send');
      await app.waitFor('Check the implementation');
      await app.waitFor('id:desktop-next-prompt-key');
      await app.type(input, 'draft');
      expect(app.shows('id:desktop-next-prompt-key')).toBe(false);
      await app.clear(input);
      await app.waitFor('id:desktop-next-prompt-key');
      await app.keyboard.press('tab');
      await app.waitUntil(() => app.value(input) === 'Run the regression tests');
    `, { platform: 'macos', smartTitle: 'relay-window', localConnection: true });
  }, 60_000);

  test('accepts a remote next prompt when only the subscription response confirms readiness', () => {
    runDesktopSmoke(`
      await app.waitFor('id:desktop-remote-session-remote-project-ses_remote');
      await app.press('id:desktop-remote-session-remote-project-ses_remote');
      await app.waitFor('Remote needle');
      await app.waitFor('Remote suggestion');
      await app.keyboard.press('tab');
      await app.waitUntil(() => app.value('id:desktop-composer-editor') === 'Remote suggestion');
    `, { platform: 'macos', remotePrompt: true, localConnection: true });
  }, 60_000);

  test('updates the task title in a whole Relay window when only chat has the new name', () => {
    runDesktopSmoke(`
      await app.waitFor('id:desktop-sidebar-view-tasks');
      await app.press('id:desktop-sidebar-view-tasks');
      await app.waitFor('Desktop smoke session');
      await app.press('Desktop smoke session');
      await app.waitFor('Updated relay title');
      expect(app.texts().filter(t => t === 'Updated relay title').length).toBeGreaterThanOrEqual(2);
      await app.hover('id:desktop-session-row-ses_desk_1');
      await app.waitFor('id:desktop-session-hover-details-ses_desk_1');
      expect(app.texts().filter(t => t === 'Updated relay title').length).toBeGreaterThanOrEqual(3);
    `, { platform: 'macos', smartTitle: 'relay-window', localConnection: true });
  }, 60_000);

  test('keeps remote task and project titles aligned with chat while the index lags', () => {
    runDesktopSmoke(`
      await app.waitFor('id:desktop-sidebar-view-tasks');
      await app.press('id:desktop-sidebar-view-tasks');
      await app.waitFor('Remote original title');
      await app.press('Remote original title');
      await app.waitFor('Generated remote title');
      expect(app.texts().filter(text => text === 'Generated remote title').length).toBeGreaterThanOrEqual(2);
      expect(app.shows('Remote original title')).toBe(false);
      await app.hover('id:desktop-remote-task-remote-project-ses_remote');
      await app.waitFor('id:desktop-session-hover-details-ses_remote');
      expect(app.texts().filter(text => text === 'Generated remote title').length).toBeGreaterThanOrEqual(3);
      await app.hover('id:desktop-sidebar-view-projects');
      await app.waitFor('id:desktop-session-hover-details-ses_remote', { state: 'gone' });
      await app.rightClick('id:desktop-session-row-ses_desk_1');
      await app.chooseMenuItem('Pin');
      await app.waitUntil(() => app.texts().filter(text => text === 'Live remote title').length >= 2);
      await app.press('id:desktop-sidebar-view-projects');
      await app.waitFor('id:desktop-remote-session-remote-project-ses_remote');
      expect(app.texts().filter(text => text === 'Live remote title').length).toBeGreaterThanOrEqual(2);
      // The settled sibling still has the original name.
      expect(app.texts().filter(text => text === 'Remote original title').length).toBe(1);
    `, { platform: 'macos', smartTitle: 'lagging', localConnection: true });
  }, 60_000);

  test('clears the remote task timer and recovers its summary after a failed completion refresh', () => {
    runDesktopSmoke(`
      await app.waitFor('id:desktop-sidebar-view-tasks');
      await app.press('id:desktop-sidebar-view-tasks');
      await app.waitFor('Remote running');
      const indicator = 'id:desktop-task-running-elapsed';
      await app.waitFor(indicator);
      // Trigger a single remote completion while the remote chat stays closed.
      await app.rightClick('id:desktop-session-row-ses_desk_1');
      await app.chooseMenuItem('Pin');
      await app.waitFor('Remote completed', { timeout: 5000 });
      expect(app.shows(indicator)).toBe(false);
    `, { platform: 'macos', remoteRecovery: true });
  }, 60_000);

  test('recovers a missed first start on the next index notification in Tasks', () => {
    runDesktopSmoke(`
      await app.press('id:desktop-sidebar-view-tasks');
      await app.waitFor('Live running task');
      const indicator = 'id:desktop-task-running-elapsed';
      expect(app.shows(indicator)).toBe(false);
      // Pinning a different row sends only an index notification from the fixture Host.
      await app.rightClick('id:desktop-session-row-ses_desk_1');
      await app.chooseMenuItem('Pin');
      await app.waitFor(indicator, { timeout: 5000 });
      expect(app.count(indicator)).toBe(1);
    `, { platform: 'macos', missedStart: true });
  }, 60_000);

  test('allows manual message sync from the sidebar while a session is running', () => {
    runDesktopSmoke(`
      const row = 'id:desktop-session-row-ses_desk_run';
      await app.waitFor(row);
      await app.rightClick(row);
      await app.chooseMenuItem('Sync messages');
      await app.waitFor('Messages synced');
    `, { platform: 'macos' });
  }, 60_000);

  test('double-clicking a sidebar session opens a Mini Chat window in Projects, Tasks, and Settled views', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("id:desktop-session-row-ses_desk_1");

      // Single-click selects the session in the main window without opening a Mini Chat window
      await app.press("id:desktop-session-row-ses_desk_1");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.wait(450);
      expect(app.windowIds()).toEqual(["main"]);

      // Double-clicking a session row in Projects view opens its Mini Chat window
      await app.press("id:desktop-session-row-ses_desk_1");
      await app.press("id:desktop-session-row-ses_desk_1");
      await app.waitUntil(() => app.windowIds().includes("mini-chat:desktop-fixture:ses_desk_1"), { timeout: 5000 });
      await app.window("mini-chat:desktop-fixture:ses_desk_1").pressClose();
      await app.waitUntil(() => !app.windowIds().includes("mini-chat:desktop-fixture:ses_desk_1"), { timeout: 5000 });

      // Double-clicking a task card row in Tasks view opens its Mini Chat window
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor("id:desktop-session-row-ses_desk_run");
      await app.press("id:desktop-session-row-ses_desk_run");
      await app.press("id:desktop-session-row-ses_desk_run");
      await app.waitUntil(() => app.windowIds().includes("mini-chat:desktop-fixture:ses_desk_run"), { timeout: 5000 });
      await app.window("mini-chat:desktop-fixture:ses_desk_run").pressClose();
      await app.waitUntil(() => !app.windowIds().includes("mini-chat:desktop-fixture:ses_desk_run"), { timeout: 5000 });

      // Double-clicking a settled session row in Settled shelf opens its Mini Chat window
      await app.press("id:desktop-sidebar-settled-toggle");
      await app.waitFor("id:desktop-settled-session-ses_desk_settled");
      await app.press("id:desktop-settled-session-ses_desk_settled");
      await app.press("id:desktop-settled-session-ses_desk_settled");
      await app.waitUntil(() => app.windowIds().includes("mini-chat:desktop-fixture:ses_desk_settled"), { timeout: 5000 });
      await app.window("mini-chat:desktop-fixture:ses_desk_settled").pressClose();
      await app.waitUntil(() => !app.windowIds().includes("mini-chat:desktop-fixture:ses_desk_settled"), { timeout: 5000 });
    `, { platform: 'macos' });
  }, 60_000);

  test('double-clicking a pinned or unpinned assistant contact opens its Mini Chat window', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("id:desktop-nav-assistants");
      await app.press("id:desktop-nav-assistants");
      await app.waitFor("id:desktop-assistants-view");
      await app.waitFor("id:desktop-assistant-pinned-bot_desk_pinned");
      await app.waitFor("id:desktop-assistant-row-bot_desk_1");

      // Single-click selects the assistant in the main window without opening a Mini Chat window
      await app.press("id:desktop-assistant-row-bot_desk_1");
      await app.wait(450);
      expect(app.windowIds()).toEqual(["main"]);

      // Rapid cross-contact click (pinned -> unpinned) does not misfire Mini Chat
      await app.press("id:desktop-assistant-pinned-bot_desk_pinned");
      await app.press("id:desktop-assistant-row-bot_desk_1");
      await app.wait(450);
      expect(app.windowIds()).toEqual(["main"]);

      // Double-clicking an unpinned assistant row opens its Mini Chat window
      await app.press("id:desktop-assistant-row-bot_desk_1");
      await app.press("id:desktop-assistant-row-bot_desk_1");
      await app.waitUntil(() => app.windowIds().includes("mini-chat:desktop-fixture:assistant:bot_desk_1"), { timeout: 5000 });
      await app.waitFor("id:desktop-mini-chat-assistant-identity");
      await app.window("mini-chat:desktop-fixture:assistant:bot_desk_1").pressClose();
      await app.waitUntil(() => !app.windowIds().includes("mini-chat:desktop-fixture:assistant:bot_desk_1"), { timeout: 5000 });

      // Double-clicking a pinned assistant card opens its Mini Chat window
      await app.press("id:desktop-assistant-pinned-bot_desk_pinned");
      await app.press("id:desktop-assistant-pinned-bot_desk_pinned");
      await app.waitUntil(() => app.windowIds().includes("mini-chat:desktop-fixture:assistant:bot_desk_pinned"), { timeout: 5000 });
      await app.waitFor("id:desktop-mini-chat-assistant-identity");
      await app.window("mini-chat:desktop-fixture:assistant:bot_desk_pinned").pressClose();
      await app.waitUntil(() => !app.windowIds().includes("mini-chat:desktop-fixture:assistant:bot_desk_pinned"), { timeout: 5000 });
    `, { platform: 'macos', pinnedAssistant: true });
  }, 60_000);

  test('hovering a sidebar session row in Tasks or Projects view shows its floating detail card to the right', () => {
    runDesktopSmoke(`
      await app.waitFor("id:desktop-sidebar");
      await app.waitFor("id:desktop-session-row-ses_desk_1");

      // Projects view: hover shows the detail card with title, project, path, host, and model
      await app.hover("id:desktop-session-row-ses_desk_1");
      await app.waitFor("id:desktop-session-hover-details-ses_desk_1");
      await app.waitFor("/workspace/yuri");
      await app.waitFor("Local Yuri");
      await app.waitFor("Gemini 4 Neon");
      const projRow = app.layout("id:desktop-session-row-ses_desk_1");
      const projCard = app.layout("id:desktop-session-hover-details-ses_desk_1");
      expect(projCard.x).toBeGreaterThan(projRow.x + projRow.width - 12);

      await app.hover("/workspace/yuri");
      await new Promise(resolve => setTimeout(resolve, 350));
      expect(app.shows("id:desktop-session-hover-details-ses_desk_1")).toBe(true);

      // Moving directly to another session row replaces the open card with zero overlap
      await app.hover("id:desktop-session-row-ses_desk_run");
      await app.waitFor("id:desktop-session-hover-details-ses_desk_run");
      expect(app.shows("id:desktop-session-hover-details-ses_desk_1")).toBe(false);

      // Moving pointer away closes the hover detail card
      await app.hover("id:desktop-sidebar-view-tasks");
      await app.waitFor("id:desktop-session-hover-details-ses_desk_run", { state: "gone" });

      // Tasks view: hover on task card shows its floating detail card
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor("id:desktop-session-row-ses_desk_1");
      await app.hover("id:desktop-session-row-ses_desk_1");
      await app.waitFor("id:desktop-session-hover-details-ses_desk_1");
      const taskRow = app.layout("id:desktop-session-row-ses_desk_1");
      const taskCard = app.layout("id:desktop-session-hover-details-ses_desk_1");
      expect(taskCard.x).toBeGreaterThan(taskRow.x + taskRow.width - 12);

      // Settled shelf: hover on settled row shows its floating detail card
      await app.press("id:desktop-sidebar-settled-toggle");
      await app.waitFor("id:desktop-settled-session-ses_desk_settled");
      await app.hover("id:desktop-settled-session-ses_desk_settled");
      await app.waitFor("id:desktop-session-hover-details-ses_desk_settled");
      const settledRow = app.layout("id:desktop-settled-session-ses_desk_settled");
      const settledCard = app.layout("id:desktop-session-hover-details-ses_desk_settled");
      expect(settledCard.x).toBeGreaterThan(settledRow.x + settledRow.width - 12);
    `, { platform: 'macos' });
  }, 60_000);

  test('zoomed sidebar hover detail card never overlaps session rows or blocks clicking adjacent sessions', () => {
    runDesktopSmoke(`
      const zoomed = await open(${JSON.stringify(path.join(nshRoot, 'desktop-test-app.tsx'))}, {
        platform: 'macos',
        width: 1280,
        height: 800,
        network: 'live',
        storage: {
          'yuri.nsh.desktop.layout.v1': JSON.stringify({
            sidebarWidth: 260,
            sidebarView: 'tasks',
            zoomFactor: 1.2,
          }),
        },
      });
      await zoomed.waitFor("id:desktop-sidebar");
      await zoomed.waitFor("id:desktop-session-row-ses_desk_1");
      await zoomed.waitFor("id:desktop-session-row-ses_desk_run");

      await zoomed.hover("id:desktop-session-row-ses_desk_1");
      await zoomed.waitFor("id:desktop-session-hover-details-ses_desk_1");

      const sidebar = zoomed.layout("id:desktop-sidebar");
      const row1 = zoomed.layout("id:desktop-session-row-ses_desk_1");
      const row2 = zoomed.layout("id:desktop-session-row-ses_desk_run");
      const card = zoomed.layout("id:desktop-session-hover-details-ses_desk_1");
      const row1VisualRight = row1.x + row1.width * 1.2;
      const sidebarGlassRight = (sidebar.width - 10) * 1.2;
      const cardOuterLeft = card.x - 12;
      expect(cardOuterLeft).toBeGreaterThanOrEqual(row1VisualRight);
      expect(cardOuterLeft).toBeGreaterThanOrEqual(sidebarGlassRight);

      // Clicking the right side of the adjacent row below while the hover card is open
      // must hit the session row directly (never occluded by the hover card) and dismiss the card.
      const row2RightX = row2.x + row2.width * 1.2 - 12;
      expect(row2RightX).toBeLessThan(cardOuterLeft);
      await zoomed.press("id:desktop-session-row-ses_desk_run", {
        position: { x: Math.max(4, row2.width - 8), y: Math.max(2, row2.height / 2) },
      });
      await zoomed.waitFor("id:desktop-session-hover-details-ses_desk_1", { state: "gone" });

      // Scrolling the sidebar list immediately dismisses an open hover detail card.
      await zoomed.hover("id:desktop-session-row-ses_desk_run");
      await zoomed.waitFor("id:desktop-session-hover-details-ses_desk_run");
      await zoomed.scroll("id:desktop-sidebar-list", 80);
      await zoomed.waitFor("id:desktop-session-hover-details-ses_desk_run", { state: "gone" });

      // Zoomed out (80%) also keeps the hover card cleanly outside the sidebar border without a huge gap.
      const zoomedOut = await open(${JSON.stringify(path.join(nshRoot, 'desktop-test-app.tsx'))}, {
        platform: 'macos',
        width: 1280,
        height: 800,
        network: 'live',
        storage: {
          'yuri.nsh.desktop.layout.v1': JSON.stringify({
            sidebarWidth: 260,
            sidebarView: 'tasks',
            zoomFactor: 0.8,
          }),
        },
      });
      await zoomedOut.waitFor("id:desktop-session-row-ses_desk_1");
      await zoomedOut.hover("id:desktop-session-row-ses_desk_1");
      await zoomedOut.waitFor("id:desktop-session-hover-details-ses_desk_1");
      const outSidebar = zoomedOut.layout("id:desktop-sidebar");
      const outCard = zoomedOut.layout("id:desktop-session-hover-details-ses_desk_1");
      const outGlassRight = (outSidebar.width - 10) * 0.8;
      const outCardOuterLeft = outCard.x - 12;
      expect(outCardOuterLeft).toBeGreaterThanOrEqual(outGlassRight);
      expect(outCardOuterLeft - outGlassRight).toBeLessThan(20);
    `, { platform: 'macos', extraSessionCount: 18 });
  }, 60_000);

  test('shows inline Git changes at Windows scaled desktop widths and switches to a popover on narrow windows', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.press("Desktop smoke session");
      await app.waitFor("id:desktop-work-status-changes");
      await app.waitUntil(() => {
        const card = app.layout("id:desktop-composer-card");
        const panel = app.layout("id:desktop-work-status-panel");
        return card && panel && card.x + card.width <= panel.x;
      });
      await app.setViewport(900, 800);
      await app.waitFor("id:desktop-work-status-panel", { state: "gone" });
      await app.press("id:desktop-header-work-status-toggle");
      await app.waitFor("id:desktop-work-status-backdrop");
      await app.waitFor("id:desktop-work-status-changes");
      await app.setViewport(1280, 800);
      await app.waitFor("id:desktop-work-status-backdrop", { state: "gone" });
      await app.waitFor("id:desktop-work-status-changes");
    `, { platform: 'windows', localConnection: true });
  }, 60_000);

  test('adapts session and welcome column widths responsively across viewports and avoids inline WorkStatus overlap', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("id:desktop-new-session-composer");

      // New Session welcome at 1280px: 800px column box minus 24px*2 padding = 752px composer card
      const welcome1280 = app.layout("id:desktop-new-session-composer");
      expect(Math.abs(welcome1280.width - 752)).toBeLessThanOrEqual(2);

      // New Session welcome at 1680px (>=1600px Electron breakpoint): widens to 960 - 48 = 912px
      await app.setViewport(1680, 960);
      await app.waitUntil(() => Math.abs(app.layout("id:desktop-new-session-composer").width - 912) <= 2);

      // Open existing session at 1280px: 800 - 48 = 752px composer, no inline WorkStatus
      await app.setViewport(1280, 800);
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("id:desktop-composer-card");
      await app.waitUntil(() => Math.abs(app.layout("id:desktop-composer-card").width - 752) <= 2);
      expect(app.shows("id:desktop-work-status-panel")).toBe(false);

      // Resize to 1440px: inline WorkStatus appears and composer stays centered clear of it
      await app.setViewport(1440, 900);
      await app.waitFor("id:desktop-work-status-panel");
      await app.waitUntil(() => {
        const c = app.layout("id:desktop-composer-card");
        const ws = app.layout("id:desktop-work-status-panel");
        return c && ws && Math.abs(c.width - 752) <= 2 && c.x + c.width <= ws.x;
      });

      // Resize to 1680px (>=1600px): column widens to 960px (912px inner) and stays clear of inline WorkStatus
      await app.setViewport(1680, 960);
      await app.waitUntil(() => {
        const c = app.layout("id:desktop-composer-card");
        const ws = app.layout("id:desktop-work-status-panel");
        return c && ws && Math.abs(c.width - 912) <= 2 && c.x + c.width <= ws.x;
      });
      const comp1680 = app.layout("id:desktop-composer-card");
      const ws1680 = app.layout("id:desktop-work-status-panel");
      expect(comp1680.x + comp1680.width).toBeLessThanOrEqual(ws1680.x);

      // Toggling inline WorkStatus off re-centers the column across the full pane without resizing
      await app.press("id:desktop-header-work-status-toggle");
      await app.waitFor("id:desktop-work-status-panel", { state: "gone" });
      await app.waitUntil(() => {
        const c = app.layout("id:desktop-composer-card");
        return c && Math.abs(c.width - 912) <= 2 && c.x > comp1680.x + 80;
      });
      await app.press("id:desktop-header-work-status-toggle");
      await app.waitFor("id:desktop-work-status-panel");
      await app.waitUntil(() => {
        const c = app.layout("id:desktop-composer-card");
        const ws = app.layout("id:desktop-work-status-panel");
        return c && ws && Math.abs(c.x - comp1680.x) <= 2 && c.x + c.width <= ws.x;
      });

      // Resize to narrow 900px (<1024px): shrinks smoothly with 16px responsive padding and no overflow
      await app.setViewport(900, 800);
      await app.waitUntil(() => {
        const c = app.layout("id:desktop-composer-card");
        return c && c.width < 700 && c.x >= 260 && c.x + c.width <= 900;
      });
    `, { platform: 'macos', localConnection: true });
  }, 60_000);

  test('aligns desktop composer with transcript messages across viewports, sidebar, workbench, WorkStatus, chrome slots, and assistants', () => {
    runDesktopSmoke(`
      const key = 'desktop-appearance-v1.main.desktop-fixture-transport';
      const styled = await open(${JSON.stringify(path.join(nshRoot, 'desktop-test-app.tsx'))}, {
        platform: 'macos',
        width: 1375,
        height: 822,
        network: 'live',
        storage: {
          [key]: JSON.stringify({
            useSystemTheme: false,
            themeVariant: 'dark',
            themeId: 'christmas-dark',
            darkThemeId: 'christmas-dark',
          }),
        },
      });
      await styled.waitFor("Yuri Workspace");
      await styled.press("Desktop smoke session");
      await styled.waitFor("Welcome to Yuri Desktop NSH");
      await styled.waitFor("id:desktop-composer-card");

      const expectAligned = async (check?: (geo: { chat: any; msg: any; card: any; ws: any; frame: any }) => boolean) => {
        await styled.waitUntil(() => {
          const chat = styled.layout("id:desktop-chat-view");
          const msg = styled.layout("text:Welcome to Yuri Desktop NSH");
          const card = styled.layout("id:desktop-composer-card");
          const ws = styled.shows("id:desktop-work-status-panel") ? styled.layout("id:desktop-work-status-panel") : null;
          const frame = styled.shows("id:chrome-slot-composer.frame") ? styled.layout("id:chrome-slot-composer.frame") : null;
          if (!chat || !msg || !card) return false;
          if (Math.abs(card.x - msg.x) > 1 || Math.abs(card.width - msg.width) > 1) return false;
          if (ws && card.x + card.width > ws.x) return false;
          if (frame && (Math.abs(frame.x - card.x) > 2 || Math.abs(frame.width - card.width) > 2)) return false;
          return check ? check({ chat, msg, card, ws, frame }) : true;
        });
      };

      // 1375x822 with sidebar open and active GUI chrome decorations (window/workspace/composer slots)
      await expectAligned(({ chat, card, frame }) =>
        chat.x >= 260 && card.x > chat.x + 150 && Math.abs(card.width - 752) <= 1 && frame !== null,
      );

      // Collapsing left sidebar re-centers both transcript and composer together
      await styled.press("id:desktop-sidebar-toggle-button");
      await expectAligned(({ chat, card }) => chat.x <= 2 && card.x > 280 && Math.abs(card.width - 752) <= 1);

      // Re-open left sidebar and open right workbench panel (narrower chat pane at 1375px and wide centered pane at 1920px)
      await styled.press("id:desktop-sidebar-toggle-button");
      await expectAligned(({ chat }) => chat.x >= 260);
      await styled.press("id:desktop-header-right-panel-button");
      await styled.waitFor("id:desktop-files-tree");
      await expectAligned(({ chat, card }) => chat.width < 700 && card.width < 650);
      await styled.setViewport(1920, 1080);
      await expectAligned(({ chat, card }) => chat.width > 960 && card.x > chat.x + 40 && Math.abs(card.width - 912) <= 1);

      // Close right workbench and verify inline WorkStatus on/off at 1440px and 1680px
      await styled.press("id:desktop-header-right-panel-button");
      await styled.setViewport(1440, 900);
      await styled.waitFor("id:desktop-work-status-panel");
      await expectAligned(({ card, ws }) => ws !== null && Math.abs(card.width - 752) <= 1 && card.x + card.width <= ws.x);
      const inline1440 = styled.layout("id:desktop-composer-card");
      await styled.press("id:desktop-header-work-status-toggle");
      await styled.waitFor("id:desktop-work-status-panel", { state: "gone" });
      await expectAligned(({ card }) => card.x > inline1440.x + 90 && Math.abs(card.width - 752) <= 1);

      await styled.press("id:desktop-header-work-status-toggle");
      await styled.setViewport(1680, 960);
      await styled.waitFor("id:desktop-work-status-panel");
      await expectAligned(({ card, ws }) => ws !== null && Math.abs(card.width - 912) <= 1 && card.x + card.width <= ws.x);

      // Assistant chat surface also centers its 728px composer column (696px inner card)
      await styled.setViewport(1440, 900);
      await styled.press("id:desktop-nav-assistants");
      await styled.waitFor("id:desktop-assistants-view");
      await styled.waitUntil(() => {
        const aChat = styled.layout("id:desktop-chat-view");
        const aCard = styled.layout("id:desktop-composer-card");
        if (!aChat || !aCard) return false;
        const expectedX = aChat.x + (aChat.width - 728) / 2 + 16;
        return Math.abs(aCard.width - 696) <= 1 && Math.abs(aCard.x - expectedX) <= 2;
      });
    `, { platform: 'macos', localConnection: true });
  }, 60_000);

  test('downloads markdown files from the desktop file preview toolbar via desktop.saveFile', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Open Right Workbench -> Files tree -> GUIDE.md
      await app.press("id:desktop-header-right-panel-button");
      await app.waitFor("GUIDE.md");
      await app.press("GUIDE.md");
      await app.waitFor("id:desktop-file-editor-pane");
      await app.waitFor("id:desktop-file-markdown-preview-toggle");
      await app.waitFor("id:desktop-file-download-button");

      // Switch to Markdown preview and download via native desktop.saveFile
      await app.press("id:desktop-file-markdown-preview-toggle");
      await app.waitFor("Relay Guide");
      await app.waitFor("id:desktop-file-download-button");
      await app.press("id:desktop-file-download-button");
      await app.waitFor("Saved");

      // Cancelling the native save dialog does not surface a failure toast
      await app.press("id:desktop-file-download-button");
      await app.wait(150);
      expect(app.texts().join("\\n")).not.toContain("Save failed");
    `, { platform: 'macos' });
  }, 60_000);

  test('paginates older local project sessions via sidebar show-more and recalls archived/paginated hits in command palette', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("Desktop smoke session");

      // Local project exposes Show more when server reports hasMore even if all 3 cached rows fit in view
      await app.waitFor("id:desktop-project-show-more-proj_1");
      await app.press("id:desktop-project-show-more-proj_1");
      await app.waitFor("Older worktree session 21");

      // Open session so focus directory is /workspace/yuri, then open Command Palette
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.press("id:desktop-palette-tab-sessions");
      await app.type("id:desktop-command-palette-input", "early");

      // Truncated global top-30 triggers focused directory recall including archived sessions
      await app.waitFor("Early archived session");
      await app.waitFor("id:desktop-palette-item-more:sessions-server");

      // Clicking load more fetches the next cursor page without closing the palette
      await app.press("id:desktop-palette-item-more:sessions-server");
      await app.waitFor("Early worktree page 2 session");
    `, { platform: 'macos', pagedSessions: true });
  }, 60_000);

  test('restores opened right sidebar document tabs and files/git rail content after app restart', () => {
    const entryPath = path.join(nshRoot, 'desktop-test-app.tsx');
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // 1. Open Right Workbench -> Files tree -> index.ts, then hide the Files rail so only the document tab remains.
      await app.press("id:desktop-header-right-panel-button");
      await app.waitFor("index.ts");
      await app.press("index.ts");
      await app.waitFor("id:desktop-file-editor-pane");
      await app.press("id:desktop-right-rail-files");
      await app.waitFor("id:desktop-files-tree", { state: "gone" });
      await app.waitUntil(() => {
        const raw = app.storage()["yuri.nsh.desktop.layout.v1"];
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        return parsed.contextPanelOpen === true && parsed.rightSidebarOpen === false && Array.isArray(parsed.contextTabs) && parsed.contextTabs.length === 1;
      }, { timeout: 5000 });
      const savedDocStorage = { ...app.storage() };

      // 2. Restart with the persisted storage: right sidebar must re-open AND render the restored file editor (never blank).
      const restartedDoc = await open(${JSON.stringify(entryPath)}, {
        platform: "macos",
        width: 1280,
        height: 800,
        network: "live",
        storage: savedDocStorage,
      });
      await restartedDoc.waitFor("id:desktop-workbench");
      await restartedDoc.waitFor("id:desktop-file-editor-pane");
      await restartedDoc.waitFor("index.ts");
      const wbLayout = restartedDoc.layout("id:desktop-workbench");
      const editorLayout = restartedDoc.layout("id:desktop-file-editor-pane");
      expect(wbLayout.width).toBeGreaterThan(250);
      expect(editorLayout.width).toBeGreaterThan(200);
      expect(editorLayout.height).toBeGreaterThan(200);

      // 3. Switch to Git rail only (close file tab, open Git rail), persist, and restart again.
      await restartedDoc.press("id:desktop-right-rail-git");
      await restartedDoc.waitFor("id:desktop-git-sidebar");
      await restartedDoc.waitFor("id:changes-working-index.ts");
      await restartedDoc.keyboard.press("mod+w");
      await restartedDoc.waitFor("id:desktop-file-editor-pane", { state: "gone" });
      await restartedDoc.press("id:desktop-header-right-panel-button");
      await restartedDoc.waitFor("id:desktop-git-sidebar");
      await restartedDoc.waitUntil(() => {
        const raw = restartedDoc.storage()["yuri.nsh.desktop.layout.v1"];
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        return parsed.contextPanelOpen === true && parsed.rightSidebarOpen === true && parsed.rightSidebarTab === "git" && parsed.contextTabs.length === 0;
      }, { timeout: 5000 });
      const savedRailStorage = { ...restartedDoc.storage() };

      const restartedRail = await open(${JSON.stringify(entryPath)}, {
        platform: "macos",
        width: 1280,
        height: 800,
        network: "live",
        storage: savedRailStorage,
      });
      await restartedRail.waitFor("id:desktop-workbench");
      await restartedRail.waitFor("id:desktop-git-sidebar");
      await restartedRail.waitFor("id:changes-working-index.ts");
      const gitLayout = restartedRail.layout("id:desktop-git-sidebar");
      expect(gitLayout.width).toBeGreaterThan(180);
      expect(gitLayout.height).toBeGreaterThan(200);
    `, { platform: 'macos' });
  }, 90_000);

  test('renders question auto-delegate countdown progress bar, pauses on option click, and toasts auto-replies on desktop', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Pending question card renders with the reused countdown caption + draining progress bar in the footer.
      await app.waitFor("id:question-card-frm_q1");
      await app.waitFor("id:question-delegate-countdown");
      await app.waitFor("id:question-delegate-progress-track");
      await app.waitFor("id:question-delegate-progress-bar");

      const cardLayout = app.layout("id:question-card-frm_q1");
      const countdownLayout = app.layout("id:question-delegate-countdown");
      const trackLayout = app.layout("id:question-delegate-progress-track");
      const barLayout = app.layout("id:question-delegate-progress-bar");
      const dismissLayout = app.layout("id:question-card-frm_q1 >> id:question-dismiss");

      expect(cardLayout.width).toBeGreaterThan(300);
      expect(countdownLayout.width).toBeGreaterThan(100);
      expect(trackLayout.width).toBeGreaterThan(100);
      expect(trackLayout.height).toBeGreaterThanOrEqual(3);
      expect(trackLayout.height).toBeLessThanOrEqual(6);
      expect(barLayout.width).toBeGreaterThan(100);
      // Countdown sits in the footer leading slot to the left of the action buttons.
      expect(countdownLayout.x + countdownLayout.width).toBeLessThanOrEqual(dismissLayout.x + 2);

      // Selecting an option pauses countdown on frm_q1 and removes its countdown strip;
      // the mock Host then auto-replies frm_q2 via yuri:question-auto-delegate-changed and triggers the desktop toast.
      await app.press("id:question-option-0:SQLite (Recommended)");
      await app.waitFor("id:question-delegate-countdown", { state: "gone" });
      await app.waitFor("id:desktop-chat-action-toast");
      const toastText = app.texts().join("\\n");
      expect(toastText).toMatch(/continue|自行决定|Model will decide/i);
    `, { platform: 'macos', questionAutoDelegate: true });
  }, 60_000);

  test('keeps sidebar scroll position on interior session focus and nudges minimally only near viewport edges', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 620);
      await app.waitFor("id:desktop-sidebar");
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor("id:desktop-sidebar-list");
      await app.waitFor("id:desktop-session-row-ses_scroll_4");

      const listBox = app.layout("id:desktop-sidebar-list");
      const listTop = listBox.y;
      const listBottom = listBox.y + listBox.height;

      // 1. Click an interior row (well away from top/bottom edges): scroll position must NOT move at all.
      const interiorBefore = app.layout("id:desktop-session-row-ses_scroll_3");
      expect(interiorBefore.y).toBeGreaterThan(listTop + 40);
      expect(interiorBefore.y + interiorBefore.height).toBeLessThan(listBottom - 40);
      await app.press("id:desktop-session-row-ses_scroll_3");
      await new Promise(resolve => setTimeout(resolve, 180));
      const interiorAfter = app.layout("id:desktop-session-row-ses_scroll_3");
      expect(Math.abs(interiorAfter.y - interiorBefore.y)).toBeLessThanOrEqual(1);

      // 2. Find a mounted row near or clipped at the bottom edge, click it, and verify it nudges near
      //    the bottom edge instead of jumping up toward the center / upper third of the sidebar.
      let edgeRowId = null;
      let edgeBefore = null;
      for (let i = 1; i <= 18; i++) {
        const id = "id:desktop-session-row-ses_scroll_" + i;
        try {
          const box = app.layout(id);
          if (box && box.height > 0 && box.y < listBottom - 4 && box.y + box.height > listBottom - 24) {
            edgeRowId = id;
            edgeBefore = box;
            break;
          }
        } catch {}
      }
      expect(edgeRowId).not.toBeNull();
      await app.press(edgeRowId);
      await app.waitUntil(() => {
        const cur = app.layout(edgeRowId);
        return cur.y + cur.height <= listBottom - 16;
      }, { timeout: 2000 });
      await new Promise(resolve => setTimeout(resolve, 250));
      const edgeAfter = app.layout(edgeRowId);
      // Nudged minimally into view near bottom edge, NOT jumped up to 1/3 center
      expect(edgeAfter.y + edgeAfter.height).toBeLessThanOrEqual(listBottom - 16);
      expect(edgeAfter.y).toBeGreaterThan(listTop + listBox.height * 0.55);
      expect(Math.abs(edgeAfter.y - edgeBefore.y)).toBeLessThan(100);
    `, { platform: 'macos', extraSessionCount: 18 });
  }, 60_000);

  test('supports sidebar show-more/show-fewer and preserves expanded project slice after collapse and reopen', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 900);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("Desktop smoke session");

      // Default slice shows 5 sessions: ses_desk_1, ses_desk_run, ses_scroll_1..3.
      await app.waitFor("id:desktop-session-row-ses_scroll_3");
      await app.waitFor("id:desktop-project-show-more-proj_1");
      await app.waitFor("id:desktop-project-show-fewer-proj_1", { state: "gone" });
      await app.waitFor("id:desktop-session-row-ses_scroll_4", { state: "gone" });

      // 1. Expand once (+10 -> 15 visible out of 20): More and Fewer occupy two full-width rows.
      await app.press("id:desktop-project-show-more-proj_1");
      await app.waitFor("id:desktop-session-row-ses_scroll_10");
      await app.waitFor("id:desktop-project-show-more-proj_1");
      await app.waitFor("id:desktop-project-show-fewer-proj_1");
      const moreBox = app.layout("id:desktop-project-show-more-proj_1");
      const fewerBox = app.layout("id:desktop-project-show-fewer-proj_1");
      expect(moreBox.y - fewerBox.y).toBeGreaterThanOrEqual(fewerBox.height - 1);
      expect(fewerBox.x).toBe(moreBox.x);
      expect(fewerBox.width).toBe(moreBox.width);

      // 2. Click Fewer: collapses back to default 5 sessions, hiding Fewer and keeping More.
      await app.press("id:desktop-project-show-fewer-proj_1");
      await app.waitFor("id:desktop-project-show-fewer-proj_1", { state: "gone" });
      await app.waitFor("id:desktop-session-row-ses_scroll_4", { state: "gone" });
      await app.waitFor("id:desktop-session-row-ses_scroll_3");
      await app.waitFor("id:desktop-project-show-more-proj_1");

      // 3. Expand twice to exhaust all 20 sessions: More disappears, only Fewer remains.
      await app.press("id:desktop-project-show-more-proj_1");
      await app.waitFor("id:desktop-session-row-ses_scroll_10");
      await app.press("id:desktop-project-show-more-proj_1");
      await app.waitFor("id:desktop-session-row-ses_scroll_18");
      await app.waitFor("id:desktop-project-show-more-proj_1", { state: "gone" });
      await app.waitFor("id:desktop-project-show-fewer-proj_1");

      // 4. Collapse project and expand again: preserves the expanded 20-session slice instead of resetting to 5.
      await app.press("id:desktop-project-row-proj_1");
      await app.waitFor("id:desktop-session-row-ses_desk_1", { state: "gone" });
      await app.waitFor("id:desktop-project-show-fewer-proj_1", { state: "gone" });

      await app.press("id:desktop-project-row-proj_1");
      await app.waitFor("id:desktop-session-row-ses_desk_1");
      await app.waitFor("id:desktop-session-row-ses_scroll_18");
      await app.waitFor("id:desktop-project-show-fewer-proj_1");
      await app.waitFor("id:desktop-project-show-more-proj_1", { state: "gone" });
    `, { platform: 'macos', extraSessionCount: 18 });
  }, 60_000);

  test('Mod+1/2 shortcut focus stays anchored in the top pinned section without jumping to project rows or expanding collapsed projects', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 620);
      await app.waitFor("id:desktop-sidebar-list");
      await app.waitFor("id:desktop-pinned-session-project-ses_pin_yuri");
      await app.waitFor("id:desktop-pinned-session-project-ses_pin_tools");

      const listBox = app.layout("id:desktop-sidebar-list");
      const pinYuriBefore = app.layout("id:desktop-pinned-session-project-ses_pin_yuri");
      const pinToolsBefore = app.layout("id:desktop-pinned-session-project-ses_pin_tools");
      expect(pinYuriBefore.y).toBeGreaterThanOrEqual(listBox.y);
      expect(pinToolsBefore.y).toBeLessThan(listBox.y + listBox.height);

      // Collapse proj_1 and press Mod+1 (ses_pin_yuri, owned by proj_1):
      // focus targets the top pinned row and must NOT expand collapsed proj_1.
      await app.press("id:desktop-project-row-proj_1");
      await app.waitFor("id:desktop-session-row-ses_desk_1", { state: "gone" });
      await app.keyboard.press("mod+1");
      await new Promise(resolve => setTimeout(resolve, 220));
      expect(app.shows("id:desktop-session-row-ses_desk_1")).toBe(false);

      // Re-expand proj_1 and load all 20 sessions so proj_2 sits well below the initial viewport.
      await app.press("id:desktop-project-row-proj_1");
      await app.waitFor("id:desktop-session-row-ses_desk_1");
      await app.press("id:desktop-project-show-more-proj_1");
      await app.waitFor("id:desktop-session-row-ses_scroll_10");
      await app.press("id:desktop-project-show-more-proj_1");
      await app.waitFor("id:desktop-session-row-ses_scroll_18");

      // Switch between pinned slot 2 (proj_2) and slot 1 (proj_1) via Mod+2 / Mod+1:
      // sidebar stays anchored at the top pinned section with zero scroll jumping across projects.
      await app.keyboard.press("mod+2");
      await new Promise(resolve => setTimeout(resolve, 220));
      const pinYuriAfter2 = app.layout("id:desktop-pinned-session-project-ses_pin_yuri");
      const pinToolsAfter2 = app.layout("id:desktop-pinned-session-project-ses_pin_tools");
      expect(Math.abs(pinYuriAfter2.y - pinYuriBefore.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(pinToolsAfter2.y - pinToolsBefore.y)).toBeLessThanOrEqual(1);

      await app.keyboard.press("mod+1");
      await new Promise(resolve => setTimeout(resolve, 220));
      const pinYuriAfter1 = app.layout("id:desktop-pinned-session-project-ses_pin_yuri");
      const pinToolsAfter1 = app.layout("id:desktop-pinned-session-project-ses_pin_tools");
      expect(Math.abs(pinYuriAfter1.y - pinYuriBefore.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(pinToolsAfter1.y - pinToolsBefore.y)).toBeLessThanOrEqual(1);
    `, { platform: 'macos', pinnedSessions: true, extraSessionCount: 18 });
  }, 60_000);

  test('the device shortcut opens account settings without a saved Host or SSH list', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.press("id:desktop-footer-connections");
      await app.waitFor("id:settings-swarm-scroll");
      expect(app.shows("id:desktop-settings-nav-instances")).toBe(false);
      expect(app.shows("id:desktop-ssh-add-button")).toBe(false);
      expect(app.shows("id:desktop-device-connections-popover")).toBe(false);
    `, { platform: 'macos', localConnection: true });
  }, 60_000);

  test('previews a newly created external write tool file directly in the diff workbench without history unavailable error', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("Used");
      await app.press("Used");
      await app.waitFor("/external/worktree/oauth.ts");
      await app.press("/external/worktree/oauth.ts");
      await app.waitFor("id:desktop-diff-pane");
      await app.waitFor("id:desktop-diff-file-header-/external/worktree/oauth.ts");
      await app.waitFor("id:desktop-native-diff-view");
      expect(app.shows("id:desktop-diff-preview-error")).toBe(false);
      const visible = app.texts().join("\\n");
      expect(visible).toContain("A");
      expect(visible).toContain("+2");
    `, { platform: 'macos', createdWriteTool: true });
  }, 60_000);

  test('previews an overwritten write tool file when the Host has no recorded diff for it', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("Used");
      await app.press("Used");
      await app.waitFor("nsh.json");
      await app.press("nsh.json");
      await app.waitFor("id:desktop-diff-pane");
      await app.waitFor("id:desktop-diff-file-header-/workspace/yuri/nsh.json");
      await app.waitFor("id:desktop-native-diff-view");
      expect(app.shows("id:desktop-diff-preview-error")).toBe(false);
      const visible = app.texts().join("\\n");
      expect(visible).toContain("+4");
    `, { platform: 'macos', overwrittenWriteTool: true });
  }, 60_000);

  test('reveals top-right header context usage text with interruptible easing on hover and stays open when active', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("id:desktop-header-context-usage");

      const pill = "id:desktop-header-context-usage";
      const details = "id:desktop-header-context-usage-details";
      const moreBtn = "id:desktop-header-more-button";
      const workStatusBtn = "id:desktop-header-work-status-toggle";

      // Collapsed by default: ring-only pill (~30px wide), details slot hidden/0-width.
      const collapsedPill = app.layout(pill);
      expect(collapsedPill).not.toBeNull();
      expect(collapsedPill.width).toBeGreaterThanOrEqual(28);
      expect(collapsedPill.width).toBeLessThanOrEqual(34);
      const collapsedDetails = app.layout(details);
      expect(collapsedDetails === null || collapsedDetails.width <= 1).toBe(true);
      const pillRightEdge = collapsedPill.x + collapsedPill.width;

      // Hovering any item in the top-right capsule reveals context usage text smoothly.
      await app.hover(workStatusBtn);
      await app.waitUntil(() => {
        const box = app.layout(details);
        return Boolean(box && box.width > 60);
      }, { timeout: 1500 });
      const expandedPill = app.layout(pill);
      const expandedDetails = app.layout(details);
      const expandedMoreBtn = app.layout(moreBtn);
      expect(expandedPill.width).toBeGreaterThan(collapsedPill.width + 60);
      expect(Math.abs((expandedPill.x + expandedPill.width) - pillRightEdge)).toBeLessThanOrEqual(2);
      expect(expandedDetails.width).toBeGreaterThan(60);

      // Moving inside the capsule across the ring and over the overflow button (···) keeps width steady so ··· does not jump.
      await app.hover(pill);
      await app.hover(moreBtn);
      await new Promise(resolve => setTimeout(resolve, 250));
      const steadyMoreBtn = app.layout(moreBtn);
      expect(Math.abs(steadyMoreBtn.x - expandedMoreBtn.x)).toBeLessThanOrEqual(1);
      expect(app.layout(details)?.width).toBeGreaterThan(60);

      // Opening the ··· menu keeps the capsule expanded even while pointer moves outside into the menu.
      await app.press(moreBtn);
      await app.waitFor("id:desktop-header-more-menu");
      await app.hover("id:desktop-session-title-button");
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(app.layout(details)?.width).toBeGreaterThan(60);
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-header-more-menu", { state: "gone" });
      await app.waitUntil(() => {
        const box = app.layout(pill);
        const detailBox = app.layout(details);
        return Boolean(box && Math.abs(box.width - collapsedPill.width) <= 1 && (detailBox === null || detailBox.width <= 1));
      }, { timeout: 1500 });

      // Interruptible hover-enter -> mid-flight hover-leave -> mid-flight hover-enter -> hover-leave settles cleanly.
      await app.hover(workStatusBtn);
      await new Promise(resolve => setTimeout(resolve, 40));
      await app.hover("id:desktop-session-title-button");
      await new Promise(resolve => setTimeout(resolve, 40));
      await app.hover(pill);
      await new Promise(resolve => setTimeout(resolve, 40));
      await app.hover("id:desktop-session-title-button");
      await app.waitUntil(() => {
        const box = app.layout(pill);
        const detailBox = app.layout(details);
        return Boolean(box && Math.abs(box.width - collapsedPill.width) <= 1 && (detailBox === null || detailBox.width <= 1));
      }, { timeout: 1500 });
      const recollapsedPill = app.layout(pill);
      expect(Math.abs(recollapsedPill.width - collapsedPill.width)).toBeLessThanOrEqual(1);

      // Clicking opens the context usage tab so the pill remains expanded even after pointer leaves.
      await app.press(pill);
      await app.hover("id:desktop-session-title-button");
      await app.waitUntil(() => {
        const box = app.layout(details);
        return Boolean(box && box.width > 60);
      }, { timeout: 1500 });
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(app.layout(details)?.width).toBeGreaterThan(60);

      // Clicking again closes the context tab and collapses the details slot back to collapsed width.
      await app.press(pill);
      await app.hover("id:desktop-session-title-button");
      await app.waitUntil(() => {
        const box = app.layout(pill);
        const detailBox = app.layout(details);
        return Boolean(box && Math.abs(box.width - collapsedPill.width) <= 1 && (detailBox === null || detailBox.width <= 1));
      }, { timeout: 1500 });
    `, { platform: 'macos' });
  }, 60_000);

  test.each(['macos', 'windows'] as const)('places the overflow menu trigger at the far right of the top-right capsule and renders its popover cleanly inside the viewport on %s', platform => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("id:desktop-header-more-button");

      const assertMoreMenuGeometry = async () => {
        const capsule = app.layout("id:desktop-header-right-capsule");
        const moreBtn = app.layout("id:desktop-header-more-button");
        const rightPanelBtn = app.layout("id:desktop-header-right-panel-button");
        const workStatusBtn = app.layout("id:desktop-header-work-status-toggle");
        const contextPill = app.layout("id:desktop-header-context-usage");
        const openInApp = app.layout("id:desktop-header-open-in-app");

        expect(capsule).not.toBeNull();
        expect(moreBtn).not.toBeNull();
        expect(rightPanelBtn).not.toBeNull();
        expect(moreBtn.x).toBeGreaterThan(rightPanelBtn.x + rightPanelBtn.width - 1);
        if (workStatusBtn) expect(moreBtn.x).toBeGreaterThan(workStatusBtn.x);
        if (contextPill) expect(moreBtn.x).toBeGreaterThan(contextPill.x);
        if (openInApp) expect(moreBtn.x).toBeGreaterThan(openInApp.x);
        // Rightmost item inside capsule (5px horizontal padding).
        expect(Math.abs((capsule.x + capsule.width) - (moreBtn.x + moreBtn.width) - 5)).toBeLessThanOrEqual(1);

        await app.press("id:desktop-header-more-button");
        await app.waitFor("id:desktop-header-more-menu");

        const menu = app.layout("id:desktop-header-more-menu");
        expect(menu).not.toBeNull();
        expect(menu.width).toBeGreaterThanOrEqual(220);
        expect(menu.width).toBeLessThanOrEqual(320);
        expect(menu.height).toBeGreaterThanOrEqual(120);
        // Popover sits below trigger and stays cleanly inside the viewport with margin >= 8px.
        expect(menu.y).toBeGreaterThan(moreBtn.y + moreBtn.height);
        expect(menu.x).toBeGreaterThanOrEqual(8);
        expect(menu.x + menu.width + 6).toBeLessThanOrEqual(1280 - 8 + 1);
        expect(menu.y + menu.height + 6).toBeLessThanOrEqual(800 - 8 + 1);
        // Right-aligned with trigger's right edge (6px popup padding).
        expect(Math.abs((menu.x + menu.width + 6) - (moreBtn.x + moreBtn.width))).toBeLessThanOrEqual(2);

        // All four menu actions render cleanly inside the menu bounds without clipping or overlap.
        const rowIds = [
          "id:desktop-header-menu-services",
          "id:desktop-header-menu-usage",
          "id:desktop-header-menu-terminal",
          "id:desktop-header-menu-browser",
        ];
        let prevBottom = -1;
        for (const rowId of rowIds) {
          const row = app.layout(rowId);
          expect(row).not.toBeNull();
          expect(row.width).toBeGreaterThanOrEqual(200);
          expect(row.height).toBeGreaterThanOrEqual(28);
          expect(row.x).toBeGreaterThanOrEqual(menu.x - 1);
          expect(row.x + row.width).toBeLessThanOrEqual(menu.x + menu.width + 1);
          expect(row.y).toBeGreaterThanOrEqual(prevBottom);
          prevBottom = row.y + row.height;
        }
      };

      // 1. Workbench closed
      await assertMoreMenuGeometry();
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-header-more-menu", { state: "gone" });

      // 2. Workbench open (tighter right header inset on macOS)
      await app.press("id:desktop-header-right-panel-button");
      await app.waitFor("id:desktop-workbench");
      await assertMoreMenuGeometry();

      // 3. Selecting an action closes the overflow menu and opens Services popover cleanly
      await app.press("id:desktop-header-menu-services");
      await app.waitFor("id:desktop-header-more-menu", { state: "gone" });
      await app.waitFor("id:desktop-services-popover");
      const services = app.layout("id:desktop-services-popover");
      expect(services).not.toBeNull();
      expect(services.x).toBeGreaterThanOrEqual(8);
      expect(services.x + services.width).toBeLessThanOrEqual(1280);
    `, { platform });
  }, 60_000);

  test.each(['macos', 'windows'] as const)('renames a single-clicked sidebar session on Enter in Projects, Tasks, and Settled views without focus or window conflicts on %s', platform => {
    runDesktopSmoke(`
      const first = "id:desktop-app-root >> nth=0 >> id:";
      const second = "id:desktop-app-root >> nth=1 >> id:";
      const row = "id:desktop-session-row-ses_desk_1";
      const renameInput = "id:desktop-session-rename-input";
      const composer = "id:desktop-composer-input";

      await app.setViewport(1280, 800);
      await app.waitFor(row);

      // 1. Projects view: single-click session -> Enter opens inline rename -> Enter commits, second Enter does not re-open.
      await app.press(row);
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.keyboard.press("enter");
      await app.waitFor(renameInput);
      await app.clear(renameInput);
      await app.type(renameInput, "Renamed via Enter");
      await app.keyboard.press("enter");
      await app.waitFor(renameInput, { state: "gone" });
      await app.waitFor("Renamed via Enter");
      await app.keyboard.press("enter");
      await app.wait(80);
      expect(app.shows(renameInput)).toBe(false);

      // 2. Single-click session -> typing directly into composer disarms Enter rename so Enter sends normally.
      await app.press(row);
      await app.wait(80);
      await app.keyboard.press("h");
      await app.waitUntil(() => app.value(composer) === "h");
      await app.keyboard.press("enter");
      await app.wait(80);
      expect(app.shows(renameInput)).toBe(false);

      // 3. Single-click session -> clicking inside composer area or pressing Mod+I disarms Enter rename.
      await app.press(row);
      await app.wait(80);
      await app.touch([{
        id: 1,
        actions: [
          { type: "down", target: "id:desktop-composer-editor" },
          { type: "up" },
        ],
      }]);
      await app.keyboard.press("enter");
      await app.wait(80);
      expect(app.shows(renameInput)).toBe(false);

      await app.press(row);
      await app.wait(80);
      await app.keyboard.press("mod+i");
      await app.keyboard.press("enter");
      await app.wait(80);
      expect(app.shows(renameInput)).toBe(false);

      // 4. Tasks view: single-click task card -> Enter opens inline rename -> Escape cancels.
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor(row);
      await app.press(row);
      await app.keyboard.press("enter");
      await app.waitFor(renameInput);
      await app.keyboard.press("escape");
      await app.waitFor(renameInput, { state: "gone" });

      // 5. Settled tasks shelf: expand -> single-click settled row -> Enter opens inline rename -> Escape cancels.
      await app.press("id:desktop-sidebar-settled-toggle");
      await app.waitFor("id:desktop-settled-session-ses_desk_settled");
      await app.press("id:desktop-settled-session-ses_desk_settled");
      await app.keyboard.press("enter");
      await app.waitFor(renameInput);
      await app.keyboard.press("escape");
      await app.waitFor(renameInput, { state: "gone" });

      // 6. Switching sidebar view via Mod+E disarms Enter rename.
      await app.press(row);
      await app.keyboard.press("mod+e");
      await app.waitFor(row);
      await app.keyboard.press("enter");
      await app.wait(80);
      expect(app.shows(renameInput)).toBe(false);

      // 7. Multi-window isolation: arming in window 1 then opening/focusing window 2 does not trigger rename in window 1,
      // and arming in window 2 only renames inside window 2.
      await app.press(row);
      await app.keyboard.press("mod+shift+n");
      await app.waitUntil(() => app.windowIds().includes("main-2"));
      await app.waitUntil(() => app.window("main-2").state()?.focused === true);
      await app.keyboard.press("enter");
      await app.wait(80);
      expect(app.layout(first + "desktop-session-rename-input")).toBeNull();
      expect(app.layout(second + "desktop-session-rename-input")).toBeNull();

      await app.waitFor(second + "desktop-session-row-ses_desk_1");
      await app.press(second + "desktop-session-row-ses_desk_1");
      await app.keyboard.press("enter");
      await app.waitFor(second + "desktop-session-rename-input");
      expect(app.layout(first + "desktop-session-rename-input")).toBeNull();
      await app.keyboard.press("escape");
      await app.waitFor(second + "desktop-session-rename-input", { state: "gone" });
    `, { platform, localConnection: true });
  }, 65_000);

  test('renames a single-clicked remote project session on Enter in both Projects and Tasks views', () => {
    runDesktopSmoke(`
      const projectRow = "id:desktop-remote-session-remote-project-ses_remote";
      const renameInput = "id:desktop-session-rename-input";

      await app.setViewport(1280, 800);
      await app.press("id:desktop-sidebar-view-projects");
      await app.waitFor(projectRow);

      // 1. Projects view: single-click remote session -> Enter -> rename -> Enter commits.
      await app.press(projectRow);
      await app.keyboard.press("enter");
      await app.waitFor(renameInput);
      await app.clear(renameInput);
      await app.type(renameInput, "Remote renamed in Projects");
      await app.keyboard.press("enter");
      await app.waitFor(renameInput, { state: "gone" });
      await app.waitFor("Remote renamed in Projects");

      // 2. Tasks view: single-click remote task card -> Enter -> rename -> Enter commits.
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor("Remote renamed in Projects");
      await app.press("Remote renamed in Projects");
      await app.keyboard.press("enter");
      await app.waitFor(renameInput);
      await app.clear(renameInput);
      await app.type(renameInput, "Remote renamed in Tasks");
      await app.keyboard.press("enter");
      await app.waitFor(renameInput, { state: "gone" });
      await app.waitFor("Remote renamed in Tasks");

      // 3. Context menu also offers inline Rename for online remote sessions.
      await app.press("id:desktop-sidebar-view-projects");
      await app.waitFor(projectRow);
      await app.rightClick(projectRow);
      await app.chooseMenuItem("Rename");
      await app.waitFor(renameInput);
      await app.keyboard.press("escape");
      await app.waitFor(renameInput, { state: "gone" });
    `, { platform: 'macos', mixedTaskOrder: true });
  }, 60_000);

  test('routes Cmd+F to the focused file editor and back to the conversation', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.press("id:desktop-header-right-panel-button");
      await app.waitFor("GUIDE.md");
      await app.press("GUIDE.md");
      await app.waitFor("Migration steps");
      await app.press("Migration steps");
      await app.keyboard.press("mod+f");
      expect(app.shows("id:desktop-transcript-find-bar")).toBe(false);
      await app.waitFor("id:desktop-file-find-input");
      await app.type("id:desktop-file-find-input", "Migration");
      await app.waitFor("1 / 1");
      await app.clear("id:desktop-file-find-input");
      await app.type("id:desktop-file-find-input", "i");
      await app.waitFor("2 / 3");
      await app.keyboard.press("mod+g");
      await app.waitFor("3 / 3");
      await app.keyboard.press("shift+enter");
      await app.waitFor("2 / 3");
      await app.keyboard.press("mod+f");
      expect(app.shows("id:desktop-transcript-find-bar")).toBe(false);
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-file-find-bar", { state: "gone" });
      await app.type("id:desktop-composer-editor", "draft");
      await app.keyboard.press("mod+f");
      await app.waitFor("id:desktop-transcript-find-bar");
      await app.press("Migration steps");
      await app.keyboard.press("mod+f");
      await app.waitFor("id:desktop-file-find-input");
      await app.type("id:desktop-file-find-input", "not-in-file");
      await app.waitFor("0 / 0");
      expect(app.enabled("id:desktop-file-find-next")).toBe(false);
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-file-find-bar", { state: "gone" });
      expect(app.shows("id:desktop-transcript-find-bar")).toBe(true);
    `, { platform: 'macos' });
  }, 60_000);

  test('supports Cmd+F in-conversation find with compact floating bar, match navigation, and auto-scroll', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("id:desktop-composer-card");

      // Open compact find bar via Cmd+F
      await app.keyboard.press("mod+f");
      await app.waitFor("id:desktop-transcript-find-bar");
      const bar = app.layout("id:desktop-transcript-find-bar");
      expect(bar.height).toBeLessThanOrEqual(38);
      expect(bar.width).toBeLessThanOrEqual(320);

      // Search for a phrase from an off-screen earlier turn -> matches #1 and #10 and scrolls into view
      await app.type("id:desktop-transcript-find-input", "Older user prompt #1");
      await app.waitFor("1 / 2");
      await app.waitFor("Older user prompt #1");

      // Step forward via Mod+G and backward via Shift+Enter
      await app.keyboard.press("mod+g");
      await app.waitFor("2 / 2");
      await app.keyboard.press("shift+enter");
      await app.waitFor("1 / 2");

      // Non-matching query displays 0 / 0 and disables prev/next navigation
      await app.clear("id:desktop-transcript-find-input");
      await app.type("id:desktop-transcript-find-input", "no-such-phrase-xyz");
      await app.waitFor("0 / 0");
      expect(app.enabled("id:desktop-transcript-find-next")).toBe(false);
      expect(app.enabled("id:desktop-transcript-find-prev")).toBe(false);

      // Escape closes the find bar cleanly
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-transcript-find-bar", { state: "gone" });
    `, { platform: 'macos', longHistoryCount: 10 });
  }, 60_000);

  test('bounds wide persisted workbench width in narrow zoomed windows so opening right panel never shifts sidebar off-screen', () => {
    const entryPath = path.join(nshRoot, 'desktop-test-app.tsx');
    runDesktopSmoke(`
      const seededStorage = {
        ...app.storage(),
        "yuri.nsh.desktop.layout.v1": JSON.stringify({
          sidebarOpen: true,
          sidebarWidth: 260,
          sidebarView: "projects",
          contextPanelOpen: false,
          contextPanelWidth: 1251,
          rightSidebarOpen: false,
          rightSidebarTab: "files",
          zoomFactor: 1.1,
        }),
      };

      const narrow = await open(${JSON.stringify(entryPath)}, {
        platform: "macos",
        width: 1020,
        height: 760,
        network: "live",
        storage: seededStorage,
      });
      await narrow.waitFor("Yuri Workspace");
      await narrow.press("Desktop smoke session");
      await narrow.waitFor("Welcome to Yuri Desktop NSH");
      await narrow.waitFor("id:desktop-composer-editor");

      // Trigger BTW via /btw in a narrow zoomed window where 260 + 350 + 1251 >> viewport,
      // exercising both workbench sizing and auto-focus on id:desktop-btw-input.
      await narrow.type("id:desktop-composer-editor", "/btw");
      await narrow.keyboard.press("enter");
      await narrow.waitFor("id:desktop-workbench");
      await narrow.waitFor("id:desktop-btw-panel");
      await narrow.waitFor("id:desktop-btw-input");
      await narrow.wait(320);

      const sidebarBox = narrow.layout("id:desktop-sidebar");
      const wbBox = narrow.layout("id:desktop-workbench");
      const btwInputBox = narrow.layout("id:desktop-btw-input");
      expect(sidebarBox).not.toBeNull();
      expect(wbBox).not.toBeNull();
      expect(btwInputBox).not.toBeNull();
      // Left sidebar must remain anchored at the window's left edge (never shifted off-screen).
      expect(sidebarBox.x).toBeGreaterThanOrEqual(-1);
      expect(sidebarBox.x).toBeLessThanOrEqual(2);
      expect(sidebarBox.width).toBeGreaterThanOrEqual(240);
      // Right workbench and focused BTW input must fit inside the logical viewport without overflowing right.
      const logicalWidth = 1020 / 1.1;
      expect(wbBox.x + wbBox.width).toBeLessThanOrEqual(logicalWidth + 4);
      expect(wbBox.width).toBeLessThan(600);
      expect(wbBox.width).toBeGreaterThanOrEqual(280);
      expect(btwInputBox.x + btwInputBox.width).toBeLessThanOrEqual(logicalWidth + 4);

      // Expanding the window back to a wide display restores the wide persisted workbench preference.
      await narrow.setViewport(1920, 960);
      await narrow.wait(220);
      const wideWbBox = narrow.layout("id:desktop-workbench");
      expect(wideWbBox).not.toBeNull();
      expect(wideWbBox.width).toBeGreaterThan(1000);
      const wideSidebarBox = narrow.layout("id:desktop-sidebar");
      expect(wideSidebarBox.x).toBeGreaterThanOrEqual(-1);
      expect(wideSidebarBox.x).toBeLessThanOrEqual(2);
    `, { platform: 'macos' });
  }, 60_000);

  test('keeps streamed plain-text reply CHAT_OK completely above the composer at 1280x673 after overflowing history (from bottom and from slight upward scroll)', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 673);
      await app.waitFor("Yuri Workspace");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("id:desktop-composer-card");
      await app.wait(250);

      // 1. Send plain-text message while following at bottom -> CHAT_OK must stay fully above composer card.
      await app.type("id:desktop-composer-input", "Reply only CHAT_OK. No tools.");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "Reply only CHAT_OK. No tools.");
      await app.press("id:desktop-composer-send");
      await app.waitFor("CHAT_OK", { timeout: 6000 });
      await app.wait(600);

      const card1 = app.layout("id:desktop-composer-card");
      const chatOk1 = app.layout("text:CHAT_OK");
      const inset1 = app.layout("id:desktop-transcript-composer-inset");
      expect(card1).not.toBeNull();
      expect(chatOk1).not.toBeNull();
      expect(inset1).not.toBeNull();
      expect(chatOk1.y + chatOk1.height).toBeLessThanOrEqual(card1.y - 24);
      expect(inset1.y).toBeGreaterThanOrEqual(chatOk1.y + chatOk1.height);
      expect(app.shows("id:desktop-scroll-to-bottom")).toBe(false);

      // 2. Scroll slightly up (< JUMP_BUTTON_THRESHOLD, detaching following without showing jump button),
      //    then send another message -> reply must still auto-scroll cleanly above the composer.
      await app.scroll("id:desktop-chat-transcript", -60);
      await app.wait(150);
      expect(app.shows("id:desktop-scroll-to-bottom")).toBe(false);
      await app.type("id:desktop-composer-input", "Second turn after slight scroll");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "Second turn after slight scroll");
      await app.press("id:desktop-composer-send");
      await app.waitFor("CHAT_OK_2", { timeout: 6000 });
      await app.wait(600);

      const card2 = app.layout("id:desktop-composer-card");
      const chatOk2 = app.layout("text:CHAT_OK_2");
      expect(card2).not.toBeNull();
      expect(chatOk2).not.toBeNull();
      expect(chatOk2.y + chatOk2.height).toBeLessThanOrEqual(card2.y - 24);
      expect(app.shows("id:desktop-scroll-to-bottom")).toBe(false);
    `, { platform: 'macos', localConnection: true, longHistoryCount: 6, streamPromptReply: 'CHAT_OK' });
  }, 60_000);
});
