import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { shake } from 'radashi';
import { batch, cleanup, computed, createMotion, effect, keymap, reduceMotion, Scroll, signal, Text, untracked, View, windowSize, type InputRef, type PasteEvent, type ViewRef } from 'nsh';
import { hasMacGlass } from './glass-surface';
import { type RuntimeScope } from './runtime-scope';
import {
  clampPasteSelection,
  DESKTOP_PASTE_MAX_BYTES,
  discardStagedResults,
  insertPastedPaths,
  isRemoteDesktopPasteTarget,
  planDesktopPaste,
  splicePastedText,
  stagePastedAttachments,
  type PastedPathEntry,
  type PasteSelectionRange,
} from './desktop-paste';
import { Button, Input, Popover } from 'nsh/base';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { createProjectIdFromPath } from '../ui/src/lib/projectId';
import { buildSessionWorkspaceMetadataPatch, buildWorkspacePromptContext, isWorkspaceId } from '../ui/src/lib/workspacePaths';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { messageWithComposerQuotes } from '../ui/src/stores/composerQuotes';
import {
  DEFAULT_BRANCH_RENDER_LIMIT,
  rankBranchesForQuery,
  type BranchRecencySource,
  type RankedBranchItem,
} from '../ui/src/lib/worktrees/branchSearch';
import { sanitizeBranchNameInput, slugifyWorktreeName } from '../ui/src/lib/worktrees/worktreeNames';
import { NativeAttachmentCard } from './attachment-card';
import { nativeAppearance } from './appearance';
import { createNativeSendFlight, NativeSendFlightRow, NativeSubmittedComposerText } from './assistants-send-flight';
import { clampAttachmentsToLimit, extractPickedAttachmentBatch, localAttachmentURI, MAX_DRAFT_ATTACHMENTS, remainingAttachmentSlots } from './attachments';
import { deliverAttachmentCitations } from './composer-attachments';
import { applyComposerPaste, stashComposerCopy } from './composer-clipboard';
import { openDraft } from './drafts';
import { desktopUsesInlineChips, NativeComposerInlineChips } from './native-composer-inline-chips';
import { magicCommand } from './composer';
import { localSessionReferenceCandidates } from './composer-references';
import { createDesktopComposerController, DESKTOP_SHELL_UNSUPPORTED_MESSAGE } from './desktop-composer-controller';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { bindChatAmbientBackdropSession, ChatAmbientBackdrop } from './chat-ambient-backdrop';
import type { ChatAmbientBackdropId } from '../ui/src/lib/chatAmbientBackdrop';
import { WelcomeHeroArtwork } from './welcome-hero-artwork';
import {
  DesktopComposerPopups,
  DesktopComposerReferenceChips,
  DesktopComposerShellIndicator,
  desktopComposerShellAccentStyle,
} from './desktop-composer-popups';
import { NativeConversationQuoteChips } from './chat-btw';
import { planGoalSubmission } from './chat-goal-model';
import {
  desktopClearAdmittedConversationQuotes,
  desktopConversationQuotes,
  desktopRemoveConversationQuote,
} from './desktop-selection';
import { getAgentDisplayName } from '../ui/src/components/chat/mobileControlsUtils';
import { AGENT_CYCLE_LABEL_HOLD_MS, NativeAgentAvatar, NativeAgentCycleLabel, NativeModelLogo } from './chat-identity';
import { compactVariantLabel, modelRefs, wireModelOf } from './chat-models-helpers';
import { ChatModels } from './chat-models';
import { Icon } from './Icon';
import { t } from './i18n';
import {
  createActive,
  createQuery,
  createScopeLane,
  createStore,
  createTimeout,
  type ScopeLane,
  type ScopeLaneController,
  type ScopeLaneRequest,
} from './kit';
import {
  id as generateId,
  list,
  messageFrom,
  nameOf,
  projectsFrom,
  record,
  slashCommand,
  text,
  unwrap,
  type Attachment,
  type ChatTarget,
  type Project,
  type RemoteProjectDraftTarget,
  type Row,
  type Session,
  type Submission,
} from './model';
import { NativeTranscriptBody } from './transcript-body';
import { nativeBodyRows, type NativeBodyRow } from './transcript-body-model';
import {
  createNativeReplyStatusPresentation,
  NativeSessionReplyStatus,
  NativeTurnHeader,
} from './transcript-tools-turn';
import { nativeSessionReplyStatus } from './transcript-tools-turn-model';
import { catalogHydrationRevision, stableCatalogScope } from './catalog-persistence';
import type { NativeNewSessionSelection } from './new-session';
import { createNewSessionCatalog } from './new-session-selection';
import {
  agentDraftSelection,
  BUILTIN_STARTERS,
  DEFAULT_GLOBAL_STARTERS,
  findDraftAgent,
  getBuiltInStarter,
  globalStarterRefs,
  normalizeStarterLabel,
  resolveStarters,
  starterKey,
  type DraftStarterRef,
} from './new-session-ui-helpers';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import { requestWorktree } from './projects-worktree-form';
import { bindRemoteRequest, native, query, sessionDraftHost, sessionPath } from './runtime';
import { compactRemoteHostName } from './desktop-sidebar-model';
import type { DesktopSwarmCatalogController } from './desktop-swarm-controller';
import { remoteProjectDraft, remoteProjectEntries } from './projects-remote-catalog';
import {
  buildSwarmDraftHostKey,
  buildSwarmProjectDraftTarget,
  createSwarmSession,
  encodeSwarmScopeGeneration,
  isSwarmRemoteTarget,
  parseSwarmScopeGeneration,
} from './swarm-catalog-client';
import { deviceChatPreferences } from './settings-preferences-device';
import { app, createSession, refresh, run, sessionIndexCheckouts } from './state';
import { desktopHostPool, runWithHostRuntime, useHostRuntime } from './desktop-host-pool';
import {
  createDesktopNewSessionDraft,
  resolveDesktopNewSessionDraftScope,
} from './desktop-new-session-draft';
import {
  primaryWorktreeRootFrom,
  resolveDesktopDraftTarget,
} from './desktop-draft-target';
import {
  cacheDesktopCatalog,
  cachedCatalogFor,
  cachedCatalogProvidersFor,
  nextThinkingVariant,
  parseDesktopProviderCatalog,
  resolveModelDisplayName,
  resolveNewSessionDefaultSelection,
  type DesktopCatalogModel,
} from './desktop-model-catalog';
import {
  createDesktopSessionEntranceMotion,
  DESKTOP_BTN_TRANSITION,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_SEND_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopSpinner,
  DesktopToastHost,
  type DesktopToastAction,
  type DesktopToastMessage,
  desktopSendButtonHoverStyle,
  desktopSpringTransition,
  desktopStarterHoverStyle,
} from './desktop-motion';
import {
  desktopShortcutOverrides,
  getEffectiveDesktopShortcutCombos,
  shortcutComboToNshKeystroke,
} from './desktop-shortcut-registry';
import {
  DesktopKbd,
  DesktopLeaderKeyHint,
  desktopShortcutsForWindow,
  isDesktopTerminalFocused,
  nextDesktopFavoriteModel,
  stageDesktopWindowFirstSend,
  subscribeDesktopShortcutCommand,
} from './desktop-shortcuts';
import { hasDesktopEscapeBlocker } from './desktop-abort-escape';
import { hasNativeConfirmation } from './confirm-dialog';
import {
  desktopState,
  desktopWorkStatusFits,
  runWithDesktopWindowState,
  subscribeDesktopComposerPathInserts,
  useDesktopWindowState,
  type DesktopFirstSendHandoff,
  useDesktopWindowActions,
} from './desktop-state';
import {
  resolveDesktopChatColumnLayout,
  resolveDesktopChatContentWidth,
} from './desktop-chat-layout';
import {
  DESKTOP_GEOMETRY,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassComposerStyle,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopPalette,
  desktopStageOpaqueColor,
} from './desktop-theme';
import {
  clearDesktopComposerGlideOrigin,
  DESKTOP_CHAT_COMPOSER_BOTTOM_INSET,
  DESKTOP_CHAT_FIRST_TURN_HEADER_GAP,
  DESKTOP_CHAT_TRANSCRIPT_TOP_PADDING,
  DESKTOP_NEW_SESSION_CHROME_EXIT_DURATION_MS,
  DESKTOP_NEW_SESSION_FLIGHT_SYNC_FALLBACK_MS,
  DESKTOP_NEW_SESSION_GLIDE_DURATION_MS,
  DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS,
  DESKTOP_NEW_SESSION_SCRIM_ENTER_DURATION_MS,
  DESKTOP_NEW_SESSION_STARTERS_EXIT_DURATION_MS,
  DESKTOP_NEW_SESSION_STATUS_ENTER_DELAY_MS,
  DESKTOP_NEW_SESSION_STATUS_ENTER_DURATION_MS,
  DESKTOP_NEW_SESSION_TRANSITION_EASING,
  DESKTOP_NEW_SESSION_TRANSITION_TIMEOUT_MS,
  measurementToTransitionRect,
  planNewSessionComposerGlide,
  planShellPreviewGlide,
  stageDesktopComposerGlideOrigin,
  type DesktopTransitionRect,
} from './desktop-new-session-transition';
import {
  createDesktopDictation,
  DESKTOP_COMPOSER_LEFT_GAP,
  DesktopComposerAttachButton,
  DesktopDictationButton,
  DesktopDictationCaret,
  desktopDictationRingStyle,
  desktopVoiceInputPlaceholder,
} from './desktop-voice';

type DraftRemoteProjectOption = { key: string; remote: RemoteProjectDraftTarget };
type DraftProjectOption = { key: string; project: Project; remote?: RemoteProjectDraftTarget };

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

const desktopConnectionScopeKey = () => {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : '';
};

const extractCommandRows = (raw: unknown): Row[] => {
  const unwrapped = unwrap(raw);
  if (Array.isArray(unwrapped)) return list(unwrapped);
  const commands = record(raw).commands;
  return Array.isArray(commands) ? list(commands) : [];
};

const extractSkillRows = (raw: unknown): Row[] | null => {
  const skillObj = record(raw);
  const rawSkills = Array.isArray(skillObj.skills) ? skillObj.skills : unwrap(raw);
  return Array.isArray(rawSkills) ? list(rawSkills) : null;
};

const popoverPopupStyle = (opts: {
  radius: number;
  width: number;
  maxWidth?: `${number}%`;
  maxHeight?: number;
  height?: number;
  origin: 'top left' | 'bottom right';
}) => ({
  ...desktopGlassPopoverStyle(opts.radius),
  width: opts.width,
  maxWidth: opts.maxWidth ?? ('92%' as const),
  ...(opts.height !== undefined ? { height: opts.height } : {}),
  ...(opts.maxHeight !== undefined ? { maxHeight: opts.maxHeight } : {}),
  overflow: 'hidden' as const,
  flexDirection: 'column' as const,
  ...DESKTOP_GLASS_POPOVER_TRANSITION,
});

function PopoverSearchBar(props: {
  testID: string;
  value: () => string;
  placeholder: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
}) {
  const p = () => desktopPalette();
  return (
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
        testID={props.testID}
        autoFocus
        value={props.value()}
        onChange={e => props.onChange(e.value)}
        onSubmit={props.onSubmit}
        placeholder={props.placeholder}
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
  );
}

function InlineGitCreateRow(props: {
  testID: string;
  value: () => string;
  placeholder: string;
  busy: () => boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const p = () => desktopPalette();
  const empty = () => !sanitizeBranchNameInput(props.value()).trim();
  effect(() => {
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(
      keymap.bind(
        'escape',
        () => {
          props.onCancel();
        },
        { when: 'always', overFocused: true },
      ),
    );
  });
  return (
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
      <Input
        testID={props.testID}
        autoFocus
        disabled={props.busy()}
        value={props.value()}
        onChange={e => props.onChange(e.value)}
        onSubmit={props.onSubmit}
        placeholder={props.placeholder}
        style={{
          flex: 1,
          fontSize: 12,
          color: p().foreground,
          padding: 0,
          borderWidth: 0,
          backgroundColor: 'transparent',
        }}
      />
      <Button
        disabled={props.busy() || empty()}
        style={{
          width: 22,
          height: 22,
          borderRadius: 6,
          alignItems: 'center',
          justifyContent: 'center',
          opacity: empty() ? 0.45 : 1,
        }}
        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
        onPress={props.onSubmit}
      >
        <If when={props.busy()} else={<Icon name="add" size={13} color={p().foreground} />}>
          <DesktopSpinner size={12} color={p().foreground} />
        </If>
      </Button>
      <Button
        disabled={props.busy()}
        style={{ width: 22, height: 22, borderRadius: 6, alignItems: 'center', justifyContent: 'center' }}
        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
        onPress={props.onCancel}
      >
        <Icon name="close" size={13} color={p().mutedForeground} />
      </Button>
    </View>
  );
}

function PopoverFooterHints(props: {
  extraToken?: string;
  extraLabel?: () => string;
  showExtra?: () => boolean;
}) {
  const p = () => desktopPalette();
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 10,
        paddingVertical: 7,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          <DesktopKbd token="↑" variant="hint" />
          <DesktopKbd token="↓" variant="hint" />
        </View>
        <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
          {t('directoryExplorerDialog.footer.navigate')}
        </Text>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
        <DesktopKbd token="↵" variant="hint" />
        <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
          {t('directoryExplorerDialog.footer.select')}
        </Text>
      </View>
      <If when={!!props.extraToken && (!props.showExtra || props.showExtra())}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <DesktopKbd token={props.extraToken!} variant="hint" />
          <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
            {props.extraLabel?.() ?? ''}
          </Text>
        </View>
      </If>
    </View>
  );
}

const GlassDivider = () => (
  <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
);

function PopoverSectionLabel(props: { label: string; topPadding?: number; fontSize?: number }) {
  const p = () => desktopPalette();
  return (
    <Text
      style={{
        fontSize: props.fontSize ?? 10.5,
        fontWeight: '600',
        color: p().mutedForeground,
        paddingHorizontal: 8,
        paddingTop: props.topPadding ?? 6,
        paddingBottom: 2,
      }}
    >
      {props.label}
    </Text>
  );
}

const popoverRowStyle = (backgroundColor: string, between = false) => ({
  paddingHorizontal: 8,
  paddingVertical: 6,
  borderRadius: 8,
  borderWidth: 0,
  flexDirection: 'row' as const,
  alignItems: 'center' as const,
  ...(between ? { justifyContent: 'space-between' as const } : {}),
  gap: 8,
  backgroundColor,
  ...DESKTOP_BTN_TRANSITION,
});

const MAX_RECENT_BRANCH_DIRS = 64;
const MAX_RECENT_BRANCHES_PER_DIR = 50;
const recentBranchUsageByDir = new Map<string, Map<string, number>>();
const recentBranchUsageRevision = signal(0);

