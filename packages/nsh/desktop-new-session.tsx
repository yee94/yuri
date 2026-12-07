import { cleanup, computed, effect, locale, platform, signal, Text, untracked, View } from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import { isPrimaryMode } from '../ui/src/components/chat/mobileControlsUtils';
import { localAttachmentURI } from './attachments';
import { NativeAgentAvatar, NativeModelLogo } from './chat-identity';
import { ChatModels } from './chat-models';
import { compactVariantLabel, variantLabel } from './chat-models-helpers';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { list, record, text, unwrap, type Attachment, type Project, type Row } from './model';
import type { NativeNewSessionSelection } from './new-session';
import { agentDraftSelection, projectDraftAgent } from './new-session-ui-helpers';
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
  desktopGlassInsetFill,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';

type StarterChip = {
  id: string;
  icon: 'compass-3' | 'git-branch' | 'bug' | 'list-check-2';
  label: string;
  prompt: string;
};

const STARTER_PROMPTS_EN: StarterChip[] = [
  { id: 'explain', icon: 'compass-3', label: 'Explain this codebase', prompt: 'Give me a concise architectural overview of this repository.' },
  { id: 'review', icon: 'git-branch', label: 'Review uncommitted changes', prompt: 'Review the current uncommitted git diff and flag any issues.' },
  { id: 'fix', icon: 'bug', label: 'Find & fix bugs', prompt: 'Inspect recent errors or failing tests and propose a clean fix.' },
  { id: 'plan', icon: 'list-check-2', label: 'Plan a feature', prompt: 'Help me design an implementation plan before editing code.' },
];

const STARTER_PROMPTS_ZH: StarterChip[] = [
  { id: 'explain', icon: 'compass-3', label: '解释这个代码库', prompt: '简明扼要地梳理这个项目的整体架构和关键模块。' },
  { id: 'review', icon: 'git-branch', label: '审查未提交改动', prompt: '检查当前未提交的 git diff，指出潜在问题和改进建议。' },
  { id: 'fix', icon: 'bug', label: '排查并修复问题', prompt: '检查近期报错或失败的测试，定位根因并给出简洁修复方案。' },
  { id: 'plan', icon: 'list-check-2', label: '规划新功能', prompt: '在动手改代码前，先帮我梳理清晰的实现方案与边界条件。' },
];

const STARTER_PROMPTS = () => {
  const active = String(language() === 'system' ? locale() : language());
  return active.toLowerCase().startsWith('zh') ? STARTER_PROMPTS_ZH : STARTER_PROMPTS_EN;
};

export function DesktopNewSessionWelcome() {
  const p = () => desktopPalette();
  const draftText = signal('');
  const submitting = signal(false);
  const attachments = signal<Attachment[]>([]);
  const draftSelection = signal<NativeNewSessionSelection>({});
  const userManuallyPickedModel = signal(false);
  const userManuallyPickedAgent = signal(false);
  const pickerOpen = signal<'model' | 'agent' | null>(null);
  const catalogModels = signal<DesktopCatalogModel[]>([]);
  const catalogProviders = signal<Row[]>([]);
  const catalogAgents = signal<Row[]>([]);
  const primaryAgents = signal<string[]>(['build', 'plan']);
  const actionToast = signal<{ title: string; kind?: 'error' | 'info' | 'success' } | null>(null);

  let alive = true;
  let hydrateSerial = 0;
  let actionToastTimer: ReturnType<typeof setTimeout> | undefined;
  let pickerOpenTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    alive = false;
    hydrateSerial++;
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
      });
    }
    previousHostScope = scopeKey;
  });

  // Hydrate model display names, primary agents, /api/config, and Electron-aligned default model/agent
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
      ]).then(([catalogRes, settingsRes, agentsRes, configRes]) => {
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

        const settings = settingsRes.status === 'fulfilled' ? record(settingsRes.value) : {};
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
          showActionToast(
            `${t('mobile.header.metadata.branch')}: ${t('gitView.branch.currentBranchFallback')}`,
            'info',
          );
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

  const canSend = () => (draftText().trim().length > 0 || attachments().length > 0) && !submitting();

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
      <View style={{ width: '100%', maxWidth: DESKTOP_GEOMETRY.chatMaxWidth, gap: 14 }}>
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

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 4 }}>
          <Button
            testID="desktop-draft-project-chip"
            style={{
              height: 26,
              paddingHorizontal: 8,
              borderRadius: 8,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              backgroundColor: 'transparent',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={openProjectPicker}
          >
            <If when={!!selectedProject()}>
              <NativeProjectIcon
                project={selectedProject()!}
                active={false}
                size={13}
                fallback={<Icon name="folder" size={13} color={p().mutedForeground} />}
              />
            </If>
            <If when={!selectedProject()}>
              <Icon name="folder" size={13} color={p().mutedForeground} />
            </If>
            <Text style={{ fontSize: 12, color: p().foreground }}>
              {selectedProject()?.name ?? t('sessions.sidebar.header.actions.addProject')}
            </Text>
            <Icon name="arrow-down-s" size={12} color={p().mutedForeground} />
          </Button>
        </View>

        <If when={attachments().length > 0}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingHorizontal: 2 }}>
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
            borderRadius: 22,
            borderWidth: 0.5,
            borderColor: p().composerBorder,
            backgroundColor: p().composerSurface,
            paddingHorizontal: 14,
            paddingTop: 12,
            paddingBottom: 8,
            gap: 8,
            ...(platform.os === 'android'
              ? {}
              : {
                  boxShadow: p().dark
                    ? '0 4px 20px rgba(0, 0, 0, 0.28), 0 1px 4px rgba(0, 0, 0, 0.16)'
                    : '0 4px 18px rgba(0, 0, 0, 0.06), 0 1px 3px rgba(0, 0, 0, 0.04)',
                }),
          }}
        >
          <Input
            testID="desktop-new-session-input"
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
            placeholder={t('chat.chatInput.placeholder.chat')}
            style={{
              minHeight: 44,
              maxHeight: 192,
              fontSize: 14,
              lineHeight: 22,
              color: p().foreground,
              paddingHorizontal: 4,
            }}
          />

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 2 }}>
            {/* Left rail: paperclip attach (matching Electron ChatInput left rail) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Button
                testID="desktop-new-session-attach"
                accessibilityLabel={t('chat.chatInput.actions.addAttachment')}
                disabled={submitting()}
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => { void handlePickAttachment(); }}
              >
                <Icon name="attachment-2" size={15} color={p().mutedForeground} />
              </Button>
            </View>

            {/* Right rail: Agent selector, Model selector + Send button (matching Electron ChatInput) */}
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
                      height: 26,
                      paddingHorizontal: 7,
                      borderRadius: 7,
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
                        fontSize: 12,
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
                testID="desktop-new-session-send"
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
                  backgroundColor: canSend() || submitting() ? p().foreground : p().muted,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: canSend() || submitting() ? 1 : 0.45,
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
                      size={14}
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

        <View
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            justifyContent: 'center',
            gap: 6,
            paddingTop: 2,
          }}
        >
          {STARTER_PROMPTS().map(starter => (
            <Button
              testID={`desktop-starter-${starter.id}`}
              disabled={submitting()}
              style={{
                paddingHorizontal: 11,
                paddingVertical: 6,
                borderRadius: 999,
                borderWidth: 0,
                backgroundColor: desktopGlassInsetFill(),
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassActiveFill() }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => { void submitPrompt(starter.prompt); }}
            >
              <Icon name={starter.icon} size={13} color={p().mutedForeground} opacity={0.75} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>{starter.label}</Text>
            </Button>
          ))}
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
