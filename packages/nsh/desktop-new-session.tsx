import { cleanup, computed, effect, platform, Scroll, signal, Text, untracked, View } from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import { isPrimaryMode } from '../ui/src/components/chat/mobileControlsUtils';
import { localAttachmentURI } from './attachments';
import { NativeAgentAvatar, NativeModelLogo } from './chat-identity';
import { ChatModels } from './chat-models';
import { compactVariantLabel, variantLabel } from './chat-models-helpers';
import { Icon } from './Icon';
import { t } from './i18n';
import { list, record, text, unwrap, type Attachment, type Project, type Row } from './model';
import type { NativeNewSessionSelection } from './new-session';
import {
  agentDraftSelection,
  BUILTIN_STARTERS,
  DEFAULT_GLOBAL_STARTERS,
  getBuiltInStarter,
  globalStarterRefs,
  normalizeStarterLabel,
  projectDraftAgent,
  resolveStarters,
  starterKey,
  type DraftStarterRef,
} from './new-session-ui-helpers';
import { NativeProjectIcon } from './projects-icon';
import { native, query, sessionPath } from './runtime';
import { app, captureHostRequest, createSession, refresh, run } from './state';
import {
  cacheDesktopCatalog,
  cachedCatalogFor,
  cachedCatalogProvidersFor,
  extractProviderRows,
  nextThinkingVariant,
  parseOpencodeConfig,
  resolveModelDisplayName,
  resolveNewSessionDefaultSelection,
  type DesktopCatalogModel,
} from './desktop-model-catalog';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopSpinner,
  DesktopToastHost,
} from './desktop-motion';
import { DesktopLeaderKeyHint, subscribeDesktopShortcutCommand } from './desktop-shortcuts';
import {
  desktopCurrentDirectory,
  desktopOpenSession,
  desktopState,
} from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import {
  createDesktopDictation,
  DesktopDictationButton,
  desktopDictationAvailable,
  desktopVoiceInputPlaceholder,
} from './desktop-voice';

type StarterPickerSection = 'built-in' | 'command' | 'skill';

type StarterPickerEntry = {
  ref: DraftStarterRef;
  key: string;
  label: string;
  icon: typeof BUILTIN_STARTERS[number]['icon'] | 'terminal-box' | 'book-open';
  section: StarterPickerSection;
};

type BranchWorktreeEntry = {
  path: string;
  branch: string;
  name: string;
};

const STARTER_PICKER_SECTIONS: ReadonlyArray<{
  key: StarterPickerSection;
  headingKey:
    | 'chat.draftStarters.sectionBuiltIn'
    | 'chat.draftStarters.sectionCommands'
    | 'chat.draftStarters.sectionSkills';
}> = [
  { key: 'built-in', headingKey: 'chat.draftStarters.sectionBuiltIn' },
  { key: 'command', headingKey: 'chat.draftStarters.sectionCommands' },
  { key: 'skill', headingKey: 'chat.draftStarters.sectionSkills' },
];