function normalizeBranchRecencyKey(branch: string): string {
  return branch.trim().replace(/^remotes\//, '');
}

function recordDesktopBranchUsage(directory: string | null | undefined, branch: string | null | undefined, at = Date.now()) {
  const dir = normalizePath(directory ?? null);
  const key = typeof branch === 'string' ? normalizeBranchRecencyKey(branch) : '';
  if (!dir || !key || !Number.isFinite(at) || at <= 0) return;

  const existing = recentBranchUsageByDir.get(dir) ?? new Map<string, number>();
  existing.set(key, Math.max(existing.get(key) ?? 0, Math.trunc(at)));
  if (existing.size > MAX_RECENT_BRANCHES_PER_DIR) {
    const trimmed = [...existing.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_RECENT_BRANCHES_PER_DIR);
    recentBranchUsageByDir.set(dir, new Map(trimmed));
  } else {
    recentBranchUsageByDir.delete(dir);
    recentBranchUsageByDir.set(dir, existing);
  }
  while (recentBranchUsageByDir.size > MAX_RECENT_BRANCH_DIRS) {
    const oldest = recentBranchUsageByDir.keys().next().value;
    if (oldest !== undefined) recentBranchUsageByDir.delete(oldest);
    else break;
  }
  recentBranchUsageRevision.set(recentBranchUsageRevision() + 1);
}

function mergeDesktopBranchRecency(
  directory: string | null | undefined,
  serverRecency: Record<string, BranchRecencySource>,
): ReadonlyMap<string, number> {
  const merged = new Map<string, number>();
  for (const [rawName, info] of Object.entries(serverRecency)) {
    const ts = info?.lastUsedAt;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue;
    const normalized = normalizeBranchRecencyKey(rawName);
    if (rawName) merged.set(rawName, Math.max(merged.get(rawName) ?? 0, ts));
    if (normalized) merged.set(normalized, Math.max(merged.get(normalized) ?? 0, ts));
  }
  const dir = normalizePath(directory ?? null);
  const clientUsage = dir ? recentBranchUsageByDir.get(dir) : undefined;
  if (clientUsage) {
    for (const [rawName, ts] of clientUsage) {
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const normalized = normalizeBranchRecencyKey(rawName);
      if (rawName) merged.set(rawName, Math.max(merged.get(rawName) ?? 0, ts));
      if (normalized) merged.set(normalized, Math.max(merged.get(normalized) ?? 0, ts));
    }
  }
  return merged;
}

const draftChipTriggerStyle = (expanded: boolean, open: boolean) => ({
  position: 'relative' as const,
  height: 24,
  paddingLeft: 6,
  paddingRight: expanded ? 20 : 6,
  borderRadius: 8,
  borderWidth: 0,
  flexDirection: 'row' as const,
  alignItems: 'center' as const,
  gap: 6,
  backgroundColor: open ? desktopPalette().hover : 'transparent',
  ...DESKTOP_BTN_TRANSITION,
});

const draftChipChevronStyle = (visible: boolean) => ({
  position: 'absolute' as const,
  right: 4,
  top: 0,
  bottom: 0,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
  pointerEvents: 'none' as const,
  opacity: visible ? 1 : 0,
  transform: [{ translateX: visible || reduceMotion() ? 0 : -3 }],
  transitionProperty: 'opacity, transform' as const,
  transitionDuration: reduceMotion() ? ('0ms' as const) : ('150ms' as const),
  transitionTimingFunction: 'ease-out' as const,
});

const draftChipTextColor = (emphasized: boolean) => {
  const p = desktopPalette();
  if (emphasized) return p.foreground;
  return p.dark ? 'rgba(222, 222, 222, 0.80)' : 'rgba(33, 33, 33, 0.80)';
};

function BranchFollowupOption(props: {
  testID: string;
  icon: Parameters<typeof Icon>[0]['name'];
  title: string;
  description: string;
  disabled: () => boolean;
  onPress: () => void;
}) {
  const p = () => desktopPalette();
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled()}
      style={{
        width: '100%',
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        backgroundColor: 'transparent',
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
      onPress={props.onPress}
    >
      <Icon name={props.icon} size={14} color={p().foreground} />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
          {props.title}
        </Text>
        <Text style={{ fontSize: 11, color: p().mutedForeground }}>
          {props.description}
        </Text>
      </View>
    </Button>
  );
}

function createMiniChatDraftState(initialDirectory?: string, initialProjectId?: string | null) {
  const directory = initialDirectory?.trim() ?? '';
  const project = initialProjectId ? untracked(app.projects).find(item => item.id === initialProjectId) ?? null : null;
  return {
    draftSourceSessionId: signal<string | null>(null),
    draftDirectory: signal(directory),
    draftDirectoryExplicit: signal(Boolean(directory)),
    draftProject: signal<Project | null>(project),
    draftRemoteProject: signal<RemoteProjectDraftTarget | null>(null),
    activeProjectId: signal<string | null>(initialProjectId ?? null),
    lastDraftTarget: signal(directory || initialProjectId ? null : untracked(desktopState.lastDraftTarget)),
    draftInitialPrompt: signal(''),
  };
}

export type DesktopNewSessionWelcomeProps = {
  animateEntrance?: boolean;
  /** Hosted in a MiniChat window: draft target and input ownership stay local to this surface. */
  miniChat?: boolean;
  windowId?: string;
  initialDirectory?: string;
  initialProjectId?: string | null;
  swarmCatalog?: DesktopSwarmCatalogController;
  /** The host shows the created session itself; the main window is not navigated. */
  onSessionCreated?: (session: Session) => void;
  registerStarPromptBlocker?: (blocked: () => boolean) => () => void;
};

function createDesktopNewSessionHostLane(): ScopeLaneController {
  const [st, setSt] = createStore<{ ctrl: ScopeLaneController | null }>({ ctrl: null });
  const retireListeners = new Set<(prev: ScopeLane | null) => void>();
  const laneListeners = new Set<(next: ScopeLane | null) => void>();
  const connKey = computed(() => {
    const c = app.connection();
    return c ? `${c.id}\0${c.url}\0${c.authorizationID ?? ''}` : '';
  });

  effect(() => {
    if (!connKey()) {
      setSt('ctrl', null);
      return;
    }
    const next = untracked(() => createScopeLane({ requireLifecycleActive: false }));
    const u1 = next.onRetire(prev => retireListeners.forEach(fn => fn(prev)));
    const u2 = next.onLane(l => laneListeners.forEach(fn => fn(l)));
    setSt('ctrl', next);
    cleanup(() => { u1(); u2(); });
  });
  cleanup(() => { retireListeners.clear(); laneListeners.clear(); });

  return {
    lane: () => st.ctrl()?.lane() ?? null,
    current: () => st.ctrl()?.current() ?? false,
    displayCurrent: () => st.ctrl()?.displayCurrent() ?? false,
    active: () => st.ctrl()?.active() ?? false,
    get identityKey() { return untracked(st.ctrl)?.identityKey ?? ''; },
    capture: () => {
      const ctrl = untracked(st.ctrl);
      if (!ctrl) throw new Error('page_operation_stale');
      return ctrl.capture();
    },
    onRetire: fn => { retireListeners.add(fn); return () => retireListeners.delete(fn); },
    onLane: fn => { laneListeners.add(fn); return () => laneListeners.delete(fn); },
  };
}

export function DesktopNewSessionWelcome(props?: DesktopNewSessionWelcomeProps) {
  return (
    <Each of={[desktopConnectionScopeKey()]} key={k => k}>
      {() => (
        <DesktopNewSessionWelcomeBody
          animateEntrance={props?.animateEntrance}
          miniChat={props?.miniChat}
          windowId={props?.windowId}
          initialDirectory={props?.initialDirectory}
          initialProjectId={props?.initialProjectId}
          onSessionCreated={props?.onSessionCreated}
          registerStarPromptBlocker={props?.registerStarPromptBlocker}
          swarmCatalog={props?.swarmCatalog}
        />
      )}
    </Each>
  );
}

function DesktopNewSessionWelcomeBody(props?: DesktopNewSessionWelcomeProps) {
  const {
    desktopBumpRemoteCatalogSync,
    desktopClearPendingComposerFocus,
    desktopCurrentDirectory,
    desktopHasOpenModal,
    desktopOpenSession,
    desktopOpenSettings,
    desktopSetLastDraftTarget,
    desktopState,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const ownerHost = useHostRuntime();
  const ownerWindow = useDesktopWindowState();
  const { desktopLeaderKey, desktopShortcutCaptureActive } = desktopShortcutsForWindow(ownerWindow);
  const miniChat = props?.miniChat === true;
  const quoteWindowId = miniChat ? props?.windowId : undefined;
  // `desktopState` resolves to the main window from inside MiniChat, so MiniChat keeps its own draft target.
  const draftState = miniChat
    ? createMiniChatDraftState(props?.initialDirectory, props?.initialProjectId)
    : desktopState;
  const rememberDraftTarget: typeof desktopSetLastDraftTarget = target => {
    if (!miniChat && !untracked(remoteDraft)) desktopSetLastDraftTarget(target);
  };
  const mainWindowBlocksInput = () =>
    !miniChat && (desktopHasOpenModal() || desktopState.setupTourOpen() || desktopState.sessionSwitcherOpen());
  const entranceMotion = createDesktopSessionEntranceMotion({
    animate: props?.animateEntrance === true,
  });
  const hostLane = createDesktopNewSessionHostLane();
  const alive = createActive(undefined, false);
  const remoteDraft = computed(() => draftState.draftRemoteProject());
  // Host lane whose request is routed through the Hub to the remote machine while a legacy Hub remote project draft is active.
  // Cross-device Swarm drafts talk directly to the local gateway's `/api/yuri/swarm/catalog/*` routes.
  const lane = {
    lane: computed<ScopeLane | null>(() => {
      const base = hostLane.lane();
      const remote = remoteDraft()?.remote;
      if (!base || !remote || isSwarmRemoteTarget(remote)) return base;
      const send = bindRemoteRequest(base.scope, remote);
      const request: ScopeLaneRequest = async (path, method, body) => {
        if (!base.current()) throw new Error('page_operation_stale');
        const result = await send(path, method, body);
        if (!base.current()) throw new Error('page_operation_stale');
        return result;
      };
      return Object.freeze({ ...base, remote, request });
    }),
  };
  const actionToastTimer = createTimeout();
  const pickerOpenTimer = createTimeout();
  const draftFocusTimer = createTimeout();
  const selectionRetryTimer = createTimeout();

  const [draft, setDraft] = createStore({
    submitting: false,
    selection: {} as NativeNewSessionSelection,
    userManuallyPickedModel: false,
    userManuallyPickedAgent: false,
    actionToast: null as DesktopToastMessage | null,
  });
  let activeBackdropId: ChatAmbientBackdropId | undefined;

  const [pickers, setPickers] = createStore({
    open: null as 'model' | 'agent' | null,
    projectOpen: false,
    projectSearch: '',
    projectActiveIndex: 0,
    projectHovered: false,
    branchOpen: false,
    branchSearch: '',
    branchActiveIndex: 0,
    branchHovered: false,
    starterOpen: false,
    starterSearch: '',
    starterActiveIndex: 0,
  });

  // Scoped layout animation for project/branch chip hover & open padding expansion (1:1 with Electron `transition-[padding]`).
  const projectChipExpanded = signal(false);
  const branchChipExpanded = signal(false);
  let draftChipRowRef: ViewRef | null = null;
  let prevProjectChipExpanded = false;
  let prevBranchChipExpanded = false;
  effect(() => {
    const nextProject = pickers.projectHovered() || pickers.projectOpen();
    const nextBranch = pickers.branchHovered() || pickers.branchOpen();
    if (nextProject === prevProjectChipExpanded && nextBranch === prevBranchChipExpanded) return;
    prevProjectChipExpanded = nextProject;
    prevBranchChipExpanded = nextBranch;
    untracked(() => {
      if (!reduceMotion()) {
        draftChipRowRef?.animateLayout({ type: 'easeOut', duration: 150 });
      }
      projectChipExpanded.set(nextProject);
      branchChipExpanded.set(nextBranch);
    });
  });
  cleanup(() => {
    draftChipRowRef = null;
  });

  const [git, setGit] = createStore({
    currentBranch: '',
    branches: [] as string[],
    recency: {} as Record<string, BranchRecencySource>,
    worktrees: [] as BranchWorktreeEntry[],
    loading: false,
    isGitRepo: null as boolean | null,
    checkingOut: false,
    pendingBranch: null as string | null,
    creatingBranch: false,
    newBranchName: '',
    creatingWorktree: false,
    newWorktreeName: '',
    discoveredWorktreeRoot: null as { scopeKey: string; directory: string; root: string } | null,
  });

  const [catalog, setCatalog] = createStore({
    models: [] as DesktopCatalogModel[],
    providers: [] as Row[],
    agents: [] as Row[],
    primaryAgents: ['build', 'plan'] as string[],
    starterRefs: [...DEFAULT_GLOBAL_STARTERS] as DraftStarterRef[],
    starterCommands: [] as Row[],
    starterSkills: [] as Row[],
    savingStarters: false,
  });

  let draftInputRef: InputRef | null = null;
  const draftInputReady = signal(false);
  let draftInputBoxRef: ViewRef | null = null;
  let draftEditorHeight: number | undefined;
  let draftSelectionNonEmpty = false;
  let draftSelection: PasteSelectionRange | undefined;
  let draftComposing = false;
  const draftSelectedRange = signal<{ start: number } | undefined>(undefined);
  let hydrateSerial = 0;
  let startersHydrateSerial = 0;
  let branchHydrateSerial = 0;
  let restoreDraftFocusAfterPicker = false;
  let lastHydratedDir = '';
  let lastHydratedBranchScope = '';
  const activeSelectionCatalog = signal<ReturnType<typeof createNewSessionCatalog> | null>(null);
  const settingsProjects = signal<Row[]>([]);

  function showActionToast(
    title: string,
    kind: 'info' | 'success' | 'error' = 'info',
    options?: { action?: DesktopToastAction; durationMs?: number },
  ) {
    setDraft('actionToast', { title, kind, ...(options?.action ? { action: options.action } : {}) });
    const ms = options?.durationMs ?? (options?.action ? 6000 : 2400);
    actionToastTimer.schedule(() => {
      if (alive()) setDraft('actionToast', null);
    }, ms);
  }

  const hostScope = computed(() => {
    const conn = app.connection();
    if (!conn) return '';
    const remote = remoteDraft()?.remote;
    const base = `${conn.id}:${conn.authorizationID ?? ''}`;
    if (!remote) return base;
    if (isSwarmRemoteTarget(remote)) {
      const accountScope =
        parseSwarmScopeGeneration(remote.scopeGeneration).accountScope ||
        props?.swarmCatalog?.accountScopeKey() ||
        '';
      return `${base}|${buildSwarmDraftHostKey({
        connectionId: conn.id,
        accountScope,
        deviceId: remote.hostId,
        instanceId: remote.instanceId,
      })}`;
    }
    return `${base}|remote:${remote.hubId}:${remote.hostId}:${remote.instanceId}`;
  });

  const catalogScope = computed(() => {
    const conn = app.connection();
    const remote = remoteDraft()?.remote;
    const scope = stableCatalogScope(conn, isSwarmRemoteTarget(remote) ? undefined : remote);
    if (scope) return scope;
    const rt = app.runtimeScope();
    return rt ? JSON.stringify(rt) : undefined;
  });

  const sourceSession = computed(() => {
    const sid = draftState.draftSourceSessionId();
    if (!sid) return null;
    return app.sessions().find(item => item.id === sid) ?? null;
  });

  const knownWorktreeRoot = computed(() => {
    const disc = git.discoveredWorktreeRoot();
    const draftDir = normalizePath(draftState.draftDirectory());
    if (!disc || disc.scopeKey !== hostScope()) return '';
    if (draftDir && disc.directory === draftDir) return disc.root;
    return '';
  });

  // Resolve OpenCode `/api/project` canonical roots when an active worktree session
  // cannot be matched to a registered project by path or metadata alone.
  const baseDraftTarget = computed(() =>
    resolveDesktopDraftTarget({
      projects: app.projects(),
      explicitProject: draftState.draftProject(),
      draftDirectory: draftState.draftDirectory(),
      draftDirectoryExplicit: draftState.draftDirectoryExplicit(),
      sourceSession: sourceSession(),
      sessions: app.sessions(),
      knownWorktreeRoot: knownWorktreeRoot(),
      activeProjectId: draftState.activeProjectId(),
      serverActiveProjectId: app.activeProjectId(),
      lastDraftTarget: draftState.lastDraftTarget(),
    }),
  );

  const canonicalRootsQuery = createQuery<Array<[string, string]>>({
    lane: hostLane,
    key: () => {
      const target = baseDraftTarget();
      const source = sourceSession();
      const needsCanonical =
        target.isUnregisteredDirectory ||
        (Boolean(source?.projectID) && !target.project);
      return needsCanonical && !remoteDraft() ? ['desktop-new-session-canonical-roots'] : null;
    },
    staleTime: 60_000,
    initialData: [],
    keepPreviousData: true,
    queryFn: async ({ request }) => {
      const rows = unwrap(await request('/api/project'));
      if (!Array.isArray(rows)) return [];
      const entries: Array<[string, string]> = [];
      for (const item of list(rows)) {
        const id = text(item.id).trim();
        const canonical = normalizePath(text(item.canonical).trim());
        if (id && canonical) entries.push([id, canonical]);
      }
      return entries;
    },
  });

  const canonicalRoots = computed<ReadonlyMap<string, string>>(
    () => new Map(canonicalRootsQuery.data() ?? []),
  );

  const draftTarget = computed(() =>
    resolveDesktopDraftTarget({
      projects: app.projects(),
      explicitProject: draftState.draftProject(),
      draftDirectory: draftState.draftDirectory(),
      draftDirectoryExplicit: draftState.draftDirectoryExplicit(),
      sourceSession: sourceSession(),
      sessions: app.sessions(),
      knownWorktreeRoot: knownWorktreeRoot(),
      canonicalRoots: canonicalRoots(),
      activeProjectId: draftState.activeProjectId(),
      serverActiveProjectId: app.activeProjectId(),
      lastDraftTarget: draftState.lastDraftTarget(),
    }),
  );

  const selectedProject = computed<Project | null>(() => draftTarget().project);

  const directory = computed(() => {
    return draftTarget().directory || desktopCurrentDirectory(app.projects());
  });

  const projectRootDirectory = computed(() => draftTarget().projectRootDirectory || directory());

  const draftProjectLabel = computed(() => draftTarget().displayLabel);
  const hasDraftTarget = computed(() => Boolean(selectedProject() || directory()));
  const draftAttachmentTarget = computed(() => ({
    kind: 'session' as const,
    id: 'draft',
    title: '',
    directory: directory(),
  }));

  const retainedLocalUris = new Set<string>();
  const optimisticFirstSend = signal<{ handoff: DesktopFirstSendHandoff; row: NativeBodyRow } | null>(null);
  const newSessionDraft = createDesktopNewSessionDraft({
    scope: () =>
      resolveDesktopNewSessionDraftScope({
        connectionId: remoteDraft()?.remote
          ? isSwarmRemoteTarget(remoteDraft()!.remote)
            ? buildSwarmDraftHostKey({
                connectionId: app.connection()?.id ?? 'local',
                accountScope:
                  parseSwarmScopeGeneration(remoteDraft()!.remote.scopeGeneration).accountScope ||
                  props?.swarmCatalog?.accountScopeKey(),
                deviceId: remoteDraft()!.remote.hostId,
                instanceId: remoteDraft()!.remote.instanceId,
              })
            : sessionDraftHost(app.connection(), app.connection()?.id ?? '', remoteDraft()!.remote)
          : app.connection()?.id,
        projectId: selectedProject()?.id ?? null,
        directory: directory(),
      }),
    persistChatDraft: () => deviceChatPreferences()?.persistChatDraft ?? null,
    directory,
    discardLocalAttachment: async uri => {
      if (retainedLocalUris.has(uri)) return;
      const activeLane = untracked(lane.lane);
      if (activeLane?.current() && activeLane.scope) {
        await native('runtime.discardStagedAttachment', { uri, expectedHost: activeLane.scope });
      }
    },
  });

  const previewReplyStatus = computed(() => {
    const preview = optimisticFirstSend();
    if (!preview || !alive()) return null;
    return nativeSessionReplyStatus(preview.row, {
      sending: true,
      pendingID: preview.handoff.messageID,
      establishing: true,
      live: false,
      sessionID: 'draft',
      translate: t,
      retry: null,
      permission: false,
      executionFailed: false,
    });
  });
  const previewStatusPresentation = createNativeReplyStatusPresentation(previewReplyStatus, alive);

  const sendWorkStatusInline = computed(
    () => !miniChat && desktopWorkStatusFits(windowSize().width) && desktopState.workStatusPanelEnabled(),
  );
  const welcomeLayout = computed(() =>
    resolveDesktopChatColumnLayout({
      windowWidth: windowSize().width,
      paddingPercent: nativeAppearance.current()?.padding,
      wideChatLayout: nativeAppearance.current()?.wideChatLayoutEnabled === true,
      miniChat,
      workStatusInline: false,
    }),
  );
  const sendPreviewLayout = computed(() =>
    resolveDesktopChatColumnLayout({
      windowWidth: windowSize().width,
      paddingPercent: nativeAppearance.current()?.padding,
      wideChatLayout: nativeAppearance.current()?.wideChatLayoutEnabled === true,
      miniChat,
      workStatusInline: sendWorkStatusInline(),
    }),
  );
  const welcomePaneWidth = signal(0);

  const estimatePreviewColumnWidth = (): number | undefined => {
    const winW = untracked(() => windowSize().width);
    if (!(winW > 0)) return undefined;
    const sidebarW = untracked(() => (!miniChat && desktopState.sidebarOpen() ? desktopState.sidebarWidth() : 0));
    const rightW =
      !miniChat && untracked(() => desktopState.contextPanelOpen())
        ? untracked(() => desktopState.contextPanelWidth())
        : 0;
    const paneW = Math.max(240, winW - sidebarW - rightW);
    return resolveDesktopChatContentWidth(paneW, untracked(sendPreviewLayout));
  };

  const previewColumnWidth = signal<number | undefined>(estimatePreviewColumnWidth());
  effect(() => {
    const paneW = welcomePaneWidth();
    if (!(paneW > 0)) return;
    const next = resolveDesktopChatContentWidth(paneW, sendPreviewLayout());
    if (next !== untracked(previewColumnWidth)) previewColumnWidth.set(next);
  });
  const launchTransitionActive = signal(false);
  const submittedDraftHold = signal<{ id?: string; text: string } | null>(null);
  const previewFlight = createNativeSendFlight(false, () => 0, undefined, undefined, () => 0);
  const welcomeTopChromeMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const welcomeBottomChromeMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const composerGlideMotion = createMotion({ initial: { translateY: 0 } });
  const composerScrimMotion = createMotion({ initial: { opacity: 0 } });
  const previewStatusMotion = createMotion({ initial: { opacity: 0, translateY: 6 } });
  const shellPreviewMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const statusRevealTimer = createTimeout();
  const flightSyncTimer = createTimeout();
  const transitionDeadlineTimer = createTimeout();

  let welcomeRootRef: ViewRef | null = null;
  let composerCardRef: ViewRef | null = null;
  let draftAttachmentsRef: ViewRef | null = null;
  let draftQuotesRef: ViewRef | null = null;
  let shellPreviewRowRef: ViewRef | null = null;
  let lastMeasuredComposerRect: DesktopTransitionRect | null = null;
  let composerMeasureSeq = 0;
  let launchSeq = 0;
  let handedOffToSession = false;
  let glideMeasureFrame: number | undefined;
  let shellMeasureFrame: number | undefined;
  let onFlightTakeoff: (() => void) | null = null;

  effect(() => {
    const moving = previewFlight.moving();
    const pending = previewFlight.pending();
    const revealed = pending ? previewFlight.naturalRevealed(pending.id) : false;
    if (!onFlightTakeoff) return;
    if (moving || revealed || !pending) {
      const cb = onFlightTakeoff;
      onFlightTakeoff = null;
      flightSyncTimer.clear();
      untracked(cb);
    }
  });

  function cancelTransitionFrames() {
    if (glideMeasureFrame !== undefined) {
      cancelAnimationFrame(glideMeasureFrame);
      glideMeasureFrame = undefined;
    }
    if (shellMeasureFrame !== undefined) {
      cancelAnimationFrame(shellMeasureFrame);
      shellMeasureFrame = undefined;
    }
  }

  function refreshIdleComposerRect() {
    if (!composerCardRef || untracked(launchTransitionActive)) return;
    const seq = ++composerMeasureSeq;
    void composerCardRef.measure().then(
      measurement => {
        if (seq !== composerMeasureSeq || !alive() || untracked(launchTransitionActive)) return;
        const rect = measurementToTransitionRect(measurement);
        if (rect) lastMeasuredComposerRect = rect;
      },
      () => {},
    );
  }

  function stopLaunchMotions() {
    onFlightTakeoff = null;
    cancelTransitionFrames();
    flightSyncTimer.clear();
    statusRevealTimer.clear();
    transitionDeadlineTimer.clear();
    previewFlight.cancel();
    welcomeTopChromeMotion.stop();
    welcomeBottomChromeMotion.stop();
    composerGlideMotion.stop();
    composerScrimMotion.stop();
    previewStatusMotion.stop();
    shellPreviewMotion.stop();
  }

  function resetLaunchTransition() {
    launchSeq += 1;
    stopLaunchMotions();
    welcomeTopChromeMotion.opacity.set(1);
    welcomeTopChromeMotion.translateY.set(0);
    welcomeBottomChromeMotion.opacity.set(1);
    welcomeBottomChromeMotion.translateY.set(0);
    composerGlideMotion.translateY.set(0);
    composerScrimMotion.opacity.set(0);
    previewStatusMotion.opacity.set(0);
    previewStatusMotion.translateY.set(6);
    shellPreviewMotion.opacity.set(1);
    shellPreviewMotion.translateY.set(0);
    batch(() => {
      launchTransitionActive.set(false);
      submittedDraftHold.set(null);
      optimisticFirstSend.set(null);
    });
  }

  cleanup(() => {
    launchSeq += 1;
    stopLaunchMotions();
    if (
      !handedOffToSession &&
      !miniChat &&
      !untracked(reduceMotion) &&
      lastMeasuredComposerRect &&
      untracked(desktopState.activeMainTab) === 'chat' &&
      untracked(desktopState.activeChat) !== null
    ) {
      stageDesktopComposerGlideOrigin(ownerWindow.windowId, {
        rect: lastMeasuredComposerRect,
        viewport: untracked(windowSize),
      });
    }
    welcomeRootRef = null;
    composerCardRef = null;
    draftAttachmentsRef = null;
    draftQuotesRef = null;
    shellPreviewRowRef = null;
  });

  effect(() => {
    if (newSessionDraft.status() !== 'error' || !alive()) return;
    const message = untracked(newSessionDraft.error) || t('chat.chatInput.toast.reloadFailed');
    untracked(() => {
      showActionToast(message, 'error', {
        action: {
          label: t('chat.questionDelegate.retry'),
          onPress: () => {
            void newSessionDraft.retry().catch(() => {});
          },
        },
      });
    });
  });

  const draftQuotes = () => desktopConversationQuotes('draft', quoteWindowId);
  const hasComposerContent = computed(() => !!newSessionDraft.text().trim() || !!newSessionDraft.attachments().length || !!draftQuotes().length);
  const dictation = createDesktopDictation({
    remote: () => (isSwarmRemoteTarget(remoteDraft()?.remote) ? undefined : remoteDraft()?.remote),
    getText: () => newSessionDraft.text(),
    setText: next => newSessionDraft.setText(next),
    scope: () => lane.lane()?.scope,
    disabled: () => draft.submitting(),
    hasSelection: () => draftSelectionNonEmpty,
    getInputBoxRef: () => draftInputBoxRef,
    surfaceActive: () =>
      miniChat ||
      (desktopState.activeMainTab() === 'chat' &&
        !desktopState.activeChat() &&
        !desktopState.settingsOpen() &&
        !desktopState.commandPaletteOpen()),
    onSubmit: () => {
      void submitPrompt();
    },
    onError: (msg, meta) => {
      if (meta?.needsConfig) {
        showActionToast(msg, 'error', {
          action: {
            label: t('settings.providers.noModel.configure'),
            onPress: () => desktopOpenSettings({ page: 'voice', target: 'voice.sttProvider' }),
          },
        });
      } else {
        showActionToast(msg, 'error');
      }
    },
    blurInput: () => draftInputRef?.blur(),
    focusInput: () => {
      draftInputRef?.focus();
      const len = untracked(newSessionDraft.text).length;
      draftInputRef?.setSelection(len, len);
    },
  });
  const asrSupported = () => dictation.enabled();

  // Consume initialPrompt handoff from Setup Tour Ready starter suggestions
  effect(() => {
    const incoming = draftState.draftInitialPrompt();
    if (!incoming) return;
    untracked(() => {
      newSessionDraft.setText(incoming);
      draftState.draftInitialPrompt.set('');
    });
  });

  cleanup(() => {
    hydrateSerial++;
    startersHydrateSerial++;
    branchHydrateSerial++;
    selectionRetryTimer.clear();
    untracked(activeSelectionCatalog)?.dispose();
    activeSelectionCatalog.set(null);
    dictation.cancel();
  });

  const checkoutBranchHint = computed(() => {
    const normDir = normalizePath(directory());
    if (!normDir) return '';
    return sessionIndexCheckouts().get(normDir)?.branch?.trim() ?? '';
  });

  const displayBranch = computed(() => git.currentBranch() || checkoutBranchHint());

  // Sync activeProjectId and persist last draft target (matches Electron openNewSessionDraft)
  effect(() => {
    const scopeKey = hostScope();
    const target = draftTarget();
    if (!scopeKey) return;
    untracked(() => {
      if (target.project && draftState.activeProjectId() !== target.project.id) {
        draftState.activeProjectId.set(target.project.id);
      }
      if (target.project || target.directory) {
        rememberDraftTarget({
          projectId: target.project?.id ?? null,
          directory: target.directory || null,
        });
      }
    });
  });

  function hydrateGitBranches(
    dir: string,
    scopeKey: string,
    rootDir = projectRootDirectory(),
    force = false,
  ) {
    const normDir = normalizePath(dir) ?? '';
    const listDir = rootDir || dir;
    const currentLane = untracked(lane.lane);
    if (!dir || !scopeKey || !currentLane?.current()) {
      branchHydrateSerial++;
      lastHydratedDir = '';
      lastHydratedBranchScope = '';
      setGit({
        currentBranch: '',
        branches: [],
        recency: {},
        worktrees: [],
        loading: false,
        isGitRepo: null,
      });
      return;
    }
    // Skip redundant re-fetch when discovering the primary worktree root of the
    // exact directory we just hydrated (git branches & worktrees are repo-wide).
    const discovered = untracked(git.discoveredWorktreeRoot);
    if (
      !force &&
      lastHydratedBranchScope === scopeKey &&
      lastHydratedDir === normDir &&
      discovered &&
      discovered.scopeKey === scopeKey &&
      discovered.directory === normDir &&
      discovered.root === (normalizePath(listDir) ?? '')
    ) {
      return;
    }
    const serial = ++branchHydrateSerial;
    if (lastHydratedDir !== normDir || lastHydratedBranchScope !== scopeKey) {
      setGit({ currentBranch: '', isGitRepo: null });
    }
    lastHydratedDir = normDir;
    lastHydratedBranchScope = scopeKey;
    setGit('loading', true);
    const req = currentLane.request;
    const sameDir = normalizePath(listDir) === normalizePath(dir);
    void Promise.allSettled([
      req(`/api/git/branches?${query(listDir)}`),
      sameDir ? Promise.resolve(null) : req(`/api/git/branches?${query(dir)}`),
      req(`/api/git/worktrees?${query(listDir)}`),
    ]).then(([listBranchRes, selectedBranchRes, worktreeRes]) => {
      if (!alive() || serial !== branchHydrateSerial || !currentLane.current()) return;
      const primaryBranchRes =
        listBranchRes.status === 'fulfilled'
          ? listBranchRes.value
          : !sameDir && selectedBranchRes.status === 'fulfilled' && selectedBranchRes.value
            ? selectedBranchRes.value
            : null;
      let nextPatch: Partial<ReturnType<typeof setGit.peek>>;
      if (primaryBranchRes) {
        const data = record(primaryBranchRes);
        const all = Array.isArray(data.all)
          ? [
              ...new Set(
                data.all.filter(
                  (value): value is string =>
                    typeof value === 'string' &&
                    value.length > 0 &&
                    !value.startsWith('-') &&
                    !/^remotes\/.+\/HEAD$/.test(value),
                ),
              ),
            ]
          : [];
        const recency: Record<string, BranchRecencySource> = {};
        const branchMeta = record(data.branches);
        for (const [name, details] of Object.entries(branchMeta)) {
          const ts = record(details).lastUsedAt;
          if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
            recency[name] = { lastUsedAt: ts };
          }
        }
        const selectedData = sameDir
          ? data
          : selectedBranchRes.status === 'fulfilled' && selectedBranchRes.value
            ? record(selectedBranchRes.value)
            : null;
        nextPatch = {
          loading: false,
          currentBranch:
            selectedData && typeof selectedData.current === 'string'
              ? selectedData.current.trim()
              : '',
          branches: all,
          recency,
          isGitRepo: true,
        };
      } else {
        nextPatch = {
          loading: false,
          currentBranch: '',
          branches: [],
          recency: {},
          isGitRepo: false,
        };
      }
      if (worktreeRes.status === 'fulfilled' && Array.isArray(worktreeRes.value)) {
        const entries = list(worktreeRes.value)
          .map(item => ({
            path: text(item.path),
            branch: text(item.branch).trim(),
            name: text(item.name),
          }))
          .filter(item => !!item.path);
        nextPatch.worktrees = entries;
        const primaryRoot = primaryWorktreeRootFrom(entries, dir);
        if (primaryRoot && normDir && primaryRoot !== normDir) {
          const prevDisc = untracked(git.discoveredWorktreeRoot);
          if (
            !prevDisc ||
            prevDisc.scopeKey !== scopeKey ||
            prevDisc.directory !== normDir ||
            prevDisc.root !== primaryRoot
          ) {
            nextPatch.discoveredWorktreeRoot = { scopeKey, directory: normDir, root: primaryRoot };
          }
        }
      } else {
        nextPatch.worktrees = [];
      }
      setGit(nextPatch);
    });
  }

  effect(() => {
    const dir = directory();
    const rootDir = projectRootDirectory();
    const scopeKey = hostScope();
    lane.lane();
    untracked(() => hydrateGitBranches(dir, scopeKey, rootDir));
  });

  // Hydrate model/agent selection catalog using the same persistent `createNewSessionCatalog`
  // + `nativeCatalogCache` + default selection cascade as NSH mobile (`new-session-page.tsx`),
  // decoupled from starter commands/skills and keyed on stable primitives so unrelated
  // `app.projects()`/`app.sessions()` refreshes never cancel in-flight selection hydration.
  let lastSettingsScope = '';
  effect(() => {
    const dir = directory();
    const scopeKey = hostScope();
    const cScope = catalogScope();
    const currentLane = lane.lane();
    const serial = ++hydrateSerial;
    untracked(() => {
      selectionRetryTimer.clear();
      const prevCatalog = activeSelectionCatalog();
      if (prevCatalog) {
        prevCatalog.dispose();
        activeSelectionCatalog.set(null);
      }
      if (scopeKey !== lastSettingsScope) {
        lastSettingsScope = scopeKey;
        settingsProjects.set([]);
      }
      if (!scopeKey || !currentLane?.current()) return;

      const isCurrent = () => alive() && serial === hydrateSerial && currentLane.current();
      const catalogRequest: typeof currentLane.request = async (path, method, body) => {
        const result = await currentLane.request(path, method, body);
        if (isCurrent() && (!method || method === 'GET') && path === '/api/config/settings') {
          const raw = record(result);
          setCatalog('starterRefs', globalStarterRefs(raw));
          if (Array.isArray(raw.projects)) {
            settingsProjects.set(
              list(raw.projects).map(entry => ({
                ...(text(entry.id) ? { id: text(entry.id) } : {}),
                ...(text(entry.path) ? { path: text(entry.path) } : {}),
                ...(Array.isArray(entry.paths) ? { paths: entry.paths } : {}),
                ...(entry.defaultModel !== undefined ? { defaultModel: entry.defaultModel } : {}),
              })),
            );
          }
        }
        return result;
      };

      const remote = remoteDraft()?.remote;
      const nextCatalog = createNewSessionCatalog(dir, isCurrent, catalogRequest, cScope, !!remote && !isSwarmRemoteTarget(remote));
      activeSelectionCatalog.set(nextCatalog);

      const RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
      const loadSelection = async (retryAttempt: number) => {
        if (!isCurrent()) return;
        nextCatalog.syncFromCache();
        void nextCatalog.loadOpencode();
        await nextCatalog.load('model');
        if (!isCurrent()) return;
        await nextCatalog.load('agent');
        if (!isCurrent()) return;
        const needsModelRetry =
          parseDesktopProviderCatalog(nextCatalog.providers()).length === 0 ||
          nextCatalog.partial();
        const needsAgentRetry = nextCatalog.agents().length === 0;
        if (
          (needsModelRetry || needsAgentRetry) &&
          retryAttempt < RETRY_DELAYS_MS.length
        ) {
          selectionRetryTimer.schedule(() => {
            if (isCurrent()) void loadSelection(retryAttempt + 1);
          }, RETRY_DELAYS_MS[retryAttempt]!);
        }
      };

      void loadSelection(0);
    });
  });

  // Sync persisted catalog hydration (same as NSH mobile `new-session-page.tsx`).
  effect(() => {
    catalogHydrationRevision();
    const selCat = activeSelectionCatalog();
    if (!selCat) return;
    untracked(() => selCat.syncFromCache());
  });

  // Project catalog updates into local display state and apply NSH mobile / Electron-aligned default model & agent.
  effect(() => {
    const selCat = activeSelectionCatalog();
    if (!selCat) return;
    const rawProviders = selCat.providers();
    const rawAgents = selCat.agents();
    const prefs = selCat.preferences();
    const opencode = selCat.opencode();
    const projRows = settingsProjects();
    const dir = directory();
    const projectId = selectedProject()?.id ?? '';
    const scopeKey = hostScope();

    untracked(() => {
      void projectId;
      const project = selectedProject();
      const effectiveProviders =
        rawProviders.length > 0
          ? rawProviders
          : (cachedCatalogProvidersFor(scopeKey, dir) ?? []);
      const parsedModels =
        effectiveProviders.length > 0
          ? cacheDesktopCatalog(scopeKey, dir, effectiveProviders)
          : (cachedCatalogFor(scopeKey, dir) ?? []);

      const catalogPatch: Partial<ReturnType<typeof setCatalog.peek>> = {};
      if (effectiveProviders.length > 0 && effectiveProviders !== catalog.providers()) {
        catalogPatch.providers = effectiveProviders;
      }
      if (parsedModels.length > 0) {
        catalogPatch.models = parsedModels;
      }
      if (rawAgents.length > 0) {
        catalogPatch.agents = rawAgents;
        const names = [...new Set(rawAgents.map(agent => text(agent.name)).filter(Boolean))];
        if (names.length > 0) catalogPatch.primaryAgents = names;
      }
      if (Object.keys(catalogPatch).length > 0) setCatalog(catalogPatch);

      const mergedSettings: Row =
        projRows.length > 0 ? { ...prefs, projects: projRows } : prefs;
      const resolved = resolveNewSessionDefaultSelection({
        project,
        directory: dir,
        agents: rawAgents.length > 0 ? rawAgents : catalog.agents(),
        providers: effectiveProviders,
        settings: mergedSettings,
        opencode,
      });

      const prev = draft.selection();
      const storedAgent = prev.agent ? findDraftAgent(rawAgents, prev.agent) : undefined;
      const canonicalAgent =
        storedAgent && text(storedAgent.name) !== prev.agent ? text(storedAgent.name) : undefined;
      const nextAgent = draft.userManuallyPickedAgent()
        ? (canonicalAgent ?? prev.agent)
        : (resolved.agent ?? canonicalAgent ?? prev.agent);
      const nextModel = draft.userManuallyPickedModel()
        ? prev.model
        : (resolved.model ?? prev.model);
      const changed =
        nextAgent !== prev.agent ||
        nextModel?.providerID !== prev.model?.providerID ||
        nextModel?.id !== prev.model?.id ||
        nextModel?.variant !== prev.model?.variant;
      if (changed) {
        setDraft('selection', {
          ...(nextAgent ? { agent: nextAgent } : {}),
          ...(nextModel ? { model: nextModel } : {}),
        });
      }
    });
  });

  // Hydrate starter commands & skills independently so slow workspace scans never delay default model selection.
  effect(() => {
    const dir = directory();
    const scopeKey = hostScope();
    const currentLane = lane.lane();
    if (!scopeKey || !currentLane?.current()) return;
    const serial = ++startersHydrateSerial;
    untracked(() => {
      const req = currentLane.request;
      void Promise.allSettled([
        req(`/api/command${dir ? `?${query(dir)}` : ''}`),
        req(`/api/config/skills?summary=true${dir ? `&${query(dir)}` : ''}`),
      ]).then(([commandsRes, skillsRes]) => {
        if (!alive() || serial !== startersHydrateSerial || !currentLane.current()) return;
        const patch: Partial<ReturnType<typeof setCatalog.peek>> = {};
        if (commandsRes.status === 'fulfilled') {
          patch.starterCommands = extractCommandRows(commandsRes.value);
        }
        if (skillsRes.status === 'fulfilled') {
          const skills = extractSkillRows(skillsRes.value);
          if (skills) patch.starterSkills = skills;
        }
        if (Object.keys(patch).length > 0) setCatalog(patch);
      });
    });
  });

  const headingText = computed(() => {
    const label = draftProjectLabel();
    if (label) {
      return t('chat.emptyState.draftTitleWithProject', { project: label });
    }
    return t('chat.emptyState.draftTitle');
  });

  const activeAgent = computed(() => draft.selection().agent || 'build');
  const agentLabelTimer = createTimeout();

  function cycleAgent(dir: 1 | -1) {
    if (draft.submitting()) return;
    const agents = catalog.primaryAgents().length > 0 ? catalog.primaryAgents() : ['build', 'plan'];
    if (agents.length <= 1) return;
    const currentAgent = activeAgent();
    const idx = agents.indexOf(currentAgent);
    const nextAgent = agents[((idx >= 0 ? idx : 0) + dir + agents.length) % agents.length];
    if (!nextAgent || nextAgent === currentAgent) return;
    const prev = draft.selection();
    const next = agentDraftSelection(prev, nextAgent, catalog.agents(), catalog.providers(), true);
    const modelChanged =
      next.model?.providerID !== prev.model?.providerID ||
      next.model?.id !== prev.model?.id;
    agentLabelTimer.schedule(() => {}, AGENT_CYCLE_LABEL_HOLD_MS);
    setDraft({
      userManuallyPickedAgent: true,
      ...(modelChanged ? { userManuallyPickedModel: true } : {}),
      selection: next,
    });
  }

  function cycleThinkingVariant() {
    if (draft.submitting()) return;
    const m = draft.selection().model;
    if (!m) return;
    const models = catalog.models().length > 0
      ? catalog.models()
      : (cachedCatalogFor(untracked(hostScope), untracked(directory)) ?? []);
    const next = nextThinkingVariant(m.providerID, m.id, m.variant, models);
    if (next === null) return;
    setDraft({
      userManuallyPickedModel: true,
      selection: {
        ...draft.selection(),
        model: {
          providerID: m.providerID,
          id: m.id,
          ...(next ? { variant: next } : {}),
        },
      },
    });
  }

  function cycleFavoriteModel(delta: 1 | -1) {
    const selectionCatalog = untracked(activeSelectionCatalog);
    if (draft.submitting() || !selectionCatalog) return;
    const current = draft.selection().model;
    const next = nextDesktopFavoriteModel(
      modelRefs(selectionCatalog.preferences().favoriteModels),
      { providerID: current?.providerID, modelID: current?.id },
      delta,
    );
    if (!next) return;
    const known = catalog.models().find(m => m.providerID === next.providerID && m.id === next.modelID);
    const variant = next.variant && known?.variants.includes(next.variant) ? next.variant : undefined;
    const ref = shake({ providerID: next.providerID, modelID: next.modelID, variant: variant || undefined });
    setDraft({
      userManuallyPickedModel: true,
      selection: { ...draft.selection(), model: wireModelOf(ref) },
    });
    void selectionCatalog.persistPreference('recent', ref).catch(() => {});
  }

  const selectedModelLabel = computed(() => {
    const m = draft.selection().model;
    if (!m) return t('chat.modelControls.model');
    return resolveModelDisplayName(m.providerID, m.id, catalog.models()) || m.id;
  });

  const draftPickerAdapter = computed(() => {
    const dir = directory();
    const remote = remoteDraft();
    return {
      directory: dir,
      ...(remote ? { remoteProject: remote } : {}),
      captureOperation: () => {
        const activeLane = untracked(lane.lane);
        if (!activeLane?.current()) throw new Error('page_operation_stale');
        return activeLane;
      },
      current: () => pickers.open() !== null,
      selection: () => draft.selection(),
      select: async (next: NativeNewSessionSelection) => {
        const prev = draft.selection();
        const modelChanged =
          next.model?.providerID !== prev.model?.providerID ||
          next.model?.id !== prev.model?.id ||
          next.model?.variant !== prev.model?.variant;
        const agentChanged = next.agent !== prev.agent;
        setDraft({
          ...(pickers.open() === 'model' || modelChanged ? { userManuallyPickedModel: true } : {}),
          ...(pickers.open() === 'agent' || agentChanged ? { userManuallyPickedAgent: true } : {}),
          selection: next,
        });
      },
      status: () => 'ready' as const,
    };
  });

  const isDraftActive = computed(
    () =>
      miniChat ||
      (desktopState.activeMainTab() === 'chat' &&
        desktopState.newSessionDraftOpen() &&
        !desktopState.activeChat()),
  );

  function isMainChatPaneVisible(): boolean {
    return miniChat || (
      !(desktopState.contextPanelOpen() && desktopState.contextPanelExpanded()) &&
      !(desktopState.bottomTerminalOpen() && desktopState.bottomTerminalExpanded())
    );
  }

  function focusDraftInputNow(): boolean {
    if (!alive() || !isDraftActive() || draft.submitting() || !isMainChatPaneVisible()) return false;
    if (untracked(pickers.open) !== null || mainWindowBlocksInput()) {
      return false;
    }
    if (!draftInputRef) return false;
    draftInputRef.focus();
    return true;
  }

  function focusDraftInputForNavigation() {
    if (!focusDraftInputNow()) return;
    const len = untracked(newSessionDraft.text).length;
    if (len > 0) draftInputRef?.setSelection?.(len, len);
  }

  function scheduleDraftInputFocus() {
    draftFocusTimer.schedule(focusDraftInputNow, 0);
  }

  let lastConsumedDraftFocusNonce = 0;
  let miniChatAutoFocused = false;
  effect(() => {
    if (miniChat) {
      if (miniChatAutoFocused || !draftInputReady()) return;
      miniChatAutoFocused = true;
      untracked(() => draftFocusTimer.schedule(focusDraftInputForNavigation, 0));
      return;
    }
    const pending = desktopState.pendingComposerFocus();
    const ready = draftInputReady();
    const active = isDraftActive();
    if (!pending || pending.nonce === lastConsumedDraftFocusNonce) return;
    if (pending.targetKey !== null && pending.targetKey !== 'draft') return;
    if (!active) return;
    if (
      draft.submitting() ||
      desktopHasOpenModal() ||
      desktopState.setupTourOpen() ||
      desktopState.sessionSwitcherOpen() ||
      !isMainChatPaneVisible()
    ) {
      lastConsumedDraftFocusNonce = pending.nonce;
      untracked(() => desktopClearPendingComposerFocus(pending.nonce));
      return;
    }
    if (!ready || !draftInputRef) return;
    lastConsumedDraftFocusNonce = pending.nonce;
    untracked(() => {
      desktopClearPendingComposerFocus(pending.nonce);
      draftFocusTimer.schedule(focusDraftInputForNavigation, 0);
    });
  });

  function openPicker(kind: 'model' | 'agent') {
    restoreDraftFocusAfterPicker = false;
    setPickers('open', kind);
  }

  function closePicker(restoreFocus: boolean) {
    restoreDraftFocusAfterPicker = restoreFocus;
    setPickers('open', null);
    untracked(activeSelectionCatalog)?.syncFromCache();
    if (restoreFocus) scheduleDraftInputFocus();
  }

  function handlePickerClosed() {
    if (!restoreDraftFocusAfterPicker) return;
    restoreDraftFocusAfterPicker = false;
    focusDraftInputNow();
  }

  function toggleShortcutPicker(kind: 'model' | 'agent') {
    if (pickers.open() === kind) {
      closePicker(true);
      return;
    }
    pickerOpenTimer.schedule(() => {
      if (alive() && isDraftActive() && !draft.submitting()) {
        openPicker(kind);
      }
    }, 0);
  }

  effect(() => {
    if (!isDraftActive()) return;
    cleanup(
      subscribeDesktopShortcutCommand((cmd, targetWindowId) => {
        if (targetWindowId !== (miniChat ? props?.windowId : ownerWindow.windowId)) return;
        if (!alive() || !isDraftActive() || draft.submitting()) return;
        if (cmd === 'toggle-model-picker') {
          toggleShortcutPicker('model');
        } else if (cmd === 'toggle-agent-picker') {
          toggleShortcutPicker('agent');
        } else if (cmd === 'cycle-thinking-variant') {
          cycleThinkingVariant();
        } else if (cmd === 'cycle-favorite-model-forward') {
          cycleFavoriteModel(1);
        } else if (cmd === 'cycle-favorite-model-backward') {
          cycleFavoriteModel(-1);
        } else if (cmd === 'open-draft-project-picker') {
          openProjectPicker();
        } else if (cmd === 'open-draft-branch-picker') {
          openBranchPicker();
        } else if (cmd === 'compact-session') {
          showActionToast(t('chat.chatInput.toast.openSessionFirst'), 'info');
        } else if (cmd === 'focus-input') {
          draftInputRef?.focus();
        } else if (cmd === 'toggle-dictation') {
          if (asrSupported()) dictation.toggle();
        }
      }),
    );
    if (!miniChat && typeof subscribeDesktopComposerPathInserts === 'function') {
      cleanup(
        subscribeDesktopComposerPathInserts(ownerWindow.windowId, entry => {
          if (!alive() || !isDraftActive() || draft.submitting()) return false;
          if (desktopState.activeMainTab() !== 'chat') return false;
          return Boolean(applyPastedPaths([{ path: entry.path, isDirectory: Boolean(entry.directory) }], draftSelection));
        }),
      );
    }
  });

  function formatShortProjectPath(path: string): string {
    const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length <= 2) return normalized;
    return `…/${parts.slice(-2).join('/')}`;
  }

  function formatDisplayProjectPath(path: string): string {
    const trimmed = path.trim();
    if (!trimmed || trimmed.startsWith('wsref_') || trimmed.startsWith('swarm://')) return '';
    if (!trimmed.includes('/') && !trimmed.includes('\\')) return '';
    return formatShortProjectPath(trimmed);
  }

  function syncRemoteDraftDirectory(dir: string) {
    const remote = untracked(remoteDraft);
    if (remote) draftState.draftRemoteProject.set({ ...remote, directory: dir, folderId: undefined });
  }

  const swarmAuthenticated = () => Boolean(props?.swarmCatalog?.authenticated());
  const legacyRemoteEnabled = () => !props?.swarmCatalog || props.swarmCatalog.allowLegacyPairing();

  // Online legacy-Hub remote projects offered next to local ones only when Swarm is not resolving or authenticated.
  const remoteProjectOptions = signal<DraftRemoteProjectOption[]>([]);
  let remoteOptionsSerial = 0;
  effect(() => {
    if (!legacyRemoteEnabled()) {
      remoteOptionsSerial++;
      if (untracked(remoteProjectOptions).length > 0) remoteProjectOptions.set([]);
    }
  });
  function loadRemoteProjectOptions() {
    if (!untracked(legacyRemoteEnabled)) {
      remoteOptionsSerial++;
      if (untracked(remoteProjectOptions).length > 0) remoteProjectOptions.set([]);
      return;
    }
    const hostOp = untracked(hostLane.lane);
    if (!hostOp?.current()) return;
    const serial = ++remoteOptionsSerial;
    void hostOp
      .request('/api/hosts')
      .then(payload => {
        if (!alive() || serial !== remoteOptionsSerial || !hostOp.current() || !untracked(legacyRemoteEnabled)) return;
        const options: DraftRemoteProjectOption[] = [];
        for (const entry of remoteProjectEntries(payload).entries) {
          if (!entry.online || !entry.target) continue;
          options.push({
            key: `remote:${entry.key}`,
            remote: remoteProjectDraft(entry.project, entry.target, entry.host?.name ?? ''),
          });
        }
        remoteProjectOptions.set(options);
      })
      .catch(() => {
        if (alive() && serial === remoteOptionsSerial) remoteProjectOptions.set([]);
      });
  }

  function selectRemoteProject(remote: RemoteProjectDraftTarget) {
    setPickers({ projectOpen: false, projectSearch: '' });
    setGit({ pendingBranch: null, creatingBranch: false, creatingWorktree: false });
    const current = untracked(remoteDraft);
    if (!current || current.hubProjectId !== remote.hubProjectId || current.remote.hostId !== remote.remote.hostId) {
      setDraft({ userManuallyPickedModel: false, userManuallyPickedAgent: false });
    }
    draftState.draftRemoteProject.set(remote);
    draftState.draftProject.set(remote.project);
    draftState.draftDirectory.set(remote.directory);
    draftState.draftDirectoryExplicit.set(true);
    draftState.draftSourceSessionId.set(null);
    if (remote.hubProjectId) draftState.activeProjectId.set(remote.hubProjectId);
  }

  function selectProject(proj: Project) {
    setPickers({ projectOpen: false, projectSearch: '' });
    setGit({ pendingBranch: null, creatingBranch: false, creatingWorktree: false });
    const wasRemote = !!untracked(remoteDraft);
    if (wasRemote) draftState.draftRemoteProject.set(null);
    if (wasRemote || proj.id !== selectedProject()?.id) {
      setDraft({
        userManuallyPickedModel: false,
        userManuallyPickedAgent: false,
      });
    }
    draftState.draftProject.set(proj);
    draftState.activeProjectId.set(proj.id);
    draftState.draftDirectory.set(proj.path);
    draftState.draftDirectoryExplicit.set(false);
    draftState.draftSourceSessionId.set(null);
    rememberDraftTarget({ projectId: proj.id, directory: proj.path });
  }

  function openProjectPicker() {
    const projects = app.projects();
    const hasSwarmProjects = (props?.swarmCatalog?.projection().remoteProjects.length ?? 0) > 0;
    if (!projects.length && !hasSwarmProjects && !directory()) {
      desktopState.addProjectDialogOpen.set(true);
      return;
    }
    if (pickers.projectOpen()) {
      setPickers({ branchOpen: false, projectOpen: false });
      return;
    }
    loadRemoteProjectOptions();
    const options = untracked(filteredProjects);
    const curIdx = options.findIndex(isDraftOptionSelected);
    setPickers({
      branchOpen: false,
      projectSearch: '',
      projectActiveIndex: curIdx >= 0 ? curIdx : 0,
      projectOpen: true,
    });
  }

  function openBranchPicker() {
    if (!hasDraftTarget() || git.isGitRepo() === false) return;
    if (pickers.branchOpen()) {
      setPickers({ projectOpen: false, branchOpen: false });
      return;
    }
    setPickers({
      projectOpen: false,
      branchSearch: '',
      branchActiveIndex: 0,
      branchOpen: true,
    });
    setGit({
      pendingBranch: null,
      creatingBranch: false,
      newBranchName: '',
      creatingWorktree: false,
      newWorktreeName: '',
    });
    hydrateGitBranches(directory(), hostScope(), projectRootDirectory(), true);
  }

  const filteredProjects = computed<DraftProjectOption[]>(() => {
    const q = pickers.projectSearch().trim();
    const swarmProj = props?.swarmCatalog?.projection();
    const swarmOptions: DraftProjectOption[] = swarmProj
      ? swarmProj.remoteProjects
          .filter(source => source.entry.online)
          .map(source => {
            const loc = swarmProj.locationByRemoteProjectId.get(source.entry.project.id);
            const remote = buildSwarmProjectDraftTarget(source, loc);
            return {
              key: `swarm:${source.entry.project.id}`,
              project: remote.project,
              remote,
            };
          })
      : [];
    const all: DraftProjectOption[] = swarmAuthenticated()
      ? [
          ...app.projects().map(project => ({ key: project.id, project })),
          ...swarmOptions,
        ]
      : legacyRemoteEnabled()
        ? [
            ...app.projects().map(project => ({ key: project.id, project })),
            ...remoteProjectOptions().map(option => ({ key: option.key, project: option.remote.project, remote: option.remote })),
          ]
        : [...app.projects().map(project => ({ key: project.id, project }))];
    if (!q) return all;
    return scoreByFuzzyQuery(all, q, option => [
      option.project.name,
      option.project.path,
      ...(option.project.paths ?? []),
      ...(option.remote ? [option.remote.hostLabel] : []),
    ]).map(entry => entry.item);
  });

  function isDraftOptionSelected(option: DraftProjectOption): boolean {
    const current = remoteDraft();
    if (!option.remote) return !current && selectedProject()?.id === option.project.id;
    return (
      !!current &&
      current.hubProjectId === option.remote.hubProjectId &&
      current.remote.hostId === option.remote.remote.hostId
    );
  }

  function selectDraftOption(option: DraftProjectOption) {
    if (option.remote) selectRemoteProject(option.remote);
    else selectProject(option.project);
  }

  async function handlePickAttachment() {
    const currentLane = untracked(lane.lane);
    if (!currentLane?.scope || draft.submitting()) return;
    const remaining = remainingAttachmentSlots(untracked(newSessionDraft.attachments).length);
    if (remaining <= 0) {
      showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
      return;
    }
    const selection = draftSelection;
    try {
      const picked = await native('runtime.pickAttachment', {
        expectedHost: currentLane.scope,
        mode: 'file',
        maxCount: remaining,
      });
      if (!picked) return;
      if (!alive() || !currentLane.current()) {
        discardStagedResults(picked, currentLane.scope);
        return;
      }
      const outcome = addDraftAttachments(picked, selection, currentLane.scope);
      if (outcome.truncated) {
        showActionToast(
          t(outcome.added > 0 ? 'chat.chatInput.toast.attachmentsTruncated' : 'chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }),
          'info',
        );
      }
    } catch (failure) {
      if (alive() && currentLane.current()) {
        const msg = failure instanceof Error ? failure.message : String(failure);
        if (msg.includes('attachment_file_limit') || msg.includes('attachment_photo_limit')) {
          showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
        } else {
          showActionToast(t('chat.chatInput.toast.attachFileFailed'), 'error');
        }
      }
    }
  }

  function applyPastedPaths(
    entries: readonly PastedPathEntry[],
    selection?: PasteSelectionRange,
    remoteTarget = false,
  ): PasteSelectionRange | undefined {
    const shellMode = composer.isShellMode();
    const nextSel = insertPastedPaths({
      entries,
      selection,
      workspaceDirectory: untracked(newSessionDraft.referenceScope).directory,
      shellMode,
      insertReference: !remoteTarget && !shellMode
        ? (candidate, start, end) => newSessionDraft.insertReference(candidate, start, end)
        : undefined,
      getDraft: () => untracked(newSessionDraft.text),
      getReferenceCount: () => untracked(newSessionDraft.references).length,
      setDraftText: next => newSessionDraft.setText(next),
    });
    if (nextSel) {
      draftSelection = nextSel;
      draftSelectionNonEmpty = false;
      draftSelectedRange.set({ start: nextSel.start });
      draftInputRef?.focus();
      draftInputRef?.setSelection(nextSel.start);
    }
    return nextSel;
  }

  async function handlePasteAttachment(event: PasteEvent) {
    const currentLane = untracked(lane.lane);
    const remotePaste = isRemoteDesktopPasteTarget(untracked(app.connection), untracked(remoteDraft));
    const remaining = remainingAttachmentSlots(untracked(newSessionDraft.attachments).length);
    const plan = planDesktopPaste(event, { remote: remotePaste, maxAttachments: remaining });
    if (!plan.hasFiles && plan.pathsToInsert.length === 0) {
      if (!draft.submitting()) {
        if (plan.textToInsert) {
          dictation.cancelPendingInputHold();
          const currentDraft = untracked(newSessionDraft.text);
          const pastedChips = !composer.isShellMode()
            ? applyComposerPaste(
                {
                  text: currentDraft,
                  references: untracked(newSessionDraft.references),
                  files: untracked(newSessionDraft.attachments),
                  selection: draftSelection ?? { start: currentDraft.length, end: currentDraft.length },
                },
                plan.textToInsert,
                { sessions: untracked(app.sessions), includeIconSlot: false, pastedTextLabel: (index, count) => t('chat.chatInput.pastedTextReference', { index, count }) },
              )
            : null;
          if (pastedChips && newSessionDraft.applyPastedContent(pastedChips)) {
            draftSelection = { start: pastedChips.caret, end: pastedChips.caret };
            draftSelectionNonEmpty = false;
            draftSelectedRange.set({ start: pastedChips.caret });
            draftInputRef?.focus();
            draftInputRef?.setSelection(pastedChips.caret);
          } else if (draftInputRef) {
            draftInputRef.insertText(plan.textToInsert);
          } else {
            const spliced = splicePastedText(untracked(newSessionDraft.text), plan.textToInsert, draftSelection);
            draftSelection = spliced.selection;
            draftSelectedRange.set({ start: spliced.selection.start });
            newSessionDraft.setText(spliced.text);
          }
        }
        if (plan.truncated) {
          showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
        } else if (plan.hasTooLarge) {
          showActionToast(t('chat.chatInput.toast.attachmentsTooLarge'), 'error');
        }
      }
      return;
    }
    if (draft.submitting()) return;
    dictation.cancelPendingInputHold();
    let targetSelection = draftSelection;
    if (plan.textToInsert) {
      const currentDraft = untracked(newSessionDraft.text);
      const pastedChips = !composer.isShellMode()
        ? applyComposerPaste(
            {
              text: currentDraft,
              references: untracked(newSessionDraft.references),
              files: untracked(newSessionDraft.attachments),
              selection: draftSelection ?? { start: currentDraft.length, end: currentDraft.length },
            },
            plan.textToInsert,
            { sessions: untracked(app.sessions), includeIconSlot: false, pastedTextLabel: (index, count) => t('chat.chatInput.pastedTextReference', { index, count }) },
          )
        : null;
      if (pastedChips && newSessionDraft.applyPastedContent(pastedChips)) {
        targetSelection = { start: pastedChips.caret, end: pastedChips.caret };
        draftSelection = targetSelection;
        draftSelectionNonEmpty = false;
        draftSelectedRange.set({ start: pastedChips.caret });
        draftInputRef?.focus();
        draftInputRef?.setSelection(pastedChips.caret);
      } else {
        const spliced = splicePastedText(currentDraft, plan.textToInsert, draftSelection);
        targetSelection = spliced.selection;
        draftSelection = spliced.selection;
        draftSelectedRange.set({ start: spliced.selection.start });
        newSessionDraft.setText(spliced.text);
      }
    }
    if (plan.pathsToInsert.length > 0) {
      targetSelection = applyPastedPaths(plan.pathsToInsert, targetSelection, remotePaste) ?? targetSelection;
    }
    if (!plan.hasFiles) {
      if (plan.truncated) {
        showActionToast(t('chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }), 'info');
      } else if (plan.hasTooLarge) {
        showActionToast(t('chat.chatInput.toast.attachmentsTooLarge'), 'info');
      }
      return;
    }
    if (!currentLane?.scope) return;
    try {
      const result = await stagePastedAttachments(event, currentLane.scope, undefined, plan);
      if (!alive() || !currentLane.current()) {
        discardStagedResults(result.staged, currentLane.scope);
        return;
      }
      if (result.fallbackPaths.length > 0) {
        targetSelection = applyPastedPaths(result.fallbackPaths, targetSelection, remotePaste) ?? targetSelection;
      }
      let addedCount = 0;
      let adoptedTruncated = false;
      if (result.staged.length > 0) {
        const selection = clampPasteSelection(untracked(newSessionDraft.text), targetSelection);
        const outcome = addDraftAttachments(result.staged, selection, currentLane.scope);
        addedCount = outcome.added;
        adoptedTruncated = outcome.truncated;
      }
      if (plan.truncated || result.truncated || adoptedTruncated) {
        showActionToast(
          t(addedCount > 0 ? 'chat.chatInput.toast.attachmentsTruncated' : 'chat.chatInput.toast.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }),
          'info',
        );
      } else if (plan.hasTooLarge) {
        showActionToast(t('chat.chatInput.toast.attachmentsTooLarge'), 'info');
      }
    } catch (failure) {
      if (alive() && currentLane.current()) {
        const msg = failure instanceof Error ? failure.message : String(failure);
        showActionToast(
          t(
            msg.includes('attachment_too_large')
              ? 'chat.chatInput.toast.attachmentsTooLarge'
              : 'chat.chatInput.toast.clipboardAttachFailed',
          ),
          'error',
        );
      }
    }
  }

  function addDraftAttachments(
    picked: unknown,
    selection?: PasteSelectionRange,
    expectedHost?: RuntimeScope,
  ): { added: number; truncated: boolean } {
    const unpacked = extractPickedAttachmentBatch(picked);
    const items = Array.isArray(unpacked.items) ? unpacked.items : [unpacked.items];
    const existing = untracked(newSessionDraft.attachments);
    const existingUris = new Set(existing.map(a => (a.kind === 'contact' ? a.attachmentID : a.uri)));
    const next: Attachment[] = [];
    for (const raw of items) {
      const row = record(raw);
      const uri = text(row.uri);
      const name = text(row.name);
      const mime = text(row.mime) || 'application/octet-stream';
      if (uri && name && !existingUris.has(uri)) {
        existingUris.add(uri);
        next.push({ kind: 'session', uri, name, mime });
      }
    }
    const { accepted, dropped, truncated } = clampAttachmentsToLimit(existing.length, next);
    if (dropped.length > 0 && expectedHost) {
      discardStagedResults(dropped, expectedHost);
    }
    if (accepted.length > 0) {
      const caret = newSessionDraft.addPickedAttachments(accepted, selection);
      if (caret !== undefined) {
        draftSelection = { start: caret, end: caret };
        draftSelectedRange.set({ start: caret });
        draftInputRef?.focus();
        draftInputRef?.setSelection(caret);
      } else {
        draftInputRef?.focus();
      }
    }
    return { added: accepted.length, truncated: unpacked.truncated || truncated };
  }

  function removeAttachment(target: Attachment) {
    newSessionDraft.removeAttachment(target);
    draftInputRef?.focus();
  }

  async function assignRemoteDraftFolder(
    send: ScopeLaneRequest,
    sessionID: string,
    folderDirectory: string,
    folderId: string,
  ) {
    const snapshot = record(await send('/api/session-folders'));
    const foldersMap = record(snapshot.foldersMap);
    const folders = foldersMap[folderDirectory];
    if (!Array.isArray(folders) || !Array.isArray(snapshot.collapsedFolderIds)) return;
    const destination = folders.find(folder => folder.id === folderId);
    if (!destination) return;
    const next = folders.map(folder => ({
      ...folder,
      sessionIds: [
        ...(Array.isArray(folder.sessionIds) ? folder.sessionIds.filter((i: unknown) => i !== sessionID) : []),
        ...(folder.id === folderId ? [sessionID] : []),
      ],
    }));
    await send('/api/session-folders', 'POST', {
      ...snapshot,
      foldersMap: { ...foldersMap, [folderDirectory]: next },
      updatedAt: Date.now(),
    });
  }

  async function ensureLocalProjectRegistered(
    req: ScopeLaneRequest,
    rootPath: string,
    isStillCurrent: () => boolean,
  ): Promise<Project | null> {
    const normalizedRoot = normalizePath(rootPath);
    if (!normalizedRoot) return null;
    try {
      const settings = record(unwrap(await req('/api/config/settings')));
      if (!isStillCurrent() || !Array.isArray(settings.projects)) return null;
      const rows = list(settings.projects);
      const existing = rows.find(
        row =>
          !isWorkspaceId(text(row.id)) &&
          (!Array.isArray(row.paths) || row.paths.length === 1) &&
          (normalizePath(text(row.path)) ?? '') === normalizedRoot,
      );
      const projectID = existing ? text(existing.id) : createProjectIdFromPath(normalizedRoot);
      if (!projectID) return null;
      const now = Date.now();
      const entry = existing ?? {
        id: projectID,
        path: normalizedRoot,
        label: nameOf(normalizedRoot),
        addedAt: now,
        lastOpenedAt: now,
      };
      const res = record(
        unwrap(
          await req('/api/config/settings', 'PUT', {
            projects: existing ? rows : [entry, ...rows],
            activeProjectId: projectID,
          }),
        ),
      );
      if (!isStillCurrent() || !Array.isArray(res.projects)) return null;
      const confirmed = projectsFrom(res);
      app.projects.set(confirmed);
      return confirmed.find(item => item.id === projectID) ?? null;
    } catch {
      return null;
    }
  }

  async function submitPrompt(
    overrideText?: string,
    sendOpts?: { inputMode?: 'normal' | 'shell'; starterRef?: ViewRef | null },
  ): Promise<boolean> {
    const sourceText = overrideText ?? newSessionDraft.text();
    const rawPrompt = sourceText.trim();
    const isShell = overrideText === undefined && (sendOpts?.inputMode === 'shell' || composer.isShellMode());
    const pendingQuotes = isShell ? [] : untracked(() => desktopConversationQuotes('draft', quoteWindowId));
    const prompt = messageWithComposerQuotes(pendingQuotes, rawPrompt);
    const pendingFiles = newSessionDraft.attachments().map(f => ({ ...f }));
    const sourceRefs = overrideText === undefined ? newSessionDraft.references() : [];
    const project = selectedProject();
    const targetDir = directory() || project?.path || '';
    if ((!prompt && pendingFiles.length === 0) || draft.submitting()) return false;
    if (isShell && (pendingFiles.length > 0 || sourceRefs.length > 0)) {
      showActionToast(DESKTOP_SHELL_UNSUPPORTED_MESSAGE, 'error');
      return false;
    }
    if (!targetDir) {
      desktopState.addProjectDialogOpen.set(true);
      return false;
    }

    const normalizedSlash = rawPrompt.replace(/^(\s*)\/\u2003/, '$1/');
    const goalPlan = isShell ? { kind: 'ordinary' as const } : planGoalSubmission({ text: normalizedSlash, armed: false });
    if (goalPlan.kind === 'invalid') {
      showActionToast(t('chat.goal.toast.actionFailed'), 'error');
      return false;
    }
    const parsedCommand = isShell
      ? undefined
      : goalPlan.kind === 'command'
        ? { name: 'goal', text: goalPlan.command.text }
        : sourceRefs.length === 0 && !magicCommand(normalizedSlash)
          ? slashCommand(normalizedSlash)
          : undefined;

    const currentLane = untracked(lane.lane);
    if (!currentLane?.current()) return false;
    const isStillCurrent = () => alive() && currentLane.current();
    const targetHost =
      (currentLane.scope?.hostID ? desktopHostPool.get(currentLane.scope.hostID) : undefined) ??
      ownerHost;
    const hostID = currentLane.scope?.hostID || app.connection()?.id || '';
    if (!hostID) return false;
    // Same durable-draft host key `DesktopChat` (state.ts `openChat`) derives for a remote session target.
    const submitRemote = untracked(remoteDraft);
    if (submitRemote && isSwarmRemoteTarget(submitRemote.remote) && props?.swarmCatalog && untracked(props.swarmCatalog.offline)) {
      return false;
    }
    const submitSwarmAccountScope = submitRemote && isSwarmRemoteTarget(submitRemote.remote)
      ? parseSwarmScopeGeneration(submitRemote.remote.scopeGeneration).accountScope ||
        (props?.swarmCatalog ? untracked(props.swarmCatalog.accountScopeKey) : undefined)
      : undefined;
    const draftHostKey = submitRemote
      ? isSwarmRemoteTarget(submitRemote.remote)
        ? buildSwarmDraftHostKey({
            connectionId: app.connection()?.id ?? hostID,
            accountScope: submitSwarmAccountScope,
            deviceId: submitRemote.remote.hostId,
            instanceId: submitRemote.remote.instanceId,
          })
        : sessionDraftHost(app.connection(), app.connection()?.id ?? hostID, submitRemote.remote)
      : hostID;

    const submittedBackdropId = activeBackdropId;
    setDraft('submitting', true);

    const animateTransition = !untracked(reduceMotion);
    const media = !isShell && pendingFiles.length > 0;
    const quoteOnlySource = !isShell && !rawPrompt && pendingFiles.length === 0 && pendingQuotes.length > 0 ? draftQuotesRef : null;
    const messageSourceView = isShell
      ? (draftInputBoxRef ?? composerCardRef)
      : pendingFiles.length > 0
        ? (draftAttachmentsRef ?? draftInputBoxRef)
        : (sendOpts?.starterRef ?? draftInputRef ?? draftInputBoxRef);
    const rootMeasurePromise = animateTransition ? welcomeRootRef?.measure().catch(() => null) : undefined;
    const composerMeasurePromise = animateTransition ? composerCardRef?.measure().catch(() => null) : undefined;
    const fallbackMessageSourcePromise = animateTransition ? messageSourceView?.measure().catch(() => null) : undefined;
    const messageSourcePromise = animateTransition
      ? quoteOnlySource
        ? quoteOnlySource.measure().catch(() => null).then(rect => (rect && rect.bounds.size.height > 0 ? rect : (fallbackMessageSourcePromise ?? null)))
        : fallbackMessageSourcePromise
      : undefined;

    const [beforeRootMeasurement, beforeComposerMeasurement] = animateTransition
      ? await Promise.all([rootMeasurePromise ?? null, composerMeasurePromise ?? null])
      : [null, null];

    if (!isStillCurrent()) {
      if (alive()) setDraft('submitting', false);
      return false;
    }

    const beforeRootRect = measurementToTransitionRect(beforeRootMeasurement);
    const beforeComposerRect = measurementToTransitionRect(beforeComposerMeasurement);
    const needsPostClearMeasure = pendingFiles.length > 0 || pendingQuotes.length > 0 || (draftEditorHeight ?? 0) > 46;

    const sel = draft.selection();
    const messageID = generateId();
    const createdAt = Date.now();
    const activeQuotes = !isShell && pendingQuotes.length > 0 && !parsedCommand && !rawPrompt.startsWith('/') ? [...pendingQuotes] : [];
    let handoff: DesktopFirstSendHandoff = {
      messageID,
      text: sourceText,
      files: isShell ? [] : pendingFiles,
      quotes: activeQuotes,
      createdAt,
      ...(sel.model ? { model: { ...sel.model } } : {}),
      ...(sel.agent ? { agent: sel.agent } : {}),
      ...(parsedCommand || isShell ? { isCommand: true } : {}),
    };

    let previewRow: NativeBodyRow | undefined;
    if (isShell) {
      const previewMessage = messageFrom({
        id: messageID,
        type: 'shell',
        command: sourceText,
        status: 'running',
        time: { created: createdAt },
      });
      previewRow = previewMessage ? nativeBodyRows([previewMessage])[0] : undefined;
    } else if (!parsedCommand) {
      const previewBody = messageWithComposerQuotes(
        activeQuotes,
        deliverAttachmentCitations(sourceText, pendingFiles),
      );
      const previewMessage = messageFrom({
        messageID,
        role: 'user',
        createdAt,
        time: { created: createdAt },
        ...(sel.model ? { model: sel.model } : {}),
        ...(sel.agent ? { agent: sel.agent } : {}),
        parts: [
          ...(previewBody.trim() ? [{ type: 'text', text: previewBody }] : []),
          ...pendingFiles.map(f =>
            f.kind === 'contact'
              ? f
              : { type: 'file', uri: f.uri, name: f.name, filename: f.name, mime: f.mime },
          ),
        ],
      });
      previewRow = previewMessage ? nativeBodyRows([previewMessage])[0] : undefined;
    }

    const currentLaunchSeq = ++launchSeq;
    const launchStillActive = () => alive() && launchSeq === currentLaunchSeq;
    const useBubbleFlight = Boolean(animateTransition && !isShell && previewRow && messageSourcePromise);

    batch(() => {
      launchTransitionActive.set(true);
      if (useBubbleFlight && messageSourcePromise) {
        submittedDraftHold.set({
          id: messageID,
          text: overrideText === undefined ? sourceText : '',
        });
        previewFlight.begin(messageID, messageSourcePromise, {
          sourceInset: 0,
          reserveRow: false,
          media,
          requireUpward: false,
          followToEnd: false,
          duration: DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS,
        });
      } else {
        submittedDraftHold.set(null);
      }
      if (previewRow) {
        optimisticFirstSend.set({ handoff, row: previewRow });
      }
    });

    let launchTransitionPromise: Promise<void> = Promise.resolve();
    if (!animateTransition) {
      welcomeTopChromeMotion.opacity.set(0);
      welcomeBottomChromeMotion.opacity.set(0);
      composerScrimMotion.opacity.set(1);
      previewStatusMotion.opacity.set(1);
      previewStatusMotion.translateY.set(0);
      if (beforeRootRect && beforeComposerRect) {
        const instantPlan = planNewSessionComposerGlide({
          root: beforeRootRect,
          before: beforeComposerRect,
          bottomInset: DESKTOP_CHAT_COMPOSER_BOTTOM_INSET,
        });
        if (instantPlan) composerGlideMotion.translateY.set(instantPlan.endY);
      }
    } else {
      previewStatusMotion.opacity.set(0);
      previewStatusMotion.translateY.set(6);

      const runComposerGlide = (afterRect?: DesktopTransitionRect | null): Promise<unknown> => {
        if (!launchStillActive()) return Promise.resolve();
        const plan = planNewSessionComposerGlide({
          root: beforeRootRect,
          before: beforeComposerRect,
          after: afterRect,
          bottomInset: DESKTOP_CHAT_COMPOSER_BOTTOM_INSET,
        });
        if (!plan) return Promise.resolve();
        composerGlideMotion.translateY.set(plan.startY);
        return composerGlideMotion
          .play(
            {
              keyframes: [
                { translateY: plan.startY },
                { translateY: plan.endY },
              ],
            },
            { duration: DESKTOP_NEW_SESSION_GLIDE_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
          )
          .catch(() => {});
      };

      const startDockMotions = (): Promise<unknown> => {
        if (!launchStillActive()) return Promise.resolve();
        // Release the submitted text/media hold right as the bubble lifts off so sent content never rides down with the composer.
        const estimatedCollapseShift = needsPostClearMeasure ? Math.max(0, ((draftEditorHeight ?? 44) - 44) / 2) : 0;
        batch(() => {
          submittedDraftHold.set(null);
          if (estimatedCollapseShift > 0) composerGlideMotion.translateY.set(estimatedCollapseShift);
        });

        const chromeTopDone = welcomeTopChromeMotion
          .play(
            {
              keyframes: [
                { opacity: 1, translateY: 0 },
                { opacity: 0, translateY: -14 },
              ],
            },
            { duration: DESKTOP_NEW_SESSION_CHROME_EXIT_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
          )
          .catch(() => {});

        const chromeBottomDone = welcomeBottomChromeMotion
          .play(
            {
              keyframes: [
                { opacity: 1, translateY: 0 },
                { opacity: 0, translateY: 10 },
              ],
            },
            { duration: DESKTOP_NEW_SESSION_STARTERS_EXIT_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
          )
          .catch(() => {});

        const scrimDone = composerScrimMotion
          .play(
            { keyframes: [{ opacity: 0 }, { opacity: 1 }] },
            { duration: DESKTOP_NEW_SESSION_SCRIM_ENTER_DURATION_MS, easing: 'easeOut' },
          )
          .catch(() => {});

        const composerGlideDone: Promise<unknown> =
          beforeRootRect && beforeComposerRect
            ? needsPostClearMeasure && typeof requestAnimationFrame === 'function'
              ? new Promise<void>(resolve => {
                  glideMeasureFrame = requestAnimationFrame(() => {
                    glideMeasureFrame = undefined;
                    if (!launchStillActive()) { resolve(); return; }
                    void (composerCardRef?.measure().catch(() => null) ?? Promise.resolve(null))
                      .then(afterM => runComposerGlide(measurementToTransitionRect(afterM)))
                      .then(() => resolve(), () => resolve());
                  });
                })
              : runComposerGlide(beforeComposerRect)
            : Promise.resolve();

        return Promise.all([chromeTopDone, chromeBottomDone, scrimDone, composerGlideDone]);
      };

      const dockDone: Promise<unknown> =
        useBubbleFlight && untracked(previewFlight.pending) && !untracked(previewFlight.moving)
          ? new Promise<void>(resolve => {
              let fired = false;
              const trigger = () => {
                if (fired) return;
                fired = true;
                onFlightTakeoff = null;
                flightSyncTimer.clear();
                void startDockMotions().then(() => resolve(), () => resolve());
              };
              onFlightTakeoff = trigger;
              flightSyncTimer.schedule(trigger, DESKTOP_NEW_SESSION_FLIGHT_SYNC_FALLBACK_MS);
            })
          : startDockMotions();

      const shellGlideDone: Promise<unknown> =
        isShell && previewRow && messageSourcePromise && typeof requestAnimationFrame === 'function'
          ? new Promise<void>(resolve => {
              shellPreviewMotion.opacity.set(0);
              shellMeasureFrame = requestAnimationFrame(() => {
                shellMeasureFrame = undefined;
                if (!launchStillActive()) { resolve(); return; }
                void Promise.all([
                  messageSourcePromise,
                  shellPreviewRowRef?.measure().catch(() => null) ?? Promise.resolve(null),
                ])
                  .then(([srcM, dstM]) => {
                    if (!launchStillActive()) return;
                    const dy = planShellPreviewGlide({
                      source: measurementToTransitionRect(srcM),
                      target: measurementToTransitionRect(dstM),
                    });
                    if (dy <= 0) {
                      shellPreviewMotion.opacity.set(1);
                      shellPreviewMotion.translateY.set(0);
                      return;
                    }
                    shellPreviewMotion.translateY.set(dy);
                    shellPreviewMotion.opacity.set(1);
                    return shellPreviewMotion
                      .play(
                        {
                          keyframes: [
                            { opacity: 0.9, translateY: dy },
                            { opacity: 1, translateY: 0 },
                          ],
                        },
                        { duration: DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
                      )
                      .catch(() => {});
                  })
                  .then(() => resolve(), () => resolve());
              });
            })
          : Promise.resolve();

      const statusRevealDone: Promise<void> = previewRow
        ? new Promise<void>(resolve => {
            statusRevealTimer.schedule(() => {
              if (!launchStillActive()) { resolve(); return; }
              void previewStatusMotion
                .play(
                  {
                    keyframes: [
                      { opacity: 0, translateY: 6 },
                      { opacity: 1, translateY: 0 },
                    ],
                  },
                  { duration: DESKTOP_NEW_SESSION_STATUS_ENTER_DURATION_MS, easing: DESKTOP_NEW_SESSION_TRANSITION_EASING },
                )
                .then(() => resolve(), () => resolve());
            }, DESKTOP_NEW_SESSION_STATUS_ENTER_DELAY_MS);
          })
        : Promise.resolve();

      const flightDone = previewFlight.whenSettled() ?? Promise.resolve();
      const allSettled = Promise.all([
        dockDone,
        shellGlideDone,
        statusRevealDone,
        flightDone,
      ]).then(() => undefined);

      launchTransitionPromise = new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          transitionDeadlineTimer.clear();
          resolve();
        };
        transitionDeadlineTimer.schedule(finish, DESKTOP_NEW_SESSION_TRANSITION_TIMEOUT_MS);
        void allSettled.then(finish, finish);
      });
    }

    let handedOff = false;
    try {
      const executeSubmit = async () => {
        const req = currentLane.request;
        let resolvedProject = project;
        if (!resolvedProject && !submitRemote) {
          const registrationRoot = projectRootDirectory() || targetDir;
          resolvedProject = await ensureLocalProjectRegistered(req, registrationRoot, isStillCurrent);
          if (!isStillCurrent()) return;
          if (resolvedProject) {
            runWithDesktopWindowState(ownerWindow, () => {
              draftState.activeProjectId.set(resolvedProject!.id);
            });
          }
        }
        const workspaceId = resolvedProject?.id.trim() || undefined;
        const workspaceContext =
          resolvedProject && !parsedCommand && !isShell
            ? (buildWorkspacePromptContext(
                { ...resolvedProject, label: resolvedProject.label ?? resolvedProject.name },
                targetDir,
              ) ?? undefined)
            : undefined;
        if (workspaceId || workspaceContext) {
          handoff = shake({
            ...handoff,
            workspaceId: workspaceId || undefined,
            workspaceContext: workspaceContext || undefined,
          });
        }
        const sessionTarget: Project = resolvedProject
          ? { ...resolvedProject, path: targetDir }
          : {
              id: '',
              name: draftProjectLabel() || nameOf(targetDir),
              path: targetDir,
            };
        let remoteCreated: ChatTarget | null = null;
        const isSwarmCreate = Boolean(submitRemote && isSwarmRemoteTarget(submitRemote.remote));
        if (submitRemote && isSwarmCreate) {
          const scopeMeta = parseSwarmScopeGeneration(submitRemote.remote.scopeGeneration);
          const createdSwarm = await createSwarmSession(req, {
            projectId: submitRemote.hubProjectId || submitRemote.project.id,
            ...(scopeMeta.locationId ? { locationId: scopeMeta.locationId } : {}),
            commandId: generateId(),
            directory: targetDir,
            ...(sel.agent ? { agent: sel.agent } : {}),
            ...(sel.model
              ? {
                  model: {
                    providerID: sel.model.providerID,
                    id: sel.model.id,
                    ...(sel.model.variant ? { variant: sel.model.variant } : {}),
                  },
                }
              : {}),
          });
          if (!isStillCurrent()) return;
          const nextRemote = {
            ...submitRemote.remote,
            scopeGeneration: encodeSwarmScopeGeneration(
              scopeMeta.runtimeId,
              createdSwarm.writerEpoch,
              scopeMeta.locationId,
              submitSwarmAccountScope,
            ),
          };
          remoteCreated = {
            kind: 'session',
            id: createdSwarm.sid,
            title: createdSwarm.title || submitRemote.project.name,
            directory: createdSwarm.directory || targetDir,
            remote: nextRemote,
            remoteProject: {
              ...submitRemote,
              remote: nextRemote,
              directory: createdSwarm.directory || targetDir,
              folderId: undefined,
            },
          };
          void props?.swarmCatalog?.refresh();
        } else if (submitRemote) {
          const metadata = buildSessionWorkspaceMetadataPatch(submitRemote.project.id);
          const response = record(
            unwrap(
              await req('/api/session', 'POST', shake({
                location: { directory: targetDir },
                metadata: metadata || undefined,
              })),
            ),
          );
          if (!isStillCurrent()) return;
          const remoteSessionId = text(response.id);
          if (!remoteSessionId) throw new Error('Server returned no session ID');
          remoteCreated = {
            kind: 'session',
            id: remoteSessionId,
            title: text(response.title) || submitRemote.project.name,
            directory: targetDir,
            remote: submitRemote.remote,
            remoteProject: { ...submitRemote, directory: targetDir, folderId: undefined },
          };
          if (submitRemote.folderId) await assignRemoteDraftFolder(req, remoteSessionId, targetDir, submitRemote.folderId);
        }
        const created = remoteCreated
          ? remoteCreated
          : await (targetHost ? targetHost.createSession(sessionTarget) : createSession(sessionTarget));
        bindChatAmbientBackdropSession((remoteCreated ?? created).id, submittedBackdropId);
        if (!isStillCurrent()) return;

        if (!isSwarmCreate && sel.agent) {
          await req(
            `${sessionPath(created.id, 'agent')}?${query(created.directory)}`,
            'POST',
            { agent: sel.agent },
          );
          if (!isStillCurrent()) return;
        }
        if (!isSwarmCreate && sel.model) {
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

        // Persist the unsent first message (including staged `local-attachment:` files) directly into the
        // new session's durable draft so `DesktopChat` + `state.ts` upload and dispatch it in the background.
        const targetDraft = openDraft(draftHostKey, remoteCreated ?? created, {
          persistChatDraft: () => deviceChatPreferences()?.persistChatDraft ?? null,
        });
        try {
          await targetDraft.ready;
          if (!isStillCurrent()) return;
          const submission: Submission = {
            id: messageID,
            text: sourceText,
            files: isShell ? [] : pendingFiles.map(f => ({ ...f })),
            delivery: 'steer',
            uncertain: false,
            inputMode: isShell ? 'shell' : 'normal',
            references: {
              text: sourceText,
              references: isShell
                ? []
                : sourceRefs.map(r => ({
                    kind: r.kind,
                    value: r.value,
                    label: r.label,
                    display: r.display,
                    start: r.start,
                    end: r.end,
                    ...(r.directory !== undefined ? { directory: r.directory } : {}),
                    ...(r.description !== undefined ? { description: r.description } : {}),
                  })),
              scope: { ...targetDraft.scope },
            },
            ...(activeQuotes.length > 0 ? { quotes: activeQuotes } : {}),
            ...(parsedCommand ? { command: parsedCommand } : {}),
          };
          targetDraft.pendingSend.set(submission);
          await targetDraft.flush();
        } finally {
          await targetDraft.close().catch(() => {});
        }
        if (!isStillCurrent()) return;

        for (const att of pendingFiles) {
          if (att.kind !== 'contact' && localAttachmentURI(att.uri)) {
            retainedLocalUris.add(att.uri);
          }
        }
        await newSessionDraft.clear();
        setDraft({
          userManuallyPickedModel: false,
          userManuallyPickedAgent: false,
        });
        if (pendingQuotes.length > 0 && !rawPrompt.startsWith('/')) {
          desktopClearAdmittedConversationQuotes('draft', pendingQuotes, quoteWindowId);
        }
        await launchTransitionPromise;
        if (!isStillCurrent()) return;
        handedOff = true;
        handedOffToSession = true;
        clearDesktopComposerGlideOrigin(props?.windowId ?? ownerWindow.windowId);
        if (props?.onSessionCreated) {
          stageDesktopWindowFirstSend(props.windowId ?? ownerWindow.windowId, created, handoff);
          props.onSessionCreated({ id: created.id, title: created.title, directory: created.directory, updated: createdAt });
        } else {
          runWithDesktopWindowState(ownerWindow, () => {
            desktopOpenSession(remoteCreated ?? created, { firstSend: handoff });
          });
        }
        if (remoteCreated) desktopBumpRemoteCatalogSync();
        void (targetHost ? targetHost.refresh() : refresh()).catch(() => {});
      };
      await (targetHost ? runWithHostRuntime(targetHost, () => run(executeSubmit)) : run(executeSubmit));
    } finally {
      if (alive()) {
        setDraft('submitting', false);
        if (handedOff && isShell) composer.exitShellMode();
        if (!handedOff) resetLaunchTransition();
      }
    }
    return handedOff;
  }

  const worktreeByBranch = computed(() => {
    const map = new Map<string, BranchWorktreeEntry>();
    for (const wt of git.worktrees()) {
      const b = wt.branch.trim();
      if (b && !map.has(b)) map.set(b, wt);
    }
    return map;
  });

  const hasBranchSearch = computed(() => pickers.branchSearch().trim().length > 0);

  const rankedBranches = computed(() => {
    recentBranchUsageRevision();
    const all = git.branches();
    const localBranches = all.filter(name => !name.startsWith('remotes/'));
    const remoteBranches = all
      .filter(name => name.startsWith('remotes/'))
      .map(name => name.slice(8));
    const branchRecency = mergeDesktopBranchRecency(projectRootDirectory() || directory(), git.recency());
    return rankBranchesForQuery({
      localBranches,
      remoteBranches,
      currentBranch: displayBranch() || null,
      query: pickers.branchSearch(),
      branchRecency,
    });
  });

  const visibleWorktrees = computed(() => {
    const trees = git.worktrees();
    if (trees.length <= 1) return [];
    const q = pickers.branchSearch().trim();
    if (!q) return trees;
    return scoreByFuzzyQuery(trees, q, wt => [wt.branch, wt.name, wt.path], {
      limit: DEFAULT_BRANCH_RENDER_LIMIT,
    }).map(entry => entry.item);
  });

  const matchingBranchItems = computed<RankedBranchItem[]>(() =>
    hasBranchSearch() ? rankedBranches().matching.slice(0, DEFAULT_BRANCH_RENDER_LIMIT) : [],
  );

  const localBranchItems = computed<RankedBranchItem[]>(() => {
    if (hasBranchSearch()) return [];
    return rankedBranches()
      .otherLocal.slice(0, DEFAULT_BRANCH_RENDER_LIMIT)
      .map(label => ({ label, value: label, source: 'local' as const }));
  });

  const remoteBranchItems = computed<RankedBranchItem[]>(() => {
    if (hasBranchSearch()) return [];
    return rankedBranches()
      .otherRemote.slice(0, DEFAULT_BRANCH_RENDER_LIMIT)
      .map(label => ({ label, value: `remotes/${label}`, source: 'remote' as const }));
  });

  type SelectableBranchAction =
    | { kind: 'worktree'; key: string; entry: BranchWorktreeEntry }
    | { kind: 'branch'; key: string; label: string; source: 'local' | 'remote' };

  const selectableBranchActions = computed<SelectableBranchAction[]>(() => {
    const branchActions: SelectableBranchAction[] = hasBranchSearch()
      ? matchingBranchItems().map(item => ({
          kind: 'branch' as const,
          key: `match:${item.source}:${item.label}`,
          label: item.label,
          source: item.source,
        }))
      : [
          ...localBranchItems().map(item => ({
            kind: 'branch' as const,
            key: `local:${item.label}`,
            label: item.label,
            source: 'local' as const,
          })),
          ...remoteBranchItems().map(item => ({
            kind: 'branch' as const,
            key: `remote:${item.label}`,
            label: item.label,
            source: 'remote' as const,
          })),
        ];
    return [
      ...branchActions,
      ...visibleWorktrees().map(entry => ({
        kind: 'worktree' as const,
        key: `wt:${entry.path}`,
        entry,
      })),
    ];
  });

  function selectWorktreeDirectory(entry: BranchWorktreeEntry) {
    if (!entry.path || git.checkingOut()) return;
    if (entry.branch) recordDesktopBranchUsage(projectRootDirectory() || entry.path, entry.branch);
    draftState.draftDirectory.set(entry.path);
    syncRemoteDraftDirectory(entry.path);
    draftState.draftDirectoryExplicit.set(true);
    draftState.draftSourceSessionId.set(null);
    rememberDraftTarget({
      projectId: selectedProject()?.id ?? null,
      directory: entry.path,
    });
    setGit({
      ...(entry.branch ? { currentBranch: entry.branch } : {}),
      pendingBranch: null,
    });
    setPickers('branchOpen', false);
    if (entry.branch) {
      showActionToast(
        t('chat.chatInput.branchSwitch.usingExistingWorktree', { branch: entry.branch }),
        'success',
      );
    }
  }

  function selectBranch(branchName: string) {
    const dir = directory();
    if (!dir || !branchName || git.checkingOut()) return;
    const normalized = branchName.replace(/^remotes\//, '').trim();
    if (!normalized) return;
    if (normalized === displayBranch()) {
      setGit('pendingBranch', null);
      setPickers('branchOpen', false);
      return;
    }
    const existingWorktree = git.worktrees().find(
      tree =>
        normalizePath(tree.path) !== normalizePath(dir) &&
        (tree.branch === normalized ||
          (normalized.includes('/') && tree.branch === normalized.slice(normalized.indexOf('/') + 1))),
    );
    if (existingWorktree) {
      selectWorktreeDirectory(existingWorktree);
      return;
    }
    // Level-2 inline follow-up chooser matching Electron DraftSessionBranchSelector:
    // Checkout in current directory OR create a dedicated worktree.
    setGit({ creatingBranch: false, creatingWorktree: false, pendingBranch: normalized });
  }

  async function runGitAction(
    errorToast: string,
    work: (currentLane: NonNullable<ReturnType<typeof lane.lane>>, scopeKey: string) => Promise<void>,
  ) {
    const currentLane = untracked(lane.lane);
    const scopeKey = hostScope();
    if (!currentLane?.current() || git.checkingOut()) return;
    setGit('checkingOut', true);
    try {
      await work(currentLane, scopeKey);
    } catch {
      if (alive() && currentLane.current()) showActionToast(errorToast, 'error');
    } finally {
      if (alive()) setGit('checkingOut', false);
    }
  }

  async function checkoutPendingBranch() {
    const branchName = git.pendingBranch();
    const dir = directory();
    if (!dir || !branchName) return;
    await runGitAction(t('gitView.toast.checkoutFailed', { name: branchName }), async (currentLane, scopeKey) => {
      const result = record(
        await currentLane.request(`/api/git/checkout?${query(dir)}`, 'POST', { branch: branchName }),
      );
      if (!alive() || !currentLane.current()) return;
      if (result.success === false) throw new Error('checkout-failed');
      recordDesktopBranchUsage(projectRootDirectory() || dir, branchName);
      setGit({ currentBranch: branchName, pendingBranch: null });
      setPickers('branchOpen', false);
      hydrateGitBranches(dir, scopeKey, projectRootDirectory(), true);
      showActionToast(t('gitView.toast.checkedOut', { name: branchName }), 'success');
    });
  }

  async function createWorktreeForPendingBranch() {
    const branchName = git.pendingBranch();
    const rootDir = projectRootDirectory();
    if (!rootDir || !branchName) return;
    await runGitAction(t('session.newWorktree.error.createWorktreeFailed'), async (currentLane, scopeKey) => {
      const createdPath = await requestWorktree(currentLane, rootDir, {
        mode: 'existing',
        branch: branchName,
        folder: slugifyWorktreeName(branchName) || 'worktree',
      });
      if (!alive() || !currentLane.current() || !createdPath) return;
      recordDesktopBranchUsage(rootDir, branchName);
      draftState.draftDirectory.set(createdPath);
      syncRemoteDraftDirectory(createdPath);
      draftState.draftDirectoryExplicit.set(true);
      draftState.draftSourceSessionId.set(null);
      rememberDraftTarget({
        projectId: selectedProject()?.id ?? null,
        directory: createdPath,
      });
      setGit({ currentBranch: branchName, pendingBranch: null });
      setPickers('branchOpen', false);
      hydrateGitBranches(createdPath, scopeKey, rootDir, true);
      showActionToast(t('session.newWorktree.toast.worktreeCreated'), 'success');
    });
  }

  async function createNewBranch() {
    const name = sanitizeBranchNameInput(git.newBranchName()).trim();
    const dir = directory();
    if (!dir || !name) return;
    await runGitAction(t('gitView.toast.createBranchFailed'), async (currentLane, scopeKey) => {
      const result = record(
        await currentLane.request(`/api/git/branches?${query(dir)}`, 'POST', {
          name,
          startPoint: displayBranch() || 'HEAD',
          checkout: false,
        }),
      );
      if (!alive() || !currentLane.current()) return;
      if (result.success === false) throw new Error('branch-create-failed');
      recordDesktopBranchUsage(projectRootDirectory() || dir, name);
      setGit({ creatingBranch: false, newBranchName: '', pendingBranch: name });
      hydrateGitBranches(dir, scopeKey, projectRootDirectory(), true);
      showActionToast(t('gitView.toast.createdBranch', { name }), 'success');
    });
  }

  async function createNewWorktree() {
    const name = sanitizeBranchNameInput(git.newWorktreeName()).trim();
    const rootDir = projectRootDirectory();
    if (!rootDir || !name) return;
    await runGitAction(t('session.newWorktree.error.createWorktreeFailed'), async (currentLane, scopeKey) => {
      const createdPath = await requestWorktree(currentLane, rootDir, {
        mode: 'new',
        branch: name,
        folder: slugifyWorktreeName(name) || 'worktree',
        ...(displayBranch() ? { startRef: displayBranch() } : {}),
      });
      if (!alive() || !currentLane.current() || !createdPath) return;
      recordDesktopBranchUsage(rootDir, name);
      draftState.draftDirectory.set(createdPath);
      syncRemoteDraftDirectory(createdPath);
      draftState.draftDirectoryExplicit.set(true);
      draftState.draftSourceSessionId.set(null);
      rememberDraftTarget({
        projectId: selectedProject()?.id ?? null,
        directory: createdPath,
      });
      setGit({ creatingWorktree: false, newWorktreeName: '', currentBranch: name });
      setPickers('branchOpen', false);
      hydrateGitBranches(createdPath, scopeKey, rootDir, true);
      showActionToast(t('session.newWorktree.toast.worktreeCreated'), 'success');
    });
  }

  const resolvedStarters = computed(() =>
    resolveStarters(catalog.starterRefs(), 'global', catalog.starterCommands(), catalog.starterSkills(), t),
  );

  const pinnedStarterKeys = computed(() => new Set(catalog.starterRefs().map(starterKey)));

  const starterPickerEntries = computed<StarterPickerEntry[]>(() => {
    const q = pickers.starterSearch().trim();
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

    for (const cmd of catalog.starterCommands()) {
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

    for (const skill of catalog.starterSkills()) {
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
    return scoreByFuzzyQuery(entries, q, entry => [entry.label, entry.ref.name]).map(
      entry => entry.item,
    );
  });

  const orderedStarterPickerEntries = computed<StarterPickerEntry[]>(() => {
    const entries = starterPickerEntries();
    return STARTER_PICKER_SECTIONS.flatMap(section =>
      entries.filter(entry => entry.section === section.key),
    );
  });

  const starterEntryIndexByKey = computed(() => {
    const items = orderedStarterPickerEntries();
    const map = new Map<string, number>();
    for (let i = 0; i < items.length; i++) map.set(items[i]!.key, i);
    return map;
  });

  const draftInputFocused = signal(false);
  if (props?.registerStarPromptBlocker) {
    cleanup(props.registerStarPromptBlocker(() =>
      (draftInputFocused() && !!newSessionDraft.text().trim()) ||
      pickers.open() !== null || pickers.projectOpen() || pickers.branchOpen() || pickers.starterOpen(),
    ));
  }
  const projectRowRefs = new Map<string, ViewRef>();
  const branchRowRefs = new Map<number, ViewRef>();
  const starterRowRefs = new Map<string, ViewRef>();

  const confirmActiveProject = () => {
    const items = filteredProjects();
    const idx = pickers.projectActiveIndex();
    if (idx >= 0 && idx < items.length) {
      selectDraftOption(items[idx]!);
    } else {
      setPickers('projectOpen', false);
      desktopState.addProjectDialogOpen.set(true);
    }
  };

  const confirmActiveBranch = () => {
    const items = selectableBranchActions();
    const picked = items[pickers.branchActiveIndex()] ?? items[0];
    if (picked?.kind === 'worktree') {
      selectWorktreeDirectory(picked.entry);
    } else if (picked?.kind === 'branch') {
      selectBranch(picked.label);
    }
  };

  const confirmActiveStarter = () => {
    const items = orderedStarterPickerEntries();
    const picked = items[pickers.starterActiveIndex()] ?? items[0];
    if (picked) void togglePinnedStarter(picked);
  };

  // Project picker keyboard navigation via `keymap.bind` (NSH macOS `<Input>` ignores `captureKeys`/`onKeyDown`).
  effect(() => {
    if (!pickers.projectOpen()) return;
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(
      keymap.bind(
        {
          up: () => {
            const total = filteredProjects().length + 1;
            if (total > 0) setPickers('projectActiveIndex', (pickers.projectActiveIndex() - 1 + total) % total);
          },
          down: () => {
            const total = filteredProjects().length + 1;
            if (total > 0) setPickers('projectActiveIndex', (pickers.projectActiveIndex() + 1) % total);
          },
        },
        { when: 'always', repeat: true, overFocused: true },
      ),
    );
    cleanup(
      keymap.bind(
        {
          enter: confirmActiveProject,
          escape: () => setPickers('projectOpen', false),
        },
        { when: 'always', overFocused: true },
      ),
    );
  });

  effect(() => {
    if (!pickers.projectOpen() || pickers.projectSearch().trim().length > 0 || git.isGitRepo() === false) return;
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(keymap.bind('right', () => openBranchPicker(), { when: 'always', overFocused: true }));
  });

  effect(() => {
    if (!pickers.projectOpen()) return;
    const idx = pickers.projectActiveIndex();
    const proj = filteredProjects()[idx];
    if (!proj) return;
    untracked(() => {
      projectRowRefs.get(proj.key)?.reveal({ vertical: 'nearest', animated: false });
    });
  });

  // Branch picker keyboard navigation via `keymap.bind`.
  effect(() => {
    if (!pickers.branchOpen() || !!git.pendingBranch() || git.creatingBranch() || git.creatingWorktree()) return;
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(
      keymap.bind(
        {
          up: () => {
            const items = selectableBranchActions();
            if (items.length > 0) {
              setPickers('branchActiveIndex', (pickers.branchActiveIndex() - 1 + items.length) % items.length);
            }
          },
          down: () => {
            const items = selectableBranchActions();
            if (items.length > 0) {
              setPickers('branchActiveIndex', (pickers.branchActiveIndex() + 1) % items.length);
            }
          },
        },
        { when: 'always', repeat: true, overFocused: true },
      ),
    );
    cleanup(
      keymap.bind(
        {
          enter: confirmActiveBranch,
          escape: () => setPickers('branchOpen', false),
        },
        { when: 'always', overFocused: true },
      ),
    );
  });

  effect(() => {
    if (!desktopWindowAcceptsKeys()) return;
    if (
      !pickers.branchOpen() ||
      !!git.pendingBranch() ||
      git.creatingBranch() ||
      git.creatingWorktree() ||
      pickers.branchSearch().trim().length > 0
    ) {
      return;
    }
    cleanup(keymap.bind('left', () => openProjectPicker(), { when: 'always', overFocused: true }));
  });

  effect(() => {
    if (!pickers.branchOpen() || !!git.pendingBranch()) return;
    const idx = pickers.branchActiveIndex();
    untracked(() => {
      branchRowRefs.get(idx)?.reveal({ vertical: 'nearest', animated: false });
    });
  });

  // Starter picker keyboard navigation via `keymap.bind`.
  effect(() => {
    const count = orderedStarterPickerEntries().length;
    untracked(() => {
      if (count === 0) setPickers('starterActiveIndex', 0);
      else if (pickers.starterActiveIndex() >= count) setPickers('starterActiveIndex', count - 1);
    });
  });

  effect(() => {
    if (!pickers.starterOpen()) return;
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(
      keymap.bind(
        {
          up: () => {
            const count = orderedStarterPickerEntries().length;
            if (count > 0) setPickers('starterActiveIndex', (pickers.starterActiveIndex() - 1 + count) % count);
          },
          down: () => {
            const count = orderedStarterPickerEntries().length;
            if (count > 0) setPickers('starterActiveIndex', (pickers.starterActiveIndex() + 1) % count);
          },
        },
        { when: 'always', repeat: true, overFocused: true },
      ),
    );
    cleanup(
      keymap.bind(
        {
          enter: confirmActiveStarter,
          escape: () => setPickers('starterOpen', false),
        },
        { when: 'always', overFocused: true },
      ),
    );
  });

  effect(() => {
    if (!pickers.starterOpen()) return;
    const entry = orderedStarterPickerEntries()[pickers.starterActiveIndex()];
    if (!entry) return;
    untracked(() => {
      starterRowRefs.get(entry.key)?.reveal({ vertical: 'nearest', animated: false });
    });
  });

  const composerCommands = signal<{ directory: string; rows: Row[] }>({ directory: '', rows: [] });
  const composer = createDesktopComposerController({
    keymapScope: miniChat ? 'window' : undefined,
    trackFocus: true,
    focusedComposerHasSelection: desktopLeaderKey.focusedComposerHasSelection,
    keyboardActive: () =>
      alive() &&
      isDraftActive() &&
      desktopWindowAcceptsKeys() &&
      !draft.submitting() &&
      !dictation.active() &&
      pickers.open() === null &&
      !pickers.projectOpen() &&
      !pickers.branchOpen() &&
      !pickers.starterOpen() &&
      (miniChat || !desktopHasOpenModal()),
    scope: newSessionDraft.referenceScope,
    owner: () => lane.lane(),
    draft: newSessionDraft.text,
    draftRevision: newSessionDraft.draftRevision,
    references: newSessionDraft.references,
    referenceDocument: newSessionDraft.referenceDocument,
    attachments: newSessionDraft.attachments,
    commands: () => (composerCommands().directory === directory() ? composerCommands().rows : []),
    commandContext: () => ({ hasSession: false, hasMessages: false, hasNewDraft: true }),
    loadCommands: async () => {
      const currentLane = untracked(lane.lane);
      const dir = untracked(directory);
      if (!currentLane?.current() || !dir) return;
      const rows = list(
        unwrap(await currentLane.request(`/api/command?location%5Bdirectory%5D=${encodeURIComponent(dir)}`)),
      );
      if (alive() && currentLane.current()) composerCommands.set({ directory: dir, rows });
    },
    request: path => {
      const currentLane = untracked(lane.lane);
      if (!currentLane?.current()) return Promise.reject(new Error('inactive'));
      return currentLane.request(path);
    },
    localSessions: () =>
      untracked(remoteDraft)
        ? []
        : localSessionReferenceCandidates(untracked(app.sessions), untracked(app.projects)),
    setDraftText: newSessionDraft.setText,
    setReferenceDocument: newSessionDraft.setReferenceDocument,
    insertReference: newSessionDraft.insertReference,
    editAttachmentCitations: newSessionDraft.editAttachmentCitations,
    applyDocumentSnapshot: next => {
      draftSelectedRange.set(undefined);
      return newSessionDraft.applyPastedContent(next);
    },
    draftReady: () => newSessionDraft.status() !== 'loading',
    historyPaused: () => draft.submitting() || launchTransitionActive(),
    sessions: () => (untracked(remoteDraft) ? [] : untracked(app.sessions)),
    send: async sendOpts => submitPrompt(undefined, sendOpts),
    onModEnter: () => { void submitPrompt(); },
    inputRef: () => draftInputRef,
    onCycleThinkingVariant: () => { cycleThinkingVariant(); },
    thinkingVariantCombos: () =>
      getEffectiveDesktopShortcutCombos('cycle_thinking_variant', desktopShortcutOverrides())
        .map(shortcutComboToNshKeystroke)
        .filter((k): k is string => Boolean(k)),
    actions: {
      new: () => { focusDraftInputNow(); },
      model: () => openPicker('model'),
    },
    onToast: (msg, kind) => showActionToast(msg, kind ?? 'info'),
  });

  // New-session composer `Tab` / `Shift+Tab` agent cycle; the composer controller owns `Mod+Enter`.
  effect(() => {
    if (!desktopWindowAcceptsKeys()) return;
    if (
      composer.activePopup() !== null ||
      !draftInputFocused() ||
      draft.submitting() ||
      dictation.active() ||
      pickers.open() !== null ||
      pickers.projectOpen() ||
      pickers.branchOpen() ||
      pickers.starterOpen() ||
      (!miniChat && desktopHasOpenModal())
    ) {
      return;
    }
    cleanup(
      keymap.bind(
        {
          tab: () => cycleAgent(1),
          'shift+tab': () => cycleAgent(-1),
        },
        { when: 'always', overFocused: true },
      ),
    );
  });

  // Preserve composer focus on Escape when no popup/picker/modal is open
  // (preventing NSH macOS `<Input>` cancelOperation from blurring the field).
  effect(() => {
    if (typeof keymap?.bind !== 'function') return;
    if (!desktopWindowAcceptsKeys()) return;
    const effectiveWinId = props?.windowId ?? ownerWindow.windowId;
    if (
      !alive() ||
      !isDraftActive() ||
      !draftInputFocused() ||
      draft.submitting() ||
      dictation.active() ||
      composer.activePopup() !== null ||
      composer.isShellMode() ||
      pickers.open() !== null ||
      pickers.projectOpen() ||
      pickers.branchOpen() ||
      pickers.starterOpen() ||
      desktopShortcutCaptureActive() ||
      hasNativeConfirmation(effectiveWinId) ||
      hasDesktopEscapeBlocker(effectiveWinId) ||
      (!miniChat &&
        (desktopHasOpenModal() ||
          desktopState.sessionSwitcherOpen() ||
          desktopState.servicesMenuOpen() ||
          desktopState.workStatusOverlayOpen() ||
          desktopState.promptNavigatorPanelOpen() ||
          desktopState.setupTourOpen() ||
          desktopLeaderKey.pending() ||
          isDesktopTerminalFocused(effectiveWinId) ||
          !ownerWindow.windowFocused()))
    ) {
      return;
    }
    const isSecondaryOrMini = miniChat || effectiveWinId !== 'main';
    cleanup(
      keymap.bind(
        'escape',
        () => {},
        isSecondaryOrMini
          ? { when: 'always', overFocused: true, scope: 'window' }
          : { when: 'always', overFocused: true },
      ),
    );
  });

  async function togglePinnedStarter(entry: StarterPickerEntry) {
    const currentLane = untracked(lane.lane);
    if (catalog.savingStarters() || !currentLane?.current()) return;
    const previous = catalog.starterRefs();
    const exists = previous.some(ref => starterKey(ref) === entry.key);
    const next = exists
      ? previous.filter(ref => starterKey(ref) !== entry.key)
      : [...previous, entry.ref];
    setCatalog({ starterRefs: next, savingStarters: true });
    try {
      const result = record(await currentLane.request('/api/config/settings', 'PUT', { draftStarters: next }));
      if (!alive() || !currentLane.current()) return;
      if (result.ok === false || result.success === false) {
        throw new Error('save-failed');
      }
    } catch {
      if (alive() && currentLane.current()) {
        setCatalog('starterRefs', previous);
        showActionToast(t('common.unavailable'), 'error');
      }
    } finally {
      if (alive()) setCatalog('savingStarters', false);
    }
  }

  function refreshStarterCatalog() {
    const dir = directory();
    const currentLane = untracked(lane.lane);
    if (!currentLane?.current()) return;
    void Promise.allSettled([
      currentLane.request(`/api/command${dir ? `?${query(dir)}` : ''}`),
      currentLane.request(`/api/config/skills?summary=true${dir ? `&${query(dir)}` : ''}`),
    ]).then(([commandsRes, skillsRes]) => {
      if (!alive() || !currentLane.current()) return;
      const patch: Partial<ReturnType<typeof setCatalog.peek>> = {};
      if (commandsRes.status === 'fulfilled') patch.starterCommands = extractCommandRows(commandsRes.value);
      if (skillsRes.status === 'fulfilled') {
        const skills = extractSkillRows(skillsRes.value);
        if (skills) patch.starterSkills = skills;
      }
      if (Object.keys(patch).length > 0) setCatalog(patch);
    });
  }

  const displayedDraftText = () => (launchTransitionActive() ? '' : newSessionDraft.text());
  const holdingSubmittedMedia = () => launchTransitionActive() && submittedDraftHold() !== null;
  const displayedDraftAttachments = () => (launchTransitionActive() && !holdingSubmittedMedia() ? [] : newSessionDraft.attachments());
  const displayedDraftQuotes = () => (launchTransitionActive() && !holdingSubmittedMedia() ? [] : draftQuotes());
  const submittedComposerText = () =>
    previewFlight.composerSnapshot(displayedDraftText(), launchTransitionActive(), submittedDraftHold());
  const canSend = () => !dictation.active() && hasComposerContent() && !draft.submitting();
  const sendHovered = signal(false);
  const sendWake = createMotion();
  let wasSendReady = false;
  effect(() => {
    const ready = canSend();
    if (!ready) sendHovered.set(false);
    const woke = ready && !wasSendReady;
    wasSendReady = ready;
    if (!woke || reduceMotion()) return;
    void sendWake.play(
      {
        keyframes: [
          { scale: 0.84 },
          { scale: 1.09, offset: 0.55 },
          { scale: 1 },
        ],
      },
      { duration: 260, easing: 'easeOut' },
    );
  });
  cleanup(() => sendWake.stop());

  const emptySendFill = () =>
    p().dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.10)';

  const composerScrimBackground = () => {
    const bg = desktopStageOpaqueColor();
    if (hasMacGlass()) {
      if (!p().dark) {
        return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.22)} 14%, ${desktopColorWithAlpha(bg, 0.62)} 76%, ${desktopColorWithAlpha(bg, 0.96)} 100%)`;
      }
      return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.28)} 14%, ${desktopColorWithAlpha(bg, 0.64)} 78%, ${desktopColorWithAlpha(bg, 0.94)} 100%)`;
    }
    return `linear-gradient(to bottom, ${desktopColorWithAlpha(bg, 0)} 0%, ${desktopColorWithAlpha(bg, 0.65)} 14%, ${desktopColorWithAlpha(bg, 0.94)} 36%, ${desktopColorWithAlpha(bg, 0.98)} 100%)`;
  };

  return (
    <View
      ref={r => {
        welcomeRootRef = r;
        previewFlight.transcriptRef(r);
      }}
      onLayout={({ bounds }) => {
        if (bounds.size.width > 0 && Math.abs(bounds.size.width - untracked(welcomePaneWidth)) > 1) {
          welcomePaneWidth.set(bounds.size.width);
        }
        refreshIdleComposerRect();
      }}
      testID="desktop-new-session-welcome"
      style={{
        flex: 1,
        position: 'relative',
        backgroundColor: 'transparent',
      }}
    >
      <ChatAmbientBackdrop
        variant="welcome"
        active={isDraftActive}
        rotateActive={isDraftActive}
        loading={launchTransitionActive}
        modelHint={() => {
          const m = draft.selection().model;
          return m ? { modelID: m.id, providerID: m.providerID } : undefined;
        }}
        onSceneChange={id => {
          activeBackdropId = id;
        }}
      />
      <If when={!miniChat}>
        <DesktopChromeSlot
          slot="workspace.backdrop"
          active={isDraftActive}
          containerStyle={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none' }}
        />
      </If>
      <If when={launchTransitionActive()}>
        <View
          accessible={false}
          accessibilityElementsHidden
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: 140,
            pointerEvents: 'none',
            zIndex: 0,
            backgroundImage: composerScrimBackground(),
            ...composerScrimMotion.style,
          }}
        />
      </If>

      <View
        style={{
          flex: 1,
          position: 'relative',
          zIndex: 1,
          backgroundColor: 'transparent',
          alignItems: 'center',
          justifyContent: 'center',
          paddingRight: launchTransitionActive() ? sendPreviewLayout().rightReserve : 0,
          paddingTop: DESKTOP_GEOMETRY.headerHeight + (miniChat ? 8 : 0),
          paddingBottom: miniChat ? 16 : 56,
        }}
      >
        <View
          style={{
            width: '100%',
            maxWidth: welcomeLayout().maxWidth,
            paddingHorizontal: welcomeLayout().paddingInline,
            ...entranceMotion.style,
          }}
        >
          <View
            accessibilityElementsHidden={launchTransitionActive()}
            style={{
              ...(launchTransitionActive() ? welcomeTopChromeMotion.style : {}),
              pointerEvents: launchTransitionActive() ? 'none' : 'auto',
            }}
          >
            <If when={!miniChat}>
              <View style={{ position: 'absolute', top: -102, width: '100%', alignItems: 'center', pointerEvents: 'box-none' }}>
                <WelcomeHeroArtwork active={isDraftActive} rotateActive={isDraftActive} />
              </View>
            </If>
            <Text
              style={{
                fontSize: miniChat ? 20 : 30,
                fontWeight: '400',
                color: p().foreground,
                textAlign: 'center',
                marginBottom: miniChat ? 16 : 24,
              }}
            >
              {headingText()}
            </Text>

            {/* Top-left context row above composer: Project + Git Branch (1:1 with Electron) */}
            <View
              ref={r => {
                draftChipRowRef = r;
              }}
              style={{
                flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            paddingHorizontal: 2,
            marginBottom: 6,
          }}
        >
          <If
            when={hasDraftTarget()}
            else={() => (
              <Button
                testID="desktop-draft-project-chip"
                style={{
                  height: 24,
                  paddingHorizontal: 8,
                  borderRadius: 8,
                  borderWidth: 0,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  backgroundColor: 'transparent',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onMouseEnter={() => setPickers('projectHovered', true)}
                onMouseLeave={() => setPickers('projectHovered', false)}
                onPress={() => desktopState.addProjectDialogOpen.set(true)}
              >
                <Icon
                  name="folder-add"
                  size={14}
                  color={pickers.projectHovered() ? p().foreground : p().mutedForeground}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '500',
                    color: pickers.projectHovered() ? p().foreground : p().mutedForeground,
                  }}
                >
                  {t('chat.chatInput.draftPicker.newProject')}
                </Text>
              </Button>
            )}
          >
            <Popover
              open={pickers.projectOpen()}
              placement="bottom"
              align="start"
              offset={6}
              margin={12}
              closeOnEscape
              closeOnPressOutside
              onOpenChange={e => {
                if (e.open) {
                  loadRemoteProjectOptions();
                  const curIdx = untracked(filteredProjects).findIndex(isDraftOptionSelected);
                  setPickers({
                    projectOpen: true,
                    branchOpen: false,
                    projectSearch: '',
                    projectActiveIndex: curIdx >= 0 ? curIdx : 0,
                  });
                } else {
                  setPickers('projectOpen', false);
                }
              }}
              popupStyle={popoverPopupStyle({ radius: 14, width: 320, maxHeight: 380, origin: 'top left' })}
              popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
              popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
              trigger={
                <View
                  testID="desktop-draft-project-chip"
                  role="button"
                  accessibilityLabel={t('chat.chatInput.draftPicker.projectTitle')}
                  style={draftChipTriggerStyle(
                    projectChipExpanded(),
                    pickers.projectOpen(),
                  )}
                  hoverStyle={{ backgroundColor: p().hover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onMouseEnter={() => setPickers('projectHovered', true)}
                  onMouseLeave={() => setPickers('projectHovered', false)}
                >
                  <If
                    when={!!selectedProject() || !!remoteDraft()}
                    else={() => (
                      <Icon
                        name={remoteDraft() ? 'computer' : 'folder'}
                        size={14}
                        color={
                          pickers.projectHovered() || pickers.projectOpen()
                            ? p().foreground
                            : p().mutedForeground
                        }
                      />
                    )}
                  >
                    <NativeProjectIcon
                      project={
                        remoteDraft()
                          ? isSwarmRemoteTarget(remoteDraft()!.remote)
                            ? remoteDraft()!.project
                            : { ...remoteDraft()!.project, remote: remoteDraft()!.remote }
                          : selectedProject()!
                      }
                      active={true}
                      size={14}
                      fallback={
                        <Icon
                          name={configuredProjectIcon((remoteDraft()?.project ?? selectedProject())?.icon) ?? 'folder'}
                          size={14}
                          color={
                            pickers.projectHovered() || pickers.projectOpen()
                              ? p().foreground
                              : p().mutedForeground
                          }
                        />
                      }
                    />
                  </If>
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '500',
                      color:
                        pickers.projectHovered() || pickers.projectOpen()
                          ? p().foreground
                          : p().dark
                            ? 'rgba(222, 222, 222, 0.80)'
                            : 'rgba(33, 33, 33, 0.80)',
                      maxWidth: miniChat ? 140 : 240,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {draftProjectLabel()}
                  </Text>
                  <If when={remoteDraft()}>
                    {remote => (
                      <Text
                        testID="desktop-draft-remote-host"
                        style={{
                          fontSize: 11,
                          color: p().mutedForeground,
                          maxWidth: miniChat ? 90 : 140,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {compactRemoteHostName(remote().hostLabel, true)}
                      </Text>
                    )}
                  </If>
                  <View style={draftChipChevronStyle(projectChipExpanded())}>
                    <Icon name="arrow-down-s" size={13} color={p().mutedForeground} />
                  </View>
                </View>
              }
            >
              <View
                testID="desktop-draft-project-popover"
                style={{ width: '100%', flexDirection: 'column' }}
              >
                <View style={{ padding: 8 }}>
                  <PopoverSearchBar
                    testID="desktop-draft-project-search"
                    value={pickers.projectSearch}
                    onChange={value => setPickers({ projectSearch: value, projectActiveIndex: 0 })}
                    onSubmit={confirmActiveProject}
                    placeholder={t('chat.chatInput.draftPicker.searchProjects')}
                  />
                </View>
                <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
                <Scroll style={{ maxHeight: 240 }}>
                  <View style={{ flexDirection: 'column', padding: 6, gap: 2 }}>
                    <Each of={filteredProjects()} key={option => option.key}>
                      {(option, idx) => {
                        const proj = () => option().project;
                        const isSelected = () => isDraftOptionSelected(option());
                        const isFocused = () => pickers.projectActiveIndex() === idx();
                        return (
                          <Button
                            ref={node => {
                              const id = option().key;
                              if (node) projectRowRefs.set(id, node);
                              else projectRowRefs.delete(id);
                            }}
                            testID={`desktop-draft-project-item-${option().key}`}
                            style={{
                              paddingHorizontal: 8,
                              paddingVertical: 6,
                              borderRadius: 8,
                              borderWidth: 0,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                              backgroundColor: isFocused()
                                ? desktopGlassActiveFill()
                                : isSelected()
                                  ? desktopGlassHoverFill()
                                  : 'transparent',
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                            onMouseEnter={() => setPickers('projectActiveIndex', idx())}
                            onPress={() => selectDraftOption(option())}
                          >
                            <NativeProjectIcon
                              project={{ ...proj(), remote: option().remote?.remote }}
                              active={pickers.projectOpen()}
                              size={14}
                              fallback={<Icon name={configuredProjectIcon(proj().icon) ?? 'folder'} size={14} color={p().mutedForeground} />}
                            />
                            <View style={{ flex: 1, minWidth: 0, flexDirection: 'column', gap: 1 }}>
                              <Text
                                style={{
                                  fontSize: 12.5,
                                  fontWeight: isSelected() ? '500' : '400',
                                  color: p().foreground,
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {proj().name}
                              </Text>
                              {(() => {
                                const shortPath = formatDisplayProjectPath(proj().path);
                                const subtitle = option().remote
                                  ? [compactRemoteHostName(option().remote!.hostLabel, true), shortPath].filter(Boolean).join(' · ')
                                  : shortPath;
                                return subtitle ? (
                                  <Text
                                    style={{
                                      fontSize: 10.5,
                                      color: p().mutedForeground,
                                      numberOfLines: 1,
                                      textOverflow: 'ellipsis',
                                    }}
                                  >
                                    {subtitle}
                                  </Text>
                                ) : null;
                              })()}
                            </View>
                            <If when={isSelected()}>
                              <Icon name="check" size={13} color={p().primary} />
                            </If>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </Scroll>
                <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
                <View style={{ padding: 6 }}>
                  <Button
                    testID="desktop-draft-project-new"
                    style={{
                      width: '100%',
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      borderRadius: 8,
                      borderWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      backgroundColor:
                        pickers.projectActiveIndex() === filteredProjects().length
                          ? desktopGlassActiveFill()
                          : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onMouseEnter={() => setPickers('projectActiveIndex', filteredProjects().length)}
                    onPress={() => {
                      setPickers('projectOpen', false);
                      desktopState.addProjectDialogOpen.set(true);
                    }}
                  >
                    <Icon name="folder-add" size={14} color={p().mutedForeground} />
                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                      {t('chat.chatInput.draftPicker.newProject')}
                    </Text>
                  </Button>
                </View>
                <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
                <PopoverFooterHints
                  extraToken="→"
                  extraLabel={() => t('chat.leaderKey.action.branch')}
                  showExtra={() => git.isGitRepo() !== false}
                />
              </View>
            </Popover>
          </If>

          <If
            when={
              hasDraftTarget() &&
              (git.isGitRepo() !== false || git.loading() || !!displayBranch() || git.branches().length > 0)
            }
          >
            <Popover
              open={pickers.branchOpen()}
              placement="bottom"
              align="start"
              offset={6}
              margin={12}
              closeOnEscape
              closeOnPressOutside
              onOpenChange={e => {
                if (!e.open && git.checkingOut()) return;
                if (e.open) {
                  setPickers({
                    branchOpen: true,
                    projectOpen: false,
                    branchSearch: '',
                    branchActiveIndex: 0,
                  });
                  setGit({
                    pendingBranch: null,
                    creatingBranch: false,
                    creatingWorktree: false,
                  });
                  hydrateGitBranches(directory(), hostScope(), projectRootDirectory(), true);
                } else {
                  setPickers('branchOpen', false);
                  setGit({
                    pendingBranch: null,
                    creatingBranch: false,
                    creatingWorktree: false,
                  });
                }
              }}
              popupStyle={popoverPopupStyle({ radius: 14, width: 320, maxHeight: 410, origin: 'top left' })}
              popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
              popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
              trigger={
                <View
                  testID="desktop-draft-branch-chip"
                  role="button"
                  accessibilityLabel={t('mobile.header.metadata.branch')}
                  style={draftChipTriggerStyle(
                    branchChipExpanded(),
                    pickers.branchOpen(),
                  )}
                  hoverStyle={{ backgroundColor: p().hover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onMouseEnter={() => setPickers('branchHovered', true)}
                  onMouseLeave={() => setPickers('branchHovered', false)}
                >
                  <Icon
                    name="git-branch"
                    size={14}
                    color={
                      pickers.branchHovered() || pickers.branchOpen()
                        ? p().foreground
                        : p().mutedForeground
                    }
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '500',
                      color: draftChipTextColor(pickers.branchHovered() || pickers.branchOpen()),
                      maxWidth: miniChat ? 130 : 220,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {displayBranch() ||
                      (git.loading() ? t('chat.chatInput.branch') : t('gitView.branch.detachedHead'))}
                  </Text>
                  <View style={draftChipChevronStyle(branchChipExpanded())}>
                    <Icon name="arrow-down-s" size={13} color={p().mutedForeground} />
                  </View>
                </View>
              }
            >
              <View
                testID="desktop-draft-branch-popover"
                style={{ width: '100%', flexDirection: 'column' }}
              >
                <If
                  when={!!git.pendingBranch()}
                  else={() => (
                    <>
                      <View style={{ padding: 8 }}>
                        <PopoverSearchBar
                          testID="desktop-draft-branch-search"
                          value={pickers.branchSearch}
                          onChange={value => setPickers({ branchSearch: value, branchActiveIndex: 0 })}
                          onSubmit={confirmActiveBranch}
                          placeholder={t('chat.chatInput.draftPicker.searchBranches')}
                        />
                      </View>
                      <GlassDivider />
                      <Scroll style={{ maxHeight: 240 }}>
                        <View style={{ flexDirection: 'column', padding: 6, gap: 2 }}>
                          <If when={selectableBranchActions().length === 0}>
                            <Text
                              style={{
                                fontSize: 12,
                                color: p().mutedForeground,
                                paddingHorizontal: 8,
                                paddingVertical: 12,
                                textAlign: 'center',
                              }}
                            >
                              {git.loading()
                                ? t('session.newWorktree.loadingBranches')
                                : t('gitView.branch.empty')}
                            </Text>
                          </If>

                          <If
                            when={hasBranchSearch()}
                            else={() => (
                              <>
                                <If when={localBranchItems().length > 0}>
                                  <PopoverSectionLabel label={t('gitView.branch.localBranches')} topPadding={4} />
                                  <Each of={localBranchItems()} key={item => item.label}>
                                    {(item, idx) => {
                                      const flatIndex = () => idx();
                                      const isCurrent = () => item().label === displayBranch();
                                      const hasWorktree = () =>
                                        !isCurrent() && worktreeByBranch().has(item().label);
                                      const isFocused = () => pickers.branchActiveIndex() === flatIndex();
                                      return (
                                        <Button
                                          ref={node => {
                                            const i = flatIndex();
                                            if (node) branchRowRefs.set(i, node);
                                            else branchRowRefs.delete(i);
                                          }}
                                          testID={`desktop-draft-branch-item-${item().label}`}
                                          disabled={git.checkingOut()}
                                          style={popoverRowStyle(
                                            isFocused()
                                              ? desktopGlassActiveFill()
                                              : isCurrent()
                                                ? desktopGlassHoverFill()
                                                : 'transparent',
                                            true,
                                          )}
                                          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                          onMouseEnter={() => setPickers('branchActiveIndex', flatIndex())}
                                          onPress={() => selectBranch(item().label)}
                                        >
                                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                                            <Icon
                                              name="git-branch"
                                              size={13}
                                              color={isCurrent() ? p().foreground : p().mutedForeground}
                                            />
                                            <Text
                                              style={{
                                                flex: 1,
                                                fontSize: 12,
                                                color: p().foreground,
                                                fontWeight: isCurrent() ? '500' : '400',
                                                numberOfLines: 1,
                                                textOverflow: 'ellipsis',
                                              }}
                                            >
                                              {item().label}
                                            </Text>
                                          </View>
                                          <If
                                            when={isCurrent()}
                                            else={
                                              <If when={hasWorktree()}>
                                                <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
                                                  {t('gitView.branch.worktreeBadge')}
                                                </Text>
                                              </If>
                                            }
                                          >
                                            <Icon name="check" size={13} color={p().primary} />
                                          </If>
                                        </Button>
                                      );
                                    }}
                                  </Each>
                                </If>

                                <If when={remoteBranchItems().length > 0}>
                                  <PopoverSectionLabel label={t('gitView.branch.remoteBranches')} />
                                  <Each of={remoteBranchItems()} key={item => item.label}>
                                    {(item, idx) => {
                                      const flatIndex = () => localBranchItems().length + idx();
                                      const isFocused = () => pickers.branchActiveIndex() === flatIndex();
                                      return (
                                        <Button
                                          ref={node => {
                                            const i = flatIndex();
                                            if (node) branchRowRefs.set(i, node);
                                            else branchRowRefs.delete(i);
                                          }}
                                          testID={`desktop-draft-branch-remote-${item().label}`}
                                          disabled={git.checkingOut()}
                                          style={popoverRowStyle(
                                            isFocused() ? desktopGlassActiveFill() : 'transparent',
                                            true,
                                          )}
                                          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                          onMouseEnter={() => setPickers('branchActiveIndex', flatIndex())}
                                          onPress={() => selectBranch(item().label)}
                                        >
                                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                                            <Icon name="git-branch" size={13} color={p().mutedForeground} />
                                            <Text
                                              style={{
                                                flex: 1,
                                                fontSize: 12,
                                                color: p().mutedForeground,
                                                numberOfLines: 1,
                                                textOverflow: 'ellipsis',
                                              }}
                                            >
                                              {item().label}
                                            </Text>
                                          </View>
                                        </Button>
                                      );
                                    }}
                                  </Each>
                                </If>
                              </>
                            )}
                          >
                            <If when={matchingBranchItems().length > 0}>
                              <PopoverSectionLabel label={t('session.newWorktree.matchingBranches')} topPadding={4} />
                              <Each of={matchingBranchItems()} key={item => `${item.source}:${item.label}`}>
                                {(item, idx) => {
                                  const flatIndex = () => idx();
                                  const isLocal = () => item().source === 'local';
                                  const isCurrent = () => isLocal() && item().label === displayBranch();
                                  const hasWorktree = () =>
                                    isLocal() && !isCurrent() && worktreeByBranch().has(item().label);
                                  const isFocused = () => pickers.branchActiveIndex() === flatIndex();
                                  return (
                                    <Button
                                      ref={node => {
                                        const i = flatIndex();
                                        if (node) branchRowRefs.set(i, node);
                                        else branchRowRefs.delete(i);
                                      }}
                                      testID={
                                        isLocal()
                                          ? `desktop-draft-branch-item-${item().label}`
                                          : `desktop-draft-branch-remote-${item().label}`
                                      }
                                      disabled={git.checkingOut()}
                                      style={popoverRowStyle(
                                        isFocused()
                                          ? desktopGlassActiveFill()
                                          : isCurrent()
                                            ? desktopGlassHoverFill()
                                            : 'transparent',
                                        true,
                                      )}
                                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                      onMouseEnter={() => setPickers('branchActiveIndex', flatIndex())}
                                      onPress={() => selectBranch(item().label)}
                                    >
                                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                                        <Icon
                                          name="git-branch"
                                          size={13}
                                          color={isCurrent() ? p().foreground : p().mutedForeground}
                                        />
                                        <Text
                                          style={{
                                            flex: 1,
                                            fontSize: 12,
                                            color: isLocal() ? p().foreground : p().mutedForeground,
                                            fontWeight: isCurrent() ? '500' : '400',
                                            numberOfLines: 1,
                                            textOverflow: 'ellipsis',
                                          }}
                                        >
                                          {item().label}
                                        </Text>
                                      </View>
                                      <If
                                        when={isCurrent()}
                                        else={
                                          <If when={hasWorktree()}>
                                            <Text style={{ fontSize: 10.5, color: p().mutedForeground }}>
                                              {t('gitView.branch.worktreeBadge')}
                                            </Text>
                                          </If>
                                        }
                                      >
                                        <Icon name="check" size={13} color={p().primary} />
                                      </If>
                                    </Button>
                                  );
                                }}
                              </Each>
                            </If>
                          </If>

                          <If when={visibleWorktrees().length > 0}>
                            <PopoverSectionLabel
                              label={t('chat.chatInput.worktrees')}
                              topPadding={
                                (hasBranchSearch()
                                  ? matchingBranchItems().length
                                  : localBranchItems().length + remoteBranchItems().length) === 0
                                  ? 4
                                  : 6
                              }
                            />
                            <Each of={visibleWorktrees()} key={wt => wt.path}>
                              {(wt, idx) => {
                                const flatIndex = () =>
                                  (hasBranchSearch()
                                    ? matchingBranchItems().length
                                    : localBranchItems().length + remoteBranchItems().length) + idx();
                                const isSelectedDir = () =>
                                  normalizePath(wt().path) === normalizePath(directory());
                                const isFocused = () => pickers.branchActiveIndex() === flatIndex();
                                return (
                                  <Button
                                    ref={node => {
                                      const i = flatIndex();
                                      if (node) branchRowRefs.set(i, node);
                                      else branchRowRefs.delete(i);
                                    }}
                                    testID={`desktop-draft-worktree-item-${wt().path}`}
                                    disabled={git.checkingOut()}
                                    style={popoverRowStyle(
                                      isFocused()
                                        ? desktopGlassActiveFill()
                                        : isSelectedDir()
                                          ? desktopGlassHoverFill()
                                          : 'transparent',
                                      true,
                                    )}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                    onMouseEnter={() => setPickers('branchActiveIndex', flatIndex())}
                                    onPress={() => selectWorktreeDirectory(wt())}
                                  >
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                                      <Icon name="folder-open" size={13} color={p().mutedForeground} />
                                      <Text
                                        style={{
                                          flex: 1,
                                          fontSize: 12,
                                          color: p().foreground,
                                          fontWeight: isSelectedDir() ? '500' : '400',
                                          numberOfLines: 1,
                                          textOverflow: 'ellipsis',
                                        }}
                                      >
                                        {wt().branch || wt().name || wt().path}
                                      </Text>
                                    </View>
                                    <If when={isSelectedDir()}>
                                      <Icon name="check" size={13} color={p().primary} />
                                    </If>
                                  </Button>
                                );
                              }}
                            </Each>
                          </If>
                        </View>
                      </Scroll>
                      <GlassDivider />
                      <View style={{ padding: 6, gap: 2 }}>
                        <If
                          when={git.creatingBranch()}
                          else={() => (
                            <If
                              when={git.creatingWorktree()}
                              else={() => (
                                <>
                                  <Button
                                    testID="desktop-draft-branch-create"
                                    disabled={git.checkingOut()}
                                    style={{ width: '100%', ...popoverRowStyle('transparent') }}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                    onPress={() => {
                                      setGit({
                                        creatingWorktree: false,
                                        newBranchName: '',
                                        creatingBranch: true,
                                      });
                                    }}
                                  >
                                    <Icon name="add" size={13} color={p().mutedForeground} />
                                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                                      {t('gitView.branch.create')}
                                    </Text>
                                  </Button>
                                  <Button
                                    testID="desktop-draft-worktree-create"
                                    disabled={git.checkingOut()}
                                    style={{ width: '100%', ...popoverRowStyle('transparent') }}
                                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                    onPress={() => {
                                      setGit({
                                        creatingBranch: false,
                                        newWorktreeName: '',
                                        creatingWorktree: true,
                                      });
                                    }}
                                  >
                                    <Icon name="git-branch" size={13} color={p().mutedForeground} />
                                    <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                                      {t('session.newWorktree.title')}
                                    </Text>
                                  </Button>
                                </>
                              )}
                            >
                              <InlineGitCreateRow
                                testID="desktop-draft-worktree-name-input"
                                value={git.newWorktreeName}
                                placeholder={t('session.newWorktree.branchNamePlaceholder')}
                                busy={git.checkingOut}
                                onChange={value => setGit('newWorktreeName', value)}
                                onSubmit={() => { void createNewWorktree(); }}
                                onCancel={() => setGit('creatingWorktree', false)}
                              />
                            </If>
                          )}
                        >
                          <InlineGitCreateRow
                            testID="desktop-draft-branch-name-input"
                            value={git.newBranchName}
                            placeholder={t('gitView.branch.newBranchPlaceholder')}
                            busy={git.checkingOut}
                            onChange={value => setGit('newBranchName', value)}
                            onSubmit={() => { void createNewBranch(); }}
                            onCancel={() => setGit('creatingBranch', false)}
                          />
                        </If>
                      </View>
                      <GlassDivider />
                      <PopoverFooterHints
                        extraToken="←"
                        extraLabel={() => t('chat.leaderKey.action.project')}
                      />
                    </>
                  )}
                >
                  {/* Level-2 inline chooser matching Electron DraftSessionBranchSelector */}
                  <View
                    testID="desktop-draft-branch-followup"
                    style={{ width: '100%', flexDirection: 'column', padding: 8, gap: 6 }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 2 }}>
                      <Button
                        testID="desktop-draft-branch-followup-back"
                        disabled={git.checkingOut()}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: 6,
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        onPress={() => setGit('pendingBranch', null)}
                      >
                        <Icon name="arrow-left" size={14} color={p().mutedForeground} />
                      </Button>
                      <Icon name="git-branch" size={13} color={p().mutedForeground} />
                      <Text
                        style={{
                          flex: 1,
                          fontSize: 12.5,
                          fontWeight: '500',
                          color: p().foreground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {git.pendingBranch() ?? ''}
                      </Text>
                    </View>
                    <GlassDivider />
                    <View style={{ flexDirection: 'column', gap: 4 }}>
                      <BranchFollowupOption
                        testID="desktop-draft-branch-checkout-here"
                        icon="arrow-left-right"
                        title={t('chat.chatInput.branchSwitch.checkoutHere')}
                        description={t('chat.chatInput.branchSwitch.checkoutHereDescription')}
                        disabled={git.checkingOut}
                        onPress={() => { void checkoutPendingBranch(); }}
                      />
                      <BranchFollowupOption
                        testID="desktop-draft-branch-create-worktree"
                        icon="git-branch"
                        title={t('chat.chatInput.branchSwitch.createWorktree')}
                        description={t('chat.chatInput.branchSwitch.createWorktreeDescription')}
                        disabled={git.checkingOut}
                        onPress={() => { void createWorktreeForPendingBranch(); }}
                      />
                    </View>
                  </View>
                </If>
              </View>
            </Popover>
          </If>
        </View>
        </View>

        <View
          style={{
            position: 'relative',
            width: '100%',
            ...(launchTransitionActive() ? composerGlideMotion.style : {}),
          }}
        >
          <DesktopLeaderKeyHint
            active={() => !miniChat && isDraftActive()}
            leader={desktopLeaderKey}
            inputFocused={composer.inputFocused}
            composing={composer.composing}
            restoreFocus={focusDraftInputNow}
            showProjectAction
            showBranchAction
          />

          <View style={{ position: 'absolute', left: 0, right: 0, bottom: '100%', zIndex: 20 }}>
            <DesktopComposerPopups controller={composer} />
          </View>

          <View
            ref={r => {
              composerCardRef = r;
              if (r) refreshIdleComposerRect();
            }}
            onLayout={refreshIdleComposerRect}
            testID="desktop-new-session-composer"
            style={{
              position: 'relative',
              ...desktopGlassComposerStyle(DESKTOP_GEOMETRY.composerRadius),
              paddingHorizontal: 16,
              paddingTop: 14,
              paddingBottom: 10,
              gap: 8,
              ...desktopComposerShellAccentStyle(composer.isShellMode()),
              ...desktopDictationRingStyle(dictation.listening()),
            }}
          >
          <DesktopChromeSlot
            slot="composer.backdrop"
            active={isDraftActive}
            containerStyle={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: DESKTOP_GEOMETRY.composerRadius, overflow: 'hidden', pointerEvents: 'none', zIndex: 0 }}
          />
          <If when={displayedDraftAttachments().length > 0}>
            <View
              ref={r => {
                draftAttachmentsRef = r;
              }}
              testID="desktop-new-session-attachments"
              style={{ width: '100%' }}
            >
              <Scroll
                horizontal
                bounces={false}
                scrollbar={false}
                scrollsToTop={false}
                style={{ width: '100%' }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Each
                    of={displayedDraftAttachments()}
                    key={att => (att.kind === 'contact' ? att.attachmentID : att.uri || att.name)}
                  >
                    {att => (
                      <NativeAttachmentCard
                        file={att()}
                        target={draftAttachmentTarget()}
                        compact
                        current={alive}
                        removeDisabled={draft.submitting()}
                        removeTestID={`new-session-remove-attachment-${att().name}`}
                        onRemove={() => removeAttachment(att())}
                      />
                    )}
                  </Each>
                </View>
              </Scroll>
            </View>
          </If>
          <If when={!composer.isShellMode()}>
            <NativeConversationQuoteChips
              quotes={displayedDraftQuotes()}
              listRef={r => { draftQuotesRef = r; }}
              disabled={draft.submitting()}
              onRemove={idx => {
                if (!draft.submitting()) desktopRemoveConversationQuote('draft', idx, quoteWindowId);
              }}
            />
          </If>
          <If when={!desktopUsesInlineChips() && !composer.isShellMode()}>
            <DesktopComposerReferenceChips
              references={launchTransitionActive() ? [] : newSessionDraft.references()}
              disabled={draft.submitting()}
              onRemove={composer.removeReference}
            />
          </If>
          <View
            testID="desktop-new-session-editor"
            ref={r => { draftInputBoxRef = r; }}
            style={{
              position: 'relative',
              minHeight: (submittedComposerText() || dictation.active()) && draftEditorHeight ? draftEditorHeight : undefined,
            }}
            onLayout={({ bounds }) => {
              if (bounds.size.height > 0 && !dictation.active() && !launchTransitionActive()) {
                draftEditorHeight = bounds.size.height;
              }
            }}
            onPressDown={dictation.onInputPressDown}
            onMouseMove={dictation.onInputMouseMove}
            onPressUp={dictation.onInputPressUp}
            onMouseUp={dictation.onInputPressUp}
            onContextMenu={dictation.onInputContextMenu}
          >
          <NativeSubmittedComposerText
            text={submittedComposerText()}
            multiline
            paddingVertical={0}
            paddingHorizontal={2}
            justifyContent="flex-start"
            textStyle={{ fontSize: 14, lineHeight: 22, color: p().foreground }}
          />
          <NativeComposerInlineChips
            ownerID="desktop-new-session-editor"
            inputID="desktop-new-session-input"
            textLength={displayedDraftText().length}
            text={displayedDraftText()}
            attachments={composer.isShellMode() ? undefined : displayedDraftAttachments()}
            references={composer.isShellMode() || launchTransitionActive() ? [] : newSessionDraft.references()}
            active={alive() && isDraftActive() && !draft.submitting() && !launchTransitionActive() && !composer.isShellMode()}
            foreground={p().foreground}
          />
          <Input
            ref={r => {
              draftInputRef = r;
              draftInputReady.set(Boolean(r));
            }}
            testID="desktop-new-session-input"
            autoCorrect={!composer.isShellMode()}
            autoFocus
            multiline
            scrollbar={false}
            submitBehavior="submit"
            caret={!dictation.active()}
            disabled={draft.submitting()}
            value={displayedDraftText()}
            selectedRange={dictation.selectedRange() ?? draftSelectedRange() ?? composer.selectedRange()}
            onFocus={() => {
              draftInputFocused.set(true);
              composer.handleFocus();
            }}
            onBlur={() => {
              draftComposing = false;
              draftInputFocused.set(false);
              composer.handleBlur();
            }}
            onCompositionChange={e => {
              draftComposing = e.composing;
              composer.handleCompositionChange(e);
            }}
            onKeyPress={e => {
              dictation.cancelPendingInputHold();
              const mods = (e as { modifiers?: { platform?: boolean; control?: boolean; alt?: boolean } }).modifiers;
              const k = e.key?.toLowerCase();
              const sel = draftSelection;
              if ((mods?.platform || mods?.control) && !mods?.alt && (k === 'c' || k === 'x') && !composer.isShellMode() && sel && sel.end > sel.start) {
                stashComposerCopy(untracked(newSessionDraft.text), untracked(newSessionDraft.references), untracked(newSessionDraft.attachments), sel);
              }
              composer.handleKeyPress(e);
            }}
            onChange={e => {
              dictation.cancelPendingInputHold();
              draftSelectedRange.set(undefined);
              composer.handleChange(e.value);
            }}
            pasteBehavior="report"
            pasteMaxSize={DESKTOP_PASTE_MAX_BYTES}
            onPaste={e => { void handlePasteAttachment(e); }}
            onSelectionChange={e => {
              draftSelectionNonEmpty = e.start !== e.end;
              draftSelection = { start: e.start, end: e.end };
              draftSelectedRange.set(undefined);
              composer.handleSelectionChange(e);
            }}
            onCaretMove={dictation.onCaretMove}
            onSubmit={() => {
              if (dictation.active()) {
                void dictation.finish({ restoreFocus: true });
                return;
              }
              if (composer.activePopup() !== null) composer.handleInputSubmit();
              else void submitPrompt();
            }}
            placeholder={
              submittedComposerText()
                ? ''
                : composer.isShellMode()
                  ? composer.placeholder()
                  : desktopVoiceInputPlaceholder(asrSupported(), dictation.listening(), {
                      heldMode: dictation.heldMode(),
                      heldEditMode: dictation.heldEditMode(),
                      autoSend: dictation.supportsAutoSend,
                    })
            }
            style={{
              minHeight: 44,
              maxHeight: 192,
              fontSize: 14,
              lineHeight: 22,
              ...(composer.isShellMode() ? { fontFamily: 'monospace' } : {}),
              color: p().foreground,
              placeholderColor: p().mutedForeground,
              paddingHorizontal: 2,
            }}
          />
          <DesktopDictationCaret dictation={dictation} paddingLeft={2} paddingTop={0} lineHeight={22} />
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 2 }}>
            {/* Left rail: paperclip attach + voice dictation mic (matching Electron ChatInput left rail) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: DESKTOP_COMPOSER_LEFT_GAP }}>
              <DesktopComposerAttachButton
                testID="desktop-new-session-attach"
                disabled={draft.submitting() || composer.isShellMode()}
                dimmed={dictation.active()}
                onPress={() => { void handlePickAttachment(); }}
              />
              <If when={asrSupported()}>
                <DesktopDictationButton
                  testID="desktop-new-session-dictation"
                  dictation={dictation}
                  disabled={draft.submitting()}
                />
              </If>
              <DesktopComposerShellIndicator
                testID="desktop-new-session-shell-indicator"
                controller={composer}
                dimmed={dictation.active()}
              />
            </View>

            {/* Right rail: Agent selector, Model selector + Circular Send button (matching Electron ChatInput) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>
              <Popover
                open={pickers.open() === 'agent'}
                placement="top"
                align="end"
                offset={6}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                onOpenChange={e => {
                  if (draft.submitting()) return;
                  if (e.open) openPicker('agent');
                  else closePicker(e.reason !== 'pressOutside' && e.reason !== 'backdropPress');
                }}
                onClose={handlePickerClosed}
                popupStyle={popoverPopupStyle({ radius: 16, width: 300, maxWidth: '90%', maxHeight: 340, origin: 'bottom right' })}
                popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
                popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
                trigger={
                  <View
                    testID="desktop-new-session-agent-button"
                    role="button"
                    accessibilityLabel={t('chat.modelControls.selectAgent')}
                    disabled={draft.submitting()}
                    style={{
                      minWidth: 28,
                      height: 28,
                      paddingHorizontal: 4,
                      borderRadius: 7,
                      borderWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      backgroundColor: pickers.open() === 'agent' ? p().selection : 'transparent',
                      opacity: dictation.active() ? 0.4 : 1,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  >
                    <NativeAgentAvatar name={activeAgent()} size={20} />
                    <NativeAgentCycleLabel
                      testID="desktop-new-session-agent-cycle-label"
                      agent={activeAgent()}
                      label={getAgentDisplayName([], activeAgent()) ?? ''}
                      visible={agentLabelTimer.active()}
                    />
                  </View>
                }
              >
                <View testID="desktop-new-session-agent-popover" style={{ width: '100%', flexDirection: 'column' }}>
                  <If when={pickers.open() === 'agent'}>
                    <ChatModels
                      draft={draftPickerAdapter()}
                      active={() => pickers.open() === 'agent'}
                      initialTab="agent"
                      embedded
                      onCycleAgent={cycleAgent}
                      onDone={() => closePicker(true)}
                    />
                  </If>
                </View>
              </Popover>

              <Popover
                open={pickers.open() === 'model'}
                placement="top"
                align="end"
                offset={6}
                margin={12}
                closeOnEscape
                closeOnPressOutside
                onOpenChange={e => {
                  if (draft.submitting()) return;
                  if (e.open) openPicker('model');
                  else closePicker(e.reason !== 'pressOutside' && e.reason !== 'backdropPress');
                }}
                onClose={handlePickerClosed}
                popupStyle={popoverPopupStyle({ radius: 18, width: 388, maxWidth: '90%', height: 390, origin: 'bottom right' })}
                popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
                popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
                trigger={
                  <View
                    testID="desktop-new-session-model-button"
                    role="button"
                    accessibilityLabel={t('chat.modelControls.selectModel')}
                    disabled={draft.submitting()}
                    style={{
                      height: 28,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      borderWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      backgroundColor: pickers.open() === 'model' ? p().selection : 'transparent',
                      opacity: dictation.active() ? 0.4 : 1,
                      flexShrink: 1,
                      minWidth: 0,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  >
                    <If when={!!draft.selection().model}>
                      <NativeModelLogo
                        modelID={draft.selection().model?.id}
                        providerID={draft.selection().model?.providerID}
                        size={16}
                      />
                    </If>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 1, minWidth: 0 }}>
                      <Text
                        style={{
                          fontSize: 14,
                          fontWeight: '500',
                          color: draft.selection().model ? p().foreground : p().mutedForeground,
                          maxWidth: miniChat ? 130 : 220,
                          flexShrink: 1,
                          minWidth: 0,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {selectedModelLabel()}
                      </Text>
                      <If when={!!compactVariantLabel(draft.selection().model?.variant)}>
                        <Text
                          testID="desktop-new-session-model-variant"
                          style={{ fontSize: 14, fontWeight: '400', color: p().mutedForeground, flexShrink: 0 }}
                        >
                          {compactVariantLabel(draft.selection().model?.variant)}
                        </Text>
                      </If>
                    </View>
                  </View>
                }
              >
                <View testID="desktop-new-session-model-picker-modal" style={{ flex: 1, flexDirection: 'column' }}>
                  <If when={pickers.open() === 'model'}>
                    <ChatModels
                      draft={draftPickerAdapter()}
                      active={() => pickers.open() === 'model'}
                      initialTab="model"
                      embedded
                      onCycleAgent={cycleAgent}
                      onDone={() => closePicker(true)}
                    />
                  </If>
                </View>
              </Popover>

              <View style={{ ...sendWake.style, width: 28, height: 28, flexShrink: 0, opacity: dictation.active() ? 0.4 : 1 }}>
                <Button
                  testID="desktop-new-session-send-button"
                  accessibilityLabel={
                    draft.submitting()
                      ? t('chat.chatInput.actions.sendingMessageAria')
                      : t('chat.chatInput.actions.sendMessageAria')
                  }
                  disabled={!canSend()}
                  onMouseEnter={() => { if (canSend()) sendHovered.set(true); }}
                  onMouseLeave={() => sendHovered.set(false)}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 14,
                    backgroundColor:
                      canSend() || draft.submitting() ? p().foreground : emptySendFill(),
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...desktopSpringTransition(),
                  }}
                  hoverStyle={canSend() ? desktopSendButtonHoverStyle() : undefined}
                  activeStyle={canSend() ? DESKTOP_SEND_ACTIVE_STYLE : undefined}
                  onPress={() => { void submitPrompt(); }}
                >
                  <If
                    when={draft.submitting()}
                    else={
                      <View
                        style={{
                          pointerEvents: 'none',
                          transform: [{ translateY: sendHovered() && canSend() && !reduceMotion() ? -1 : 0 }],
                          ...desktopSpringTransition(),
                        }}
                      >
                        <Icon
                          name="arrow-up"
                          size={15}
                          color={canSend() ? p().background : p().mutedForeground}
                        />
                      </View>
                    }
                  >
                    <DesktopSpinner size={14} color={p().background} />
                  </If>
                </Button>
              </View>
            </View>
          </View>
        </View>
          <DesktopChromeSlot
            slot="composer.frame"
            active={isDraftActive}
            containerStyle={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 2 }}
          />
        </View>

        {/* Borderless Starter Prompts Row below composer + right-aligned '+' picker (1:1 with Electron DraftPresetChips) */}
        <View
          accessibilityElementsHidden={launchTransitionActive()}
          style={{
            ...(launchTransitionActive() ? welcomeBottomChromeMotion.style : {}),
            pointerEvents: launchTransitionActive() ? 'none' : 'auto',
          }}
        >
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
              {starter => {
                let starterButtonRef: ViewRef | null = null;
                return (
                  <Button
                    ref={node => { starterButtonRef = node; }}
                    testID={`desktop-starter-${starter().ref.name}`}
                    disabled={draft.submitting()}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 5,
                      borderRadius: 7,
                      borderWidth: 0,
                      backgroundColor: 'transparent',
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 5,
                      ...desktopSpringTransition(),
                    }}
                    hoverStyle={desktopStarterHoverStyle()}
                    activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                    onPress={() => { void submitPrompt(starter().submitText, { starterRef: starterButtonRef }); }}
                  >
                    <Icon name={starter().icon} size={13} color={p().mutedForeground} opacity={0.7} />
                    <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                      {starter().label}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>

          <Popover
            open={pickers.starterOpen()}
            placement="top"
            align="end"
            offset={6}
            margin={12}
            closeOnEscape
            closeOnPressOutside
            onOpenChange={e => {
              if (e.open) {
                setPickers({ starterOpen: true, starterSearch: '', starterActiveIndex: 0 });
                refreshStarterCatalog();
              } else {
                setPickers('starterOpen', false);
              }
            }}
            popupStyle={popoverPopupStyle({ radius: 14, width: 300, maxWidth: '90%', maxHeight: 360, origin: 'bottom right' })}
            popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
            popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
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
                  backgroundColor: pickers.starterOpen() ? p().hover : 'transparent',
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
              <PopoverSearchBar
                testID="desktop-new-session-starter-search"
                value={pickers.starterSearch}
                onChange={value => setPickers({ starterSearch: value, starterActiveIndex: 0 })}
                onSubmit={confirmActiveStarter}
                placeholder={t('chat.draftStarters.searchPlaceholder')}
              />
              <GlassDivider />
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
                            <PopoverSectionLabel
                              label={t(section().headingKey)}
                              topPadding={2}
                              fontSize={11}
                            />
                            <Each of={items()} key={entry => entry.key}>
                              {entry => {
                                const pinned = () => pinnedStarterKeys().has(entry().key);
                                const flatIndex = () => starterEntryIndexByKey().get(entry().key) ?? -1;
                                const isFocused = () => pickers.starterActiveIndex() === flatIndex();
                                return (
                                  <Button
                                    ref={node => {
                                      const key = entry().key;
                                      if (node) starterRowRefs.set(key, node);
                                      else starterRowRefs.delete(key);
                                    }}
                                    testID={`desktop-starter-pick-${entry().key}`}
                                    disabled={catalog.savingStarters()}
                                    style={popoverRowStyle(
                                      isFocused()
                                        ? desktopGlassActiveFill()
                                        : pinned()
                                          ? desktopGlassHoverFill()
                                          : 'transparent',
                                      true,
                                    )}
                                    hoverStyle={{
                                      backgroundColor: isFocused()
                                        ? desktopGlassActiveFill()
                                        : desktopGlassHoverFill(),
                                    }}
                                    onMouseEnter={() => {
                                      const i = flatIndex();
                                      if (i >= 0) setPickers('starterActiveIndex', i);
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
      </View>
      </View>

      <If when={optimisticFirstSend()}>
        {preview => (
          <View
            testID="desktop-new-session-send-preview"
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              zIndex: 5,
              pointerEvents: 'none',
              overflow: 'hidden',
              backgroundColor: 'transparent',
              alignItems: 'center',
              paddingRight: sendPreviewLayout().rightReserve,
              paddingTop: DESKTOP_CHAT_TRANSCRIPT_TOP_PADDING,
              paddingBottom: 24,
            }}
          >
            <View
              style={{
                width: '100%',
                maxWidth: sendPreviewLayout().maxWidth,
                paddingHorizontal: sendPreviewLayout().paddingInline,
                flex: 1,
                minWidth: 0,
              }}
            >
              <NativeSendFlightRow
                flight={previewFlight}
                id={preview().row.head.id}
                hasAttachments={preview().row.head.files.length > 0}
                render={() => (
                  <View
                    ref={r => { shellPreviewRowRef = r; }}
                    class="pt-2"
                    style={{ ...shellPreviewMotion.style }}
                  >
                    <NativeTranscriptBody
                      row={preview().row}
                      sendFlight={previewFlight}
                      stagedAttachmentPreview
                      userSendState="sending"
                      containerWidth={previewColumnWidth}
                      collapsibleUserMessages={deviceChatPreferences()?.collapsibleUserMessages ?? null}
                      target={draftAttachmentTarget()}
                      current={alive}
                      renderCard={() => null}
                    />
                  </View>
                )}
              />
              <View style={{ marginTop: DESKTOP_CHAT_FIRST_TURN_HEADER_GAP, ...previewStatusMotion.style }}>
                <NativeTurnHeader
                  message={preview().row.head}
                  modelName={resolveModelDisplayName(
                    preview().handoff.model?.providerID,
                    preview().handoff.model?.id,
                    catalog.models(),
                  )}
                  identityKey={preview().row.turn?.turnId}
                />
                <NativeSessionReplyStatus
                  presentation={previewStatusPresentation}
                  current={alive}
                />
              </View>
            </View>
          </View>
        )}
      </If>

      <DesktopToastHost
        testID="desktop-new-session-toast"
        message={draft.actionToast()}
        onDismiss={() => setDraft('actionToast', null)}
      />
    </View>
  );
}