export function DesktopNewSessionWelcome() {
  const p = () => desktopPalette();
  const asrSupported = () => desktopDictationAvailable();
  const draftText = signal('');
  const submitting = signal(false);
  const attachments = signal<Attachment[]>([]);
  const draftSelection = signal<NativeNewSessionSelection>({});
  const userManuallyPickedModel = signal(false);
  const userManuallyPickedAgent = signal(false);
  const pickerOpen = signal<'model' | 'agent' | null>(null);
  const branchPickerOpen = signal(false);
  const branchSearch = signal('');
  const currentBranch = signal('');
  const gitBranches = signal<string[]>([]);
  const gitWorktrees = signal<BranchWorktreeEntry[]>([]);
  const branchCheckingOut = signal(false);
  const projectHovered = signal(false);
  const branchHovered = signal(false);
  const starterRefs = signal<DraftStarterRef[]>([...DEFAULT_GLOBAL_STARTERS]);
  const starterCommands = signal<Row[]>([]);
  const starterSkills = signal<Row[]>([]);
  const starterPickerOpen = signal(false);
  const starterSearch = signal('');
  const savingStarters = signal(false);
  const catalogModels = signal<DesktopCatalogModel[]>([]);
  const catalogProviders = signal<Row[]>([]);
  const catalogAgents = signal<Row[]>([]);
  const primaryAgents = signal<string[]>(['build', 'plan']);
  const actionToast = signal<{ title: string; kind?: 'error' | 'info' | 'success' } | null>(null);

  let alive = true;
  let hydrateSerial = 0;
  let branchHydrateSerial = 0;
  let actionToastTimer: ReturnType<typeof setTimeout> | undefined;
  let pickerOpenTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    alive = false;
    hydrateSerial++;
    branchHydrateSerial++;
    if (actionToastTimer !== undefined) {
      clearTimeout(actionToastTimer);
      actionToastTimer = undefined;
    }
    if (pickerOpenTimer !== undefined) {
      clearTimeout(pickerOpenTimer);
      pickerOpenTimer = undefined;
    }
  });

  function showActionToast(title: string, kind: 'info' | 'success' | 'error' = 'info') {
    if (actionToastTimer !== undefined) {
      clearTimeout(actionToastTimer);
      actionToastTimer = undefined;
    }
    actionToast.set({ title, kind });
    actionToastTimer = setTimeout(() => {
      actionToastTimer = undefined;
      if (alive) actionToast.set(null);
    }, 2400);
  }

  const dictation = createDesktopDictation({
    getText: () => draftText(),
    setText: next => draftText.set(next),
    disabled: () => submitting(),
    onError: msg => showActionToast(msg, 'error'),
  });

  const hostScope = computed(() => {
    const conn = app.connection();
    return conn ? `${conn.id}:${conn.authorizationID ?? ''}` : '';
  });

  const selectedProject = computed<Project | null>(() => {
    const explicit = desktopState.draftProject();
    if (explicit) return explicit;
    const activeId = desktopState.activeProjectId();
    if (activeId) {
      const found = app.projects().find(item => item.id === activeId);
      if (found) return found;
    }
    return app.projects()[0] ?? null;
  });

  const directory = computed(() => {
    return desktopState.draftDirectory() || selectedProject()?.path || desktopCurrentDirectory(app.projects());
  });

  // Reset draft state cleanly when switching hosts or re-authorizing
  let previousHostScope: string | undefined;
  effect(() => {
    const scopeKey = hostScope();
    if (previousHostScope !== undefined && previousHostScope !== scopeKey) {
      untracked(() => {
        hydrateSerial++;
        branchHydrateSerial++;
        dictation.cancel();
        catalogModels.set([]);
        catalogProviders.set([]);
        catalogAgents.set([]);
        primaryAgents.set(['build', 'plan']);
        draftSelection.set({});
        userManuallyPickedModel.set(false);
        userManuallyPickedAgent.set(false);
        draftText.set('');
        attachments.set([]);
        pickerOpen.set(null);
        branchPickerOpen.set(false);
        branchSearch.set('');
        currentBranch.set('');
        gitBranches.set([]);
        gitWorktrees.set([]);
        starterRefs.set([...DEFAULT_GLOBAL_STARTERS]);
        starterCommands.set([]);
        starterSkills.set([]);
        starterPickerOpen.set(false);
        starterSearch.set('');
      });
    }
    previousHostScope = scopeKey;
  });

  function hydrateGitBranches(dir: string, scopeKey: string) {
    const serial = ++branchHydrateSerial;
    if (!dir || !scopeKey) {
      currentBranch.set('');
      gitBranches.set([]);
      gitWorktrees.set([]);
      return;
    }
    const req = captureHostRequest();
    void Promise.allSettled([
      req(`/api/git/branches?${query(dir)}`),
      req(`/api/git/worktrees?${query(dir)}`),
    ]).then(([branchRes, worktreeRes]) => {
      if (!alive || serial !== branchHydrateSerial || hostScope() !== scopeKey) return;
      if (branchRes.status === 'fulfilled') {
        const data = record(branchRes.value);
        const all = Array.isArray(data.all)
          ? [
              ...new Set(
                data.all
                  .filter(
                    (value): value is string =>
                      typeof value === 'string' &&
                      value.length > 0 &&
                      !value.startsWith('-') &&
                      !/^remotes\/.+\/HEAD$/.test(value),
                  )
                  .map(value => (value.startsWith('remotes/') ? value.slice(8) : value)),
              ),
            ]
          : [];
        currentBranch.set(typeof data.current === 'string' ? data.current.trim() : '');
        gitBranches.set(all);
      } else {
        currentBranch.set('');
        gitBranches.set([]);
      }
      if (worktreeRes.status === 'fulfilled' && Array.isArray(worktreeRes.value)) {
        gitWorktrees.set(
          list(worktreeRes.value)
            .map(item => ({
              path: text(item.path),
              branch: text(item.branch).trim(),
              name: text(item.name),
            }))
            .filter(item => !!item.path),
        );
      } else {
        gitWorktrees.set([]);
      }
    });
  }

  effect(() => {
    const dir = directory();
    const scopeKey = hostScope();
    untracked(() => hydrateGitBranches(dir, scopeKey));
  });

  // Hydrate model display names, primary agents, /api/config, starters, commands, skills, and Electron-aligned default model/agent
  effect(() => {
    const dir = directory();
    const project = selectedProject();
    const scopeKey = hostScope();
    if (!scopeKey) return;
    const serial = ++hydrateSerial;
    const capturedScope = scopeKey;
    untracked(() => {
      const cachedModels = cachedCatalogFor(capturedScope, dir);
      if (cachedModels && cachedModels.length > 0) {
        catalogModels.set(cachedModels);
      }
      const cachedProviders = cachedCatalogProvidersFor(capturedScope, dir);
      if (cachedProviders && cachedProviders.length > 0) {
        catalogProviders.set(cachedProviders);
      }

      const req = captureHostRequest();
      void Promise.allSettled([
        req(`/api/config/catalog/providers${dir ? `?${query(dir)}` : ''}`),
        req('/api/config/settings'),
        req(`/api/agent${dir ? `?${query(dir)}` : ''}`),
        req(`/api/config${dir ? `?${query(dir)}` : ''}`),
        req(`/api/command${dir ? `?${query(dir)}` : ''}`),
        req(`/api/config/skills?summary=true${dir ? `&${query(dir)}` : ''}`),
      ]).then(([catalogRes, settingsRes, agentsRes, configRes, commandsRes, skillsRes]) => {
        if (!alive || serial !== hydrateSerial || hostScope() !== capturedScope) return;

        let rawProviders = catalogProviders();
        if (catalogRes.status === 'fulfilled') {
          const extracted = extractProviderRows(catalogRes.value);
          if (extracted.length > 0) {
            rawProviders = extracted;
            catalogProviders.set(extracted);
          }
          const parsedCatalog = cacheDesktopCatalog(capturedScope, dir, extracted);
          if (parsedCatalog.length > 0) {
            catalogModels.set(parsedCatalog);
          }
        }

        let effectiveAgents = catalogAgents();
        if (agentsRes.status === 'fulfilled') {
          const rawAgents = unwrap(agentsRes.value);
          if (Array.isArray(rawAgents)) {
            const filtered = list(rawAgents)
              .filter(
                agent =>
                  agent.hidden !== true &&
                  Boolean(text(agent.id) || text(agent.name)) &&
                  isPrimaryMode(typeof agent.mode === 'string' ? agent.mode : undefined),
              )
              .map(projectDraftAgent);
            effectiveAgents = filtered;
            catalogAgents.set(filtered);
            const names = [...new Set(filtered.map(agent => text(agent.name)).filter(Boolean))];
            if (names.length > 0) primaryAgents.set(names);
          }
        }

        if (commandsRes.status === 'fulfilled') {
          const rawCommands = unwrap(commandsRes.value);
          const cmdRows = Array.isArray(rawCommands)
            ? list(rawCommands)
            : Array.isArray(record(commandsRes.value).commands)
              ? list(record(commandsRes.value).commands)
              : [];
          starterCommands.set(cmdRows);
        }

        if (skillsRes.status === 'fulfilled') {
          const skillObj = record(skillsRes.value);
          const rawSkills = Array.isArray(skillObj.skills)
            ? skillObj.skills
            : unwrap(skillsRes.value);
          if (Array.isArray(rawSkills)) {
            starterSkills.set(list(rawSkills));
          }
        }

        const settings = settingsRes.status === 'fulfilled' ? record(settingsRes.value) : {};
        if (settingsRes.status === 'fulfilled') {
          starterRefs.set(globalStarterRefs(settings));
        }
        const opencode = configRes.status === 'fulfilled' ? parseOpencodeConfig(configRes.value) : {};
        const resolved = resolveNewSessionDefaultSelection({
          project,
          directory: dir,
          agents: effectiveAgents,
          providers: rawProviders,
          settings,
          opencode,
        });

        const prev = draftSelection();
        const nextAgent = userManuallyPickedAgent() ? prev.agent : (resolved.agent ?? prev.agent);
        const nextModel = userManuallyPickedModel() ? prev.model : (resolved.model ?? prev.model);
        const changed =
          nextAgent !== prev.agent ||
          nextModel?.providerID !== prev.model?.providerID ||
          nextModel?.id !== prev.model?.id ||
          nextModel?.variant !== prev.model?.variant;
        if (changed) {
          draftSelection.set({
            ...(nextAgent ? { agent: nextAgent } : {}),
            ...(nextModel ? { model: nextModel } : {}),
          });
        }
      });
    });
  });

  const headingText = computed(() => {
    const proj = selectedProject();
    if (proj?.name) {
      return t('chat.emptyState.draftTitleWithProject', { project: proj.name });
    }
    return t('chat.emptyState.draftTitle');
  });

  const activeAgent = computed(() => draftSelection().agent || 'build');

  function cycleAgent(dir: 1 | -1) {
    if (submitting()) return;
    const agents = primaryAgents().length > 0 ? primaryAgents() : ['build', 'plan'];
    if (agents.length <= 1) return;
    const currentAgent = activeAgent();
    const idx = agents.indexOf(currentAgent);
    const nextAgent = agents[((idx >= 0 ? idx : 0) + dir + agents.length) % agents.length];
    if (!nextAgent || nextAgent === currentAgent) return;
    const prev = draftSelection();
    const next = agentDraftSelection(prev, nextAgent, catalogAgents(), catalogProviders(), true);
    userManuallyPickedAgent.set(true);
    if (
      next.model?.providerID !== prev.model?.providerID ||
      next.model?.id !== prev.model?.id
    ) {
      userManuallyPickedModel.set(true);
    }
    draftSelection.set(next);
  }

  function cycleThinkingVariant() {
    if (submitting()) return;
    const m = draftSelection().model;
    if (!m) return;
    const next = nextThinkingVariant(m.providerID, m.id, m.variant, catalogModels());
    if (next === null) return;
    userManuallyPickedModel.set(true);
    draftSelection.set({
      ...draftSelection(),
      model: {
        providerID: m.providerID,
        id: m.id,
        ...(next ? { variant: next } : {}),
      },
    });
    showActionToast(
      `${t('chat.modelControls.thinking')}: ${variantLabel(next, t('chat.modelControls.default'))}`,
      'info',
    );
  }

  const selectedModelLabel = computed(() => {
    const m = draftSelection().model;
    if (!m) return t('chat.modelControls.model');
    return resolveModelDisplayName(m.providerID, m.id, catalogModels()) || m.id;
  });

  const draftPickerAdapter = computed(() => {
    const dir = directory();
    return {
      directory: dir,
      current: () => pickerOpen() !== null,
      selection: () => draftSelection(),
      select: async (next: NativeNewSessionSelection) => {
        const prev = draftSelection();
        const modelChanged =
          next.model?.providerID !== prev.model?.providerID ||
          next.model?.id !== prev.model?.id ||
          next.model?.variant !== prev.model?.variant;
        const agentChanged = next.agent !== prev.agent;
        if (pickerOpen() === 'model' || modelChanged) {
          userManuallyPickedModel.set(true);
        }
        if (pickerOpen() === 'agent' || agentChanged) {
          userManuallyPickedAgent.set(true);
        }
        draftSelection.set(next);
      },
      status: () => 'ready' as const,
    };
  });

  const isDraftActive = computed(
    () =>
      desktopState.activeMainTab() === 'chat' &&
      desktopState.newSessionDraftOpen() &&
      !desktopState.activeChat(),
  );

  effect(() => {
    if (!isDraftActive()) return;
    cleanup(
      subscribeDesktopShortcutCommand(cmd => {
        if (!alive || !isDraftActive() || submitting()) return;
        if (cmd === 'toggle-model-picker') {
          if (pickerOpen() === 'model') {
            pickerOpen.set(null);
          } else {
            if (pickerOpenTimer !== undefined) clearTimeout(pickerOpenTimer);
            pickerOpenTimer = setTimeout(() => {
              pickerOpenTimer = undefined;
              if (alive && isDraftActive() && !submitting()) {
                pickerOpen.set('model');
              }
            }, 0);
          }
        } else if (cmd === 'toggle-agent-picker') {
          if (pickerOpen() === 'agent') {
            pickerOpen.set(null);
          } else {
            if (pickerOpenTimer !== undefined) clearTimeout(pickerOpenTimer);
            pickerOpenTimer = setTimeout(() => {
              pickerOpenTimer = undefined;
              if (alive && isDraftActive() && !submitting()) {
                pickerOpen.set('agent');
              }
            }, 0);
          }
        } else if (cmd === 'cycle-thinking-variant') {
          cycleThinkingVariant();
        } else if (cmd === 'open-draft-project-picker') {
          openProjectPicker();
        } else if (cmd === 'open-draft-branch-picker') {
          if (branchPickerOpen()) {
            branchPickerOpen.set(false);
          } else {
            branchSearch.set('');
            branchPickerOpen.set(true);
            hydrateGitBranches(directory(), hostScope());
          }
        } else if (cmd === 'compact-session') {
          showActionToast(t('chat.chatInput.toast.openSessionFirst'), 'info');
        }
      }),
    );
  });

  function openProjectPicker() {
    const projects = app.projects();
    if (!projects.length) {
      desktopState.addProjectDialogOpen.set(true);
      return;
    }
    if (isDesktopAvailable) {
      const items: MenuItem[] = [
        ...projects.map(proj => ({
          label: proj.name,
          checked: selectedProject()?.id === proj.id,
          onSelect: () => {
            desktopState.draftProject.set(proj);
            desktopState.activeProjectId.set(proj.id);
            desktopState.draftDirectory.set(proj.path);
          },
        })),
        { type: 'separator' },
        {
          label: t('sessions.sidebar.header.actions.addProject'),
          onSelect: () => desktopState.addProjectDialogOpen.set(true),
        },
      ];
      void Menu.popup(items);
    } else {
      const idx = projects.findIndex(item => item.id === selectedProject()?.id);
      const next = projects[(idx + 1) % projects.length];
      if (next) {
        desktopState.draftProject.set(next);
        desktopState.activeProjectId.set(next.id);
        desktopState.draftDirectory.set(next.path);
      }
    }
  }

  async function handlePickAttachment() {
    const scope = app.runtimeScope();
    const capturedScope = hostScope();
    if (!scope || submitting()) return;
    try {
      const picked = await native('runtime.pickAttachment', {
        expectedHost: scope,
        mode: 'file',
      });
      if (!picked || !alive || hostScope() !== capturedScope) return;
      const items = Array.isArray(picked) ? picked : [picked];
      const next: Attachment[] = [];
      for (const raw of items) {
        const row = record(raw);
        const uri = text(row.uri);
        const name = text(row.name);
        const mime = text(row.mime) || 'application/octet-stream';
        if (uri && name) {
          next.push({ kind: 'session', uri, name, mime });
        }
      }
      if (next.length > 0) {
        const existing = attachments();
        const existingUris = new Set(existing.map(a => (a.kind === 'contact' ? a.attachmentID : a.uri)));
        const merged = [...existing, ...next.filter(a => a.kind !== 'contact' && !existingUris.has(a.uri))];
        attachments.set(merged);
      }
    } catch {
      // User cancelled or attachment pick failed.
    }
  }

  function removeAttachment(target: Attachment) {
    attachments.set(
      attachments().filter(item => {
        if (item.kind === 'contact' || target.kind === 'contact') return item !== target;
        return item.uri !== target.uri;
      }),
    );
  }

  async function submitPrompt(overrideText?: string) {
    const prompt = (overrideText ?? draftText()).trim();
    const pendingFiles = attachments();
    const project = selectedProject();
    if ((!prompt && pendingFiles.length === 0) || submitting()) return;
    if (!project) {
      desktopState.addProjectDialogOpen.set(true);
      return;
    }

    const capturedScope = hostScope();
    const isStillCurrent = () => alive && hostScope() === capturedScope;

    submitting.set(true);
    try {
      await run(async () => {
        const targetDir = directory() || project.path;
        const created = await createSession({ ...project, path: targetDir });
        if (!isStillCurrent()) return;
        const req = captureHostRequest();
        const sel = draftSelection();

        if (sel.agent) {
          await req(
            `${sessionPath(created.id, 'agent')}?${query(created.directory)}`,
            'POST',
            { agent: sel.agent },
          );
          if (!isStillCurrent()) return;
        }
        if (sel.model) {
          await req(
            `${sessionPath(created.id, 'model')}?${query(created.directory)}`,
            'POST',
            {
              model: {
                providerID: sel.model.providerID,
                id: sel.model.id,
                ...(sel.model.variant ? { variant: sel.model.variant } : {}),
              },
            },
          );
          if (!isStillCurrent()) return;
        }

        const uploadedFiles: Array<{ uri: string; name?: string }> = [];
        const scope = app.runtimeScope();
        for (const att of pendingFiles) {
          if (att.kind === 'contact') continue;
          if (localAttachmentURI(att.uri) && scope) {
            const uploaded = record(
              await native('runtime.uploadStagedAttachment', {
                uri: att.uri,
                name: att.name,
                mime: att.mime,
                expectedHost: scope,
              }),
            );
            if (!isStillCurrent()) return;
            const remoteUri = text(uploaded.uri);
            if (remoteUri) uploadedFiles.push({ uri: remoteUri, name: att.name });
          } else if (att.uri) {
            uploadedFiles.push({ uri: att.uri, name: att.name });
          }
        }

        const promptId = `desktop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await req(
          `${sessionPath(created.id, 'prompt')}?${query(created.directory)}`,
          'POST',
          {
            id: promptId,
            text: prompt,
            delivery: 'send',
            ...(uploadedFiles.length > 0 ? { files: uploadedFiles } : {}),
          },
        );
        if (!isStillCurrent()) return;
        draftText.set('');
        attachments.set([]);
        userManuallyPickedModel.set(false);
        userManuallyPickedAgent.set(false);
        desktopOpenSession(created);
        void refresh();
      });
    } finally {
      if (alive) submitting.set(false);
    }
  }

  const filteredBranches = computed(() => {
    const q = branchSearch().trim().toLowerCase();
    const all = gitBranches();
    if (!q) return all.slice(0, 60);
    return all.filter(name => name.toLowerCase().includes(q)).slice(0, 60);
  });

  async function selectBranch(branchName: string) {
    const dir = directory();
    const capturedScope = hostScope();
    if (!dir || !branchName || branchCheckingOut()) return;
    if (branchName === currentBranch()) {
      branchPickerOpen.set(false);
      return;
    }
    const existingWorktree = gitWorktrees().find(
      tree => tree.branch === branchName && tree.path !== dir,
    );
    if (existingWorktree) {
      desktopState.draftDirectory.set(existingWorktree.path);
      branchPickerOpen.set(false);
      showActionToast(
        t('chat.chatInput.branchSwitch.usingExistingWorktree', { branch: branchName }),
        'success',
      );
      return;
    }
    branchCheckingOut.set(true);
    try {
      const req = captureHostRequest();
      const result = record(
        await req(`/api/git/checkout?${query(dir)}`, 'POST', { branch: branchName }),
      );
      if (!alive || hostScope() !== capturedScope) return;
      if (result.success === false) {
        throw new Error('checkout-failed');
      }
      currentBranch.set(branchName);
      branchPickerOpen.set(false);
      hydrateGitBranches(dir, capturedScope);
      showActionToast(t('gitView.toast.checkedOut', { name: branchName }), 'success');
    } catch {
      if (alive && hostScope() === capturedScope) {
        showActionToast(t('gitView.toast.checkoutFailed', { name: branchName }), 'error');
      }
    } finally {
      if (alive) branchCheckingOut.set(false);
    }
  }

  const resolvedStarters = computed(() =>
    resolveStarters(starterRefs(), 'global', starterCommands(), starterSkills(), t),
  );

  const pinnedStarterKeys = computed(() => new Set(starterRefs().map(starterKey)));

  const starterPickerEntries = computed<StarterPickerEntry[]>(() => {
    const q = starterSearch().trim().toLowerCase();
    const entries: StarterPickerEntry[] = [];
    const seen = new Set<string>();

    for (const builtin of BUILTIN_STARTERS) {
      const ref: DraftStarterRef = { type: 'command', name: builtin.name };
      const key = starterKey(ref);
      seen.add(key);
      entries.push({
        ref,
        key,
        label: t(builtin.labelKey),
        icon: builtin.icon,
        section: 'built-in',
      });
    }

    for (const cmd of starterCommands()) {
      const name = text(cmd.name).trim();
      if (!name || cmd.isBuiltIn === true || cmd.source === 'skill' || getBuiltInStarter(name)) {
        continue;
      }
      const ref: DraftStarterRef = { type: 'command', name };
      const key = starterKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        ref,
        key,
        label: normalizeStarterLabel(name),
        icon: 'terminal-box',
        section: 'command',
      });
    }

    for (const skill of starterSkills()) {
      const name = text(skill.name).trim();
      if (!name) continue;
      const ref: DraftStarterRef = { type: 'skill', name };
      const key = starterKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        ref,
        key,
        label: normalizeStarterLabel(name),
        icon: 'book-open',
        section: 'skill',
      });
    }

    if (!q) return entries;
    return entries.filter(
      entry =>
        entry.label.toLowerCase().includes(q) || entry.ref.name.toLowerCase().includes(q),
    );
  });

  async function togglePinnedStarter(entry: StarterPickerEntry) {
    if (savingStarters()) return;
    const capturedScope = hostScope();
    if (!capturedScope) return;
    const previous = starterRefs();
    const exists = previous.some(ref => starterKey(ref) === entry.key);
    const next = exists
      ? previous.filter(ref => starterKey(ref) !== entry.key)
      : [...previous, entry.ref];
    starterRefs.set(next);
    savingStarters.set(true);
    try {
      const req = captureHostRequest();
      const result = record(await req('/api/config/settings', 'PUT', { draftStarters: next }));
      if (!alive || hostScope() !== capturedScope) return;
      if (result.ok === false || result.success === false) {
        throw new Error('save-failed');
      }
    } catch {
      if (alive && hostScope() === capturedScope) {
        starterRefs.set(previous);
        showActionToast(t('common.unavailable'), 'error');
      }
    } finally {
      if (alive) savingStarters.set(false);
    }
  }

  function refreshStarterCatalog() {
    const dir = directory();
    const capturedScope = hostScope();
    if (!capturedScope) return;
    const req = captureHostRequest();
    void Promise.allSettled([
      req(`/api/command${dir ? `?${query(dir)}` : ''}`),
      req(`/api/config/skills?summary=true${dir ? `&${query(dir)}` : ''}`),
    ]).then(([commandsRes, skillsRes]) => {
      if (!alive || hostScope() !== capturedScope) return;
      if (commandsRes.status === 'fulfilled') {
        const rawCommands = unwrap(commandsRes.value);
        const cmdRows = Array.isArray(rawCommands)
          ? list(rawCommands)
          : Array.isArray(record(commandsRes.value).commands)
            ? list(record(commandsRes.value).commands)
            : [];
        starterCommands.set(cmdRows);
      }
      if (skillsRes.status === 'fulfilled') {
        const skillObj = record(skillsRes.value);
        const rawSkills = Array.isArray(skillObj.skills)
          ? skillObj.skills
          : unwrap(skillsRes.value);
        if (Array.isArray(rawSkills)) {
          starterSkills.set(list(rawSkills));
        }
      }
    });
  }

  const canSend = () => (draftText().trim().length > 0 || attachments().length > 0) && !submitting();

  const emptySendFill = () =>
    p().dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.10)';

  return (
    <View
      testID="desktop-new-session-welcome"
      style={{
        flex: 1,
        position: 'relative',
        backgroundColor: p().background,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingBottom: 56,
      }}
    >
      <View style={{ width: '100%', maxWidth: DESKTOP_GEOMETRY.chatMaxWidth }}>
        <Text
          style={{
            fontSize: 30,
            fontWeight: '400',
            color: p().foreground,
            textAlign: 'center',
            marginBottom: 24,
          }}
        >
          {headingText()}
        </Text>

        {/* Top-left context row above composer: Project + Git Branch (1:1 with Electron) */}
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 14,
            paddingHorizontal: 6,
            marginBottom: 8,
          }}
        >
          <Button
            testID="desktop-draft-project-chip"
            style={{
              paddingHorizontal: 6,
              paddingVertical: 4,
              borderRadius: 6,
              borderWidth: 0,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              backgroundColor: 'transparent',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onMouseEnter={() => projectHovered.set(true)}
            onMouseLeave={() => projectHovered.set(false)}
            onPress={openProjectPicker}
          >
            <If when={!!selectedProject()}>
              <NativeProjectIcon
                project={selectedProject()!}
                active={false}
                size={14}
                fallback={
                  <Icon
                    name="folder"
                    size={14}
                    color={projectHovered() ? p().foreground : p().mutedForeground}
                  />
                }
              />
            </If>
            <If when={!selectedProject()}>
              <Icon
                name="folder"
                size={14}
                color={projectHovered() ? p().foreground : p().mutedForeground}
              />
            </If>
            <Text
              style={{
                fontSize: 13,
                color: projectHovered() ? p().foreground : p().mutedForeground,
              }}
            >
              {selectedProject()?.name ?? t('sessions.sidebar.header.actions.addProject')}
            </Text>
          </Button>

          <If when={!!currentBranch() || gitBranches().length > 0}>
            <Popover
              open={branchPickerOpen()}
              placement="bottom"
              align="start"
              offset={6}
              margin={12}
              closeOnEscape
              closeOnPressOutside
              onOpenChange={e => {
                branchPickerOpen.set(e.open);
                if (e.open) {
                  branchSearch.set('');
                  hydrateGitBranches(directory(), hostScope());
                }
              }}
              popupStyle={{
                ...desktopGlassPopoverStyle(14),
                width: 280,
                maxWidth: '90%',
                maxHeight: 340,
                overflow: 'hidden',
                flexDirection: 'column',
                transformOrigin: 'top left',
                transitionProperty: 'opacity, transform',
                transitionDuration: '150ms',
                transitionTimingFunction: 'ease-out',
              }}
              popupStartingClass="opacity-0 scale-95"
              popupEndingClass="opacity-0 scale-95"
              trigger={
                <View
                  testID="desktop-draft-branch-chip"
                  role="button"
                  accessibilityLabel={t('mobile.header.metadata.branch')}
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 4,
                    borderRadius: 6,
                    borderWidth: 0,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    backgroundColor: branchPickerOpen() ? p().hover : 'transparent',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onMouseEnter={() => branchHovered.set(true)}
                  onMouseLeave={() => branchHovered.set(false)}
                >
                  <Icon
                    name="git-branch"
                    size={14}
                    color={
                      branchHovered() || branchPickerOpen()
                        ? p().foreground
                        : p().mutedForeground
                    }
                  />
                  <Text
                    style={{
                      fontSize: 13,
                      color:
                        branchHovered() || branchPickerOpen()
                          ? p().foreground
                          : p().mutedForeground,
                      maxWidth: 220,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {currentBranch() || t('gitView.branch.detachedHead')}
                  </Text>
                </View>
              }
            >
              <View
                testID="desktop-draft-branch-popover"
                style={{ width: '100%', flexDirection: 'column', padding: 8, gap: 6 }}
              >
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    paddingHorizontal: 8,
                    height: 30,
                    borderRadius: 8,
                    backgroundColor: desktopGlassInsetFill(),
                  }}
                >
                  <Icon name="search" size={13} color={p().mutedForeground} />
                  <Input
                    testID="desktop-draft-branch-search"
                    autoFocus
                    value={branchSearch()}
                    onChange={e => branchSearch.set(e.value)}
                    placeholder={t('chat.chatInput.draftPicker.searchBranches')}
                    style={{
                      flex: 1,
                      fontSize: 12.5,
                      color: p().foreground,
                      padding: 0,
                      borderWidth: 0,
                      backgroundColor: 'transparent',
                    }}
                  />
                </View>
                <View
                  style={{
                    height: 0.5,
                    backgroundColor: desktopGlassDividerColor(),
                  }}
                />
                <Scroll style={{ maxHeight: 260 }}>
                  <View style={{ flexDirection: 'column', gap: 2 }}>
                    <If when={filteredBranches().length === 0}>
                      <Text
                        style={{
                          fontSize: 12,
                          color: p().mutedForeground,
                          paddingHorizontal: 8,
                          paddingVertical: 10,
                          textAlign: 'center',
                        }}
                      >
                        {t('gitView.branch.empty')}
                      </Text>
                    </If>
                    <Each of={filteredBranches()} key={name => name}>
                      {branch => {
                        const isCurrent = () => branch() === currentBranch();
                        return (
                          <Button
                            testID={`desktop-draft-branch-item-${branch()}`}
                            disabled={branchCheckingOut()}
                            style={{
                              paddingHorizontal: 8,
                              paddingVertical: 6,
                              borderRadius: 8,
                              borderWidth: 0,
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              backgroundColor: isCurrent()
                                ? desktopGlassActiveFill()
                                : 'transparent',
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={{
                              backgroundColor: isCurrent()
                                ? desktopGlassActiveFill()
                                : desktopGlassHoverFill(),
                            }}
                            onPress={() => {
                              void selectBranch(branch());
                            }}
                          >
                            <View
                              style={{
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 6,
                                flex: 1,
                                minWidth: 0,
                              }}
                            >
                              <Icon
                                name="git-branch"
                                size={13}
                                color={isCurrent() ? p().foreground : p().mutedForeground}
                              />
                              <Text
                                style={{
                                  flex: 1,
                                  fontSize: 12.5,
                                  color: p().foreground,
                                  fontWeight: isCurrent() ? '500' : '400',
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {branch()}
                              </Text>
                            </View>
                            <If when={isCurrent()}>
                              <Icon name="check" size={13} color={p().primary} />
                            </If>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </Scroll>
              </View>
            </Popover>
          </If>
        </View>

        <If when={attachments().length > 0}>
          <View
            style={{
              flexDirection: 'row',
              flexWrap: 'wrap',
              gap: 6,
              paddingHorizontal: 2,
              marginBottom: 8,
            }}
          >
            <Each of={attachments()} key={att => (att.kind === 'contact' ? att.attachmentID : att.uri)}>
              {att => (
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 10,
                    borderWidth: 0,
                    backgroundColor: desktopGlassInsetFill(),
                  }}
                >
                  <Icon name="file-text" size={13} color={p().mutedForeground} />
                  <Text
                    style={{
                      fontSize: 12,
                      color: p().foreground,
                      maxWidth: 180,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {att().name}
                  </Text>
                  <Button
                    accessibilityLabel={t('chat.fileAttachment.actions.removeNamed', { name: att().name })}
                    style={{
                      width: 16,
                      height: 16,
                      borderRadius: 4,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    onPress={() => removeAttachment(att())}
                  >
                    <Icon name="close" size={11} color={p().mutedForeground} />
                  </Button>
                </View>
              )}
            </Each>
          </View>
        </If>

        <DesktopLeaderKeyHint showProjectAction showBranchAction />

        <View
          testID="desktop-new-session-composer"
          style={{
            borderRadius: 20,
            borderWidth: 0,
            backgroundColor: p().composerSurface,
            paddingHorizontal: 16,
            paddingTop: 14,
            paddingBottom: 10,
            gap: 8,
            ...(platform.os === 'android'
              ? {}
              : {
                  boxShadow: p().dark
                    ? '0 6px 24px rgba(0, 0, 0, 0.30), 0 1px 4px rgba(0, 0, 0, 0.16)'
                    : '0 4px 20px rgba(0, 0, 0, 0.06), 0 1px 3px rgba(0, 0, 0, 0.04)',
                }),
          }}
        >
          <Input
            testID="desktop-new-session-input"
            autoFocus
            multiline
            submitBehavior="submit"
            disabled={submitting()}
            value={draftText()}
            captureKeys={['tab', 'shift+tab', 'mod+enter']}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.modifiers.platform || e.modifiers.control)) {
                void submitPrompt();
                return;
              }
              if (e.key === 'Tab' && !e.modifiers.control && !e.modifiers.platform && !e.modifiers.alt) {
                cycleAgent(e.modifiers.shift ? -1 : 1);
              }
            }}
            onChange={e => draftText.set(e.value)}
            onSubmit={() => { void submitPrompt(); }}
            placeholder={desktopVoiceInputPlaceholder(asrSupported())}
            style={{
              minHeight: 44,
              maxHeight: 192,
              fontSize: 14,
              lineHeight: 22,
              color: p().foreground,
              paddingHorizontal: 2,
            }}
          />

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 2 }}>
            {/* Left rail: paperclip attach + voice dictation mic (matching Electron ChatInput left rail) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Button
                testID="desktop-new-session-attach"
                accessibilityLabel={t('chat.chatInput.actions.addAttachment')}
                disabled={submitting()}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => { void handlePickAttachment(); }}
              >
                <Icon name="attachment-2" size={16} color={p().mutedForeground} />
              </Button>
              <If when={asrSupported()}>
                <DesktopDictationButton
                  testID="desktop-new-session-dictation"
                  dictation={dictation}
                  disabled={submitting()}
                />
              </If>
            </View>

            {/* Right rail: Agent selector, Model selector + Circular Send button (matching Electron ChatInput) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>
              <Popover
                open={pickerOpen() === 'agent'}
                placement="top"
                align="end"
                offset={6}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                onOpenChange={e => { if (!submitting()) pickerOpen.set(e.open ? 'agent' : null); }}
                popupStyle={{
                  ...desktopGlassPopoverStyle(16),
                  width: 300,
                  maxWidth: '90%',
                  maxHeight: 340,
                  overflow: 'hidden',
                  flexDirection: 'column',
                  transformOrigin: 'bottom right',
                  transitionProperty: 'opacity, transform',
                  transitionDuration: '150ms',
                  transitionTimingFunction: 'ease-out',
                }}
                popupStartingClass="opacity-0 scale-95"
                popupEndingClass="opacity-0 scale-95"
                trigger={
                  <View
                    testID="desktop-new-session-agent-button"
                    role="button"
                    accessibilityLabel={t('chat.modelControls.selectAgent')}
                    disabled={submitting()}
                    style={{
                      width: 26,
                      height: 26,
                      borderRadius: 7,
                      borderWidth: 0,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: pickerOpen() === 'agent' ? p().selection : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  >
                    <NativeAgentAvatar name={activeAgent()} size={18} />
                  </View>
                }
              >
                <View testID="desktop-new-session-agent-popover" style={{ width: '100%', flexDirection: 'column' }}>
                  <ChatModels
                    draft={draftPickerAdapter()}
                    active={() => pickerOpen() === 'agent'}
                    initialTab="agent"
                    embedded
                    onCycleAgent={cycleAgent}
                    onDone={() => pickerOpen.set(null)}
                  />
                </View>
              </Popover>

              <Popover
                open={pickerOpen() === 'model'}
                placement="top"
                align="end"
                offset={6}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                onOpenChange={e => { if (!submitting()) pickerOpen.set(e.open ? 'model' : null); }}
                popupStyle={{
                  ...desktopGlassPopoverStyle(18),
                  width: 388,
                  maxWidth: '90%',
                  height: 390,
                  overflow: 'hidden',
                  flexDirection: 'column',
                  transformOrigin: 'bottom right',
                  transitionProperty: 'opacity, transform',
                  transitionDuration: '150ms',
                  transitionTimingFunction: 'ease-out',
                }}
                popupStartingClass="opacity-0 scale-95"
                popupEndingClass="opacity-0 scale-95"
                trigger={
                  <View
                    testID="desktop-new-session-model-button"
                    role="button"
                    accessibilityLabel={t('chat.modelControls.selectModel')}
                    disabled={submitting()}
                    style={{
                      height: 28,
                      paddingHorizontal: 8,
                      borderRadius: 8,
                      borderWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 5,
                      backgroundColor: pickerOpen() === 'model' ? p().selection : 'transparent',
                      flexShrink: 1,
                      minWidth: 0,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  >
                    <If when={!!draftSelection().model}>
                      <NativeModelLogo
                        modelID={draftSelection().model?.id}
                        providerID={draftSelection().model?.providerID}
                        size={14}
                      />
                    </If>
                    <Text
                      style={{
                        fontSize: 12.5,
                        color: draftSelection().model ? p().foreground : p().mutedForeground,
                        maxWidth: 190,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {selectedModelLabel()}
                    </Text>
                    <If when={!!compactVariantLabel(draftSelection().model?.variant)}>
                      <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                        {compactVariantLabel(draftSelection().model?.variant)}
                      </Text>
                    </If>
                  </View>
                }
              >
                <View testID="desktop-new-session-model-picker-modal" style={{ flex: 1, flexDirection: 'column' }}>
                  <ChatModels
                    draft={draftPickerAdapter()}
                    active={() => pickerOpen() === 'model'}
                    initialTab="model"
                    embedded
                    onCycleAgent={cycleAgent}
                    onDone={() => pickerOpen.set(null)}
                  />
                </View>
              </Popover>

              <Button
                testID="desktop-new-session-send-button"
                accessibilityLabel={
                  submitting()
                    ? t('chat.chatInput.actions.sendingMessageAria')
                    : t('chat.chatInput.actions.sendMessageAria')
                }
                disabled={!canSend()}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 14,
                  backgroundColor:
                    canSend() || submitting() ? p().foreground : emptySendFill(),
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={canSend() ? { opacity: 0.88 } : undefined}
                activeStyle={canSend() ? DESKTOP_SOLID_ACTIVE_STYLE : undefined}
                onPress={() => { void submitPrompt(); }}
              >
                <If
                  when={submitting()}
                  else={
                    <Icon
                      name="arrow-up"
                      size={15}
                      color={canSend() ? p().background : p().mutedForeground}
                    />
                  }
                >
                  <DesktopSpinner size={14} color={p().background} />
                </If>
              </Button>
            </View>
          </View>
        </View>

        {/* Borderless Starter Prompts Row below composer + right-aligned '+' picker (1:1 with Electron DraftPresetChips) */}
        <View
          testID="desktop-new-session-starters-row"
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 6,
            marginTop: 10,
            gap: 4,
          }}
        >
          <View
            style={{
              flex: 1,
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 2,
            }}
          >
            <Each of={resolvedStarters()} key={starter => starter.id}>
              {starter => (
                <Button
                  testID={`desktop-starter-${starter().ref.name}`}
                  disabled={submitting()}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                    borderRadius: 7,
                    borderWidth: 0,
                    backgroundColor: 'transparent',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 5,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onPress={() => { void submitPrompt(starter().submitText); }}
                >
                  <Icon name={starter().icon} size={13} color={p().mutedForeground} opacity={0.7} />
                  <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                    {starter().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>

          <Popover
            open={starterPickerOpen()}
            placement="top"
            align="end"
            offset={6}
            margin={12}
            closeOnEscape
            closeOnPressOutside
            onOpenChange={e => {
              starterPickerOpen.set(e.open);
              if (e.open) {
                starterSearch.set('');
                refreshStarterCatalog();
              }
            }}
            popupStyle={{
              ...desktopGlassPopoverStyle(14),
              width: 300,
              maxWidth: '90%',
              maxHeight: 360,
              overflow: 'hidden',
              flexDirection: 'column',
              transformOrigin: 'bottom right',
              transitionProperty: 'opacity, transform',
              transitionDuration: '150ms',
              transitionTimingFunction: 'ease-out',
            }}
            popupStartingClass="opacity-0 scale-95"
            popupEndingClass="opacity-0 scale-95"
            trigger={
              <View
                testID="desktop-new-session-add-starter"
                role="button"
                accessibilityLabel={t('chat.draftStarters.add')}
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  borderWidth: 0,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: starterPickerOpen() ? p().hover : 'transparent',
                  flexShrink: 0,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              >
                <Icon name="add" size={15} color={p().mutedForeground} />
              </View>
            }
          >
            <View
              testID="desktop-new-session-starter-popover"
              style={{ width: '100%', flexDirection: 'column', padding: 8, gap: 6 }}
            >
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  paddingHorizontal: 8,
                  height: 30,
                  borderRadius: 8,
                  backgroundColor: desktopGlassInsetFill(),
                }}
              >
                <Icon name="search" size={13} color={p().mutedForeground} />
                <Input
                  testID="desktop-new-session-starter-search"
                  autoFocus
                  value={starterSearch()}
                  onChange={e => starterSearch.set(e.value)}
                  placeholder={t('chat.draftStarters.searchPlaceholder')}
                  style={{
                    flex: 1,
                    fontSize: 12.5,
                    color: p().foreground,
                    padding: 0,
                    borderWidth: 0,
                    backgroundColor: 'transparent',
                  }}
                />
              </View>
              <View
                style={{
                  height: 0.5,
                  backgroundColor: desktopGlassDividerColor(),
                }}
              />
              <Scroll style={{ maxHeight: 280 }}>
                <View style={{ flexDirection: 'column', gap: 6 }}>
                  <If when={starterPickerEntries().length === 0}>
                    <Text
                      style={{
                        fontSize: 12,
                        color: p().mutedForeground,
                        paddingHorizontal: 8,
                        paddingVertical: 10,
                        textAlign: 'center',
                      }}
                    >
                      {t('chat.draftStarters.empty')}
                    </Text>
                  </If>
                  <Each of={STARTER_PICKER_SECTIONS} key={sec => sec.key}>
                    {section => {
                      const items = () =>
                        starterPickerEntries().filter(entry => entry.section === section().key);
                      return (
                        <If when={items().length > 0}>
                          <View style={{ flexDirection: 'column', gap: 2 }}>
                            <Text
                              style={{
                                fontSize: 11,
                                fontWeight: '600',
                                color: p().mutedForeground,
                                paddingHorizontal: 8,
                                paddingTop: 2,
                                paddingBottom: 2,
                              }}
                            >
                              {t(section().headingKey)}
                            </Text>
                            <Each of={items()} key={entry => entry.key}>
                              {entry => {
                                const pinned = () => pinnedStarterKeys().has(entry().key);
                                return (
                                  <Button
                                    testID={`desktop-starter-pick-${entry().key}`}
                                    disabled={savingStarters()}
                                    style={{
                                      paddingHorizontal: 8,
                                      paddingVertical: 6,
                                      borderRadius: 8,
                                      borderWidth: 0,
                                      flexDirection: 'row',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 8,
                                      backgroundColor: pinned()
                                        ? desktopGlassActiveFill()
                                        : 'transparent',
                                      ...DESKTOP_BTN_TRANSITION,
                                    }}
                                    hoverStyle={{
                                      backgroundColor: pinned()
                                        ? desktopGlassActiveFill()
                                        : desktopGlassHoverFill(),
                                    }}
                                    onPress={() => {
                                      void togglePinnedStarter(entry());
                                    }}
                                  >
                                    <View
                                      style={{
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        gap: 7,
                                        flex: 1,
                                        minWidth: 0,
                                      }}
                                    >
                                      <Icon
                                        name={entry().icon}
                                        size={13}
                                        color={p().mutedForeground}
                                      />
                                      <Text
                                        style={{
                                          flex: 1,
                                          fontSize: 12.5,
                                          color: p().foreground,
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {entry().label}
                                      </Text>
                                    </View>
                                    <If when={pinned()}>
                                      <Icon name="check" size={13} color={p().primary} />
                                    </If>
                                  </Button>
                                );
                              }}
                            </Each>
                          </View>
                        </If>
                      );
                    }}
                  </Each>
                </View>
              </Scroll>
            </View>
          </Popover>
        </View>
      </View>

      <DesktopToastHost
        testID="desktop-new-session-toast"
        message={actionToast()}
        onDismiss={() => actionToast.set(null)}
      />
    </View>
  );
}
