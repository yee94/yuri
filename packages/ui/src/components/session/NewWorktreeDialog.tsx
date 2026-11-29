import '@/lib/brand-storage-bootstrap';
import * as React from 'react';
import { useEvent, useEventListener, useResizeObserver } from '@reactuses/core';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command';
import { cn } from '@/lib/utils';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSelectionStore } from '@/sync/selection-store';
import * as sessionActions from '@/sync/session-actions';
import { useConfigStore } from '@/stores/useConfigStore';
import { validateWorktreeCreate, createWorktree } from '@/lib/worktrees/worktreeManager';
import { buildSessionWorktreeMetadataPatch } from '@/lib/worktrees/sessionWorktreeMetadata';
import { resolveRootTrackingRemote, withWorktreeUpstreamDefaults } from '@/lib/worktrees/worktreeCreate';
import { waitForWorktreeBootstrap } from '@/lib/worktrees/worktreeBootstrap';
import { getWorktreeSetupCommands, getWorktreeSetupWaitEnabled } from '@/lib/yuriConfig';
import { getRootBranch } from '@/lib/worktrees/worktreeStatus';
import { generateBranchSlug } from '@/lib/git/branchNameGenerator';
import { normalizeBranchName, slugifyWorktreeName } from '@/lib/worktrees/worktreeNames';
import { renderMagicPrompt } from '@/lib/magicPrompts';
import { parseModelIdentifier } from '@/lib/modelIdentifier';
import {
  DEFAULT_BRANCH_RENDER_LIMIT,
  rankBranchesForQuery,
  sortBranchesByRecency,
} from '@/lib/worktrees/branchSearch';
import { recordRecentBranchUsage, resolveBranchRecencyMap } from '@/lib/worktrees/branchRecency';
import {
  LAST_WORKTREE_SOURCE_BRANCH_KEY,
  resolveWorktreeSourceBranchPreference,
  resolveWorktreeSourceBranchToPersist,
} from '@/lib/worktrees/worktreeSourceBranchPreference';
import { useProjectRuntimeAPIs } from '@/lib/api/useProjectRuntimeAPIs';
import { useGitBranches, useGitStore } from '@/lib/api/useProjectGitStore';
import { useHostRuntime } from '@/contexts/HostRuntimeProvider';
import { useQuery } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryRuntime';
import { useWorktreeGitHub, sendRemoteWorktreeContext } from './worktreeDialogRemote';
import { WorktreeProjectBoundary } from './WorktreeProjectBoundary';
import { createRemoteWorktreeDraft } from '@/lib/remote-projects/worktree-draft';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';
import { GitHubIntegrationDialog } from './GitHubIntegrationDialog';
import { SortableTabsStrip } from '@/components/ui/sortable-tabs-strip';
import { MobileOverlayPanel } from '@/components/ui/MobileOverlayPanel';
import { MobileResizableSheet } from '@/components/ui/MobileResizableSheet';
import { MobileWindowActiveContext } from '@/components/ui/mobile-window-active-context';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { Icon } from "@/components/icon/Icon";
import type {
  GitHubIssue,
  GitHubIssueComment,
  GitHubIssuesListResult,
  GitHubPullRequestContextResult,
  GitHubPullRequestSummary,
} from '@/lib/api/types';
import type { ProjectRef } from '@/lib/worktrees/worktreeManager';
import { useI18n } from '@/lib/i18n';
import { resolveWorktreeDialogProject } from './newWorktreeDialogProject';

type Mode = 'new-branch' | 'existing-branch';

function MobileWorktreeFields({ open, children }: React.PropsWithChildren<{ open: boolean }>) {
  const isTop = React.useContext(MobileWindowActiveContext);
  const active = open && isTop;
  const scrollerRef = React.useRef<HTMLElement | null>(null);
  const frameRef = React.useRef<number | null>(null);
  const reveal = useEvent(() => {
    frameRef.current = null;
    const scroller = scrollerRef.current;
    const field = document.activeElement;
    if (!active || !scroller || !(field instanceof HTMLInputElement) || !scroller.contains(field)) return;
    const viewport = scroller.getBoundingClientRect(), box = field.getBoundingClientRect();
    if (viewport.height <= 0 || box.height <= 0) return;
    if (box.top < viewport.top + 8 || box.bottom > viewport.bottom - 8) {
      field.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    }
  });
  const scheduleReveal = useEvent(() => {
    if (active && frameRef.current === null) frameRef.current = window.requestAnimationFrame(reveal);
  });
  useResizeObserver(active ? scrollerRef : null, scheduleReveal);
  useEventListener('resize', scheduleReveal, () => active ? window.visualViewport : null);
  useEventListener('scroll', scheduleReveal, () => active ? window.visualViewport : null);
  React.useLayoutEffect(() => () => {
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }, [active]);
  return <ScrollableOverlay ref={scrollerRef} onFocusCapture={scheduleReveal}
    disableHorizontal preventOverscroll outerClassName="min-h-0 flex-1"
    className="overscroll-contain px-4 pb-4 pt-2 [&_input]:scroll-my-2">{children}</ScrollableOverlay>;
}

interface ValidationState {
  isValidating: boolean;
  branchError: string | null;
  worktreeError: string | null;
  touched: boolean;
}

// State for New Branch mode
interface NewBranchState {
  branchName: string;
  worktreeName: string;
  isSyncingWorktreeName: boolean;
  sourceBranch: string;
  linkedIssue: GitHubIssue | null;
  linkedPr: GitHubPullRequestSummary | null;
  includePrDiff: boolean;
}

// State for Existing Branch mode
interface ExistingBranchState {
  selectedBranch: string;
  worktreeName: string;
}

const sanitizeRemoteName = (value: string): string => {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || 'pr-head';
};

const resolvePrWorktreeConfig = (pr: GitHubPullRequestSummary, localBranches: string[], remoteBranches: string[]) => {
  const headBranch = normalizeBranchName(pr.head || '');
  if (!headBranch) {
    throw new Error('PR head branch is missing');
  }

  if (localBranches.includes(headBranch)) {
    return {
      existingBranch: headBranch,
      setUpstream: undefined,
      upstreamRemote: undefined,
      upstreamBranch: undefined,
      ensureRemoteName: undefined,
      ensureRemoteUrl: undefined,
      sourceLabel: headBranch,
    };
  }

  const availableRemoteBranch = remoteBranches.find((remoteBranch) => {
    const slashIndex = remoteBranch.indexOf('/');
    if (slashIndex <= 0 || slashIndex >= remoteBranch.length - 1) {
      return false;
    }
    return remoteBranch.slice(slashIndex + 1) === headBranch;
  });

  if (availableRemoteBranch) {
    const slashIndex = availableRemoteBranch.indexOf('/');
    const remoteName = availableRemoteBranch.slice(0, slashIndex);
    return {
      existingBranch: `remotes/${availableRemoteBranch}`,
      setUpstream: true as const,
      upstreamRemote: remoteName,
      upstreamBranch: headBranch,
      ensureRemoteName: undefined,
      ensureRemoteUrl: undefined,
      sourceLabel: `${remoteName}/${headBranch}`,
    };
  }

  const ownerFromLabel = String(pr.headLabel || '').split(':')[0]?.trim();
  const remoteSeed = pr.headRepo?.owner || ownerFromLabel || 'pr-head';
  const remoteName = `pr-${sanitizeRemoteName(remoteSeed)}`;
  const remoteUrl = pr.headRepo?.sshUrl || pr.headRepo?.cloneUrl || '';

  if (!remoteUrl) {
    throw new Error('PR head repository URL is unavailable');
  }

  return {
    existingBranch: `remotes/${remoteName}/${headBranch}`,
    setUpstream: true as const,
    upstreamRemote: remoteName,
    upstreamBranch: headBranch,
    ensureRemoteName: remoteName,
    ensureRemoteUrl: remoteUrl,
    sourceLabel: `${remoteName}/${headBranch}`,
  };
};

interface NewWorktreeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onWorktreeCreated?: (worktreePath: string, options?: { sessionId?: string; remote?: boolean }) => void;
  projectId?: string | null;
}

const buildIssueContextText = (args: {
  repo: GitHubIssuesListResult['repo'] | undefined;
  issue: GitHubIssue;
  comments: GitHubIssueComment[];
}) => {
  const payload = {
    repo: args.repo ?? null,
    issue: args.issue,
    comments: args.comments,
  };
  return `GitHub issue context (JSON)\n${JSON.stringify(payload, null, 2)}`;
};

const buildPullRequestContextText = (payload: GitHubPullRequestContextResult) => {
  return `GitHub pull request context (JSON)\n${JSON.stringify(payload, null, 2)}`;
};

export function NewWorktreeDialog(props: NewWorktreeDialogProps) {
  const project = useProjectsStore((state) => resolveWorktreeDialogProject(state.projects, state.activeProjectId, props.projectId));
  return <WorktreeProjectBoundary project={project} open={props.open} onClose={() => props.onOpenChange(false)}><NewWorktreeDialogContent key={project?.id} {...props} /></WorktreeProjectBoundary>;
}

function NewWorktreeDialogContent({
  open,
  onOpenChange,
  onWorktreeCreated,
  projectId,
}: NewWorktreeDialogProps) {
  const { t } = useI18n();
  const { git } = useProjectRuntimeAPIs();
  const host = useHostRuntime();
  const entry = host?.entry.location.hostId ? host.entry : undefined;
  const { github, auth: githubAuthQuery } = useWorktreeGitHub(entry, open);
  const isMobile = useUIStore((state) => state.isMobile);
  const mobileSheetId = React.useId();
  const githubAuthStatus = githubAuthQuery.data ?? null;
  const githubAuthChecked = githubAuthQuery.isFetched;
  const activeProject = useProjectsStore((state) => {
    return resolveWorktreeDialogProject(state.projects, state.activeProjectId, projectId);
  });
  
  const projectDirectory = activeProject?.path ?? null;
  const projectRef: ProjectRef | null = React.useMemo(() => {
    if (projectDirectory && activeProject) {
      return { id: activeProject.id, path: projectDirectory, hostId: activeProject.hostId, hubId: activeProject.hubId };
    }
    return null;
  }, [activeProject, projectDirectory]);

  // Mode state
  const [mode, setMode] = React.useState<Mode>('new-branch');
  
  // Separate state for each mode (persisted when switching tabs)
  const [newBranchState, setNewBranchState] = React.useState<NewBranchState>({
    branchName: '',
    worktreeName: '',
    isSyncingWorktreeName: true,
    sourceBranch: '',
    linkedIssue: null,
    linkedPr: null,
    includePrDiff: false,
  });
  
  const [existingBranchState, setExistingBranchState] = React.useState<ExistingBranchState>({
    selectedBranch: '',
    worktreeName: '',
  });
  
  // Use cached branches from Git store (instant if already fetched)
  const branches = useGitBranches(projectDirectory);
  const isLoadingBranches = useGitStore((state) => projectDirectory ? state.directories.get(projectDirectory)?.isLoadingBranches ?? false : false);
  const fetchBranches = useGitStore((state) => state.fetchBranches);

  const branchRecency = React.useMemo(
    () => (open ? resolveBranchRecencyMap({ directory: projectDirectory, branchInfo: branches?.branches }) : undefined),
    [branches?.branches, open, projectDirectory],
  );

  // Compute local and remote branch lists ordered by recency
  const localBranches = React.useMemo(() => {
    if (!branches?.all) return [];
    const local = branches.all.filter((branchName: string) => !branchName.startsWith('remotes/'));
    return sortBranchesByRecency({
      branches: local,
      source: 'local',
      currentBranch: branches.current,
      branchRecency,
    });
  }, [branchRecency, branches]);
  
  const remoteBranches = React.useMemo(() => {
    if (!branches?.all) return [];
    const remote = branches.all
      .filter((branchName: string) => branchName.startsWith('remotes/'))
      .map((branchName: string) => branchName.replace(/^remotes\//, ''));
    return sortBranchesByRecency({
      branches: remote,
      source: 'remote',
      branchRecency,
    });
  }, [branchRecency, branches]);
  
  // Get existing worktrees for the current project to avoid conflicts
  const availableWorktreesByProject = useSessionUIStore((state) => state.availableWorktreesByProject);
  const remoteWorktrees = useQuery({ queryKey: [...(entry?.queryScope ?? ['local']), 'worktree-dialog', 'worktrees'],
    enabled: Boolean(entry && open && projectDirectory), queryFn: () => git.listGitWorktrees(projectDirectory!), staleTime: 30_000, gcTime: Infinity }, queryClient);
  const existingWorktreeNames = React.useMemo(() => {
    if (!projectDirectory) return new Set<string>();
    const worktrees = entry ? remoteWorktrees.data ?? [] : availableWorktreesByProject.get(projectDirectory) ?? [];
    return new Set(worktrees.map(wt => wt.name));
  }, [availableWorktreesByProject, projectDirectory, entry, remoteWorktrees.data]);
  
  // Generate a unique slug that doesn't conflict with existing worktrees
  const generateUniqueSlug = React.useCallback((maxAttempts = 10): string => {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const slug = generateBranchSlug();
      if (!existingWorktreeNames.has(slug)) {
        return slug;
      }
    }
    // Fallback: add timestamp if all attempts failed
    return `${generateBranchSlug()}-${Date.now().toString(36).slice(-4)}`;
  }, [existingWorktreeNames]);
  
  const [githubDialogOpen, setGithubDialogOpen] = React.useState(false);
  
  // Desktop branch picker states
  const [existingBranchDropdownOpen, setExistingBranchDropdownOpen] = React.useState(false);
  const [sourceBranchDropdownOpen, setSourceBranchDropdownOpen] = React.useState(false);

  // Mobile branch picker states
  const [existingBranchPickerOpen, setExistingBranchPickerOpen] = React.useState(false);
  const [sourceBranchPickerOpen, setSourceBranchPickerOpen] = React.useState(false);

  // Shared query state per picker (desktop + mobile)
  const [existingBranchQuery, setExistingBranchQuery] = React.useState('');
  const [sourceBranchQuery, setSourceBranchQuery] = React.useState('');
  const existingBranchDropdownContentRef = React.useRef<HTMLDivElement | null>(null);
  const sourceBranchDropdownContentRef = React.useRef<HTMLDivElement | null>(null);
  const existingBranchMobileListWrapperRef = React.useRef<HTMLDivElement | null>(null);
  const sourceBranchMobileListWrapperRef = React.useRef<HTMLDivElement | null>(null);

  const stopDropdownTypeahead = React.useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
  }, []);

  const findScrollableContainer = React.useCallback((startNode: HTMLElement | null): HTMLElement | null => {
    let node: HTMLElement | null = startNode;
    while (node && node !== document.body) {
      const { overflowY } = window.getComputedStyle(node);
      if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }, []);

  const resetScrollToTop = React.useCallback((container: HTMLElement | null) => {
    if (!container) {
      return;
    }
    container.scrollTop = 0;
  }, []);

  const resetDesktopPickerScroll = React.useCallback((contentRef: React.RefObject<HTMLDivElement | null>) => {
    const list = contentRef.current?.querySelector<HTMLElement>('[data-slot="command-list"]') ?? null;
    resetScrollToTop(list);
  }, [resetScrollToTop]);

  const resetMobilePickerScroll = React.useCallback((wrapperRef: React.RefObject<HTMLDivElement | null>) => {
    const scrollContainer = findScrollableContainer(wrapperRef.current);
    resetScrollToTop(scrollContainer);
  }, [findScrollableContainer, resetScrollToTop]);

  const existingBranchRankedGroups = React.useMemo(() => {
    const ranked = rankBranchesForQuery({
      localBranches,
      remoteBranches,
      query: existingBranchQuery,
      currentBranch: branches?.current,
      branchRecency,
    });
    const searching = existingBranchQuery.trim().length > 0;
    return {
      matching: ranked.matching.slice(0, DEFAULT_BRANCH_RENDER_LIMIT),
      otherLocal: searching ? [] : ranked.otherLocal.slice(0, DEFAULT_BRANCH_RENDER_LIMIT),
      otherRemote: searching ? [] : ranked.otherRemote.slice(0, DEFAULT_BRANCH_RENDER_LIMIT),
    };
  }, [branchRecency, branches?.current, localBranches, remoteBranches, existingBranchQuery]);

  const sourceBranchRankedGroups = React.useMemo(() => {
    const ranked = rankBranchesForQuery({
      localBranches,
      remoteBranches,
      query: sourceBranchQuery,
      currentBranch: branches?.current,
      branchRecency,
    });
    const searching = sourceBranchQuery.trim().length > 0;
    return {
      matching: ranked.matching.slice(0, DEFAULT_BRANCH_RENDER_LIMIT),
      otherLocal: searching ? [] : ranked.otherLocal.slice(0, DEFAULT_BRANCH_RENDER_LIMIT),
      otherRemote: searching ? [] : ranked.otherRemote.slice(0, DEFAULT_BRANCH_RENDER_LIMIT),
    };
  }, [branchRecency, branches?.current, localBranches, remoteBranches, sourceBranchQuery]);

  const hasExistingBranchQuery = existingBranchQuery.trim().length > 0;
  const hasSourceBranchQuery = sourceBranchQuery.trim().length > 0;
  const hasExistingBranchMatches = existingBranchRankedGroups.matching.length > 0;
  const hasSourceBranchMatches = sourceBranchRankedGroups.matching.length > 0;
  const canFetchBranches = Boolean(projectDirectory && git);

  const handleFetchBranches = useEvent(() => {
    if (!projectDirectory || !git || isLoadingBranches) return;
    void branchesQuery.refetch({ cancelRefetch: false });
  });

  const renderBranchReadError = () => branchReadError ? (
    <div role="alert" className="space-y-2 px-2 typography-small">
      <p className="text-destructive">{branchReadError instanceof Error ? branchReadError.message : String(branchReadError)}</p>
      <Button size="sm" disabled={!canFetchBranches || isLoadingBranches} onClick={handleFetchBranches}>
        {t('layout.browserProvider.retry')}
      </Button>
    </div>
  ) : null;

  React.useEffect(() => {
    if (!existingBranchDropdownOpen && !existingBranchPickerOpen) {
      setExistingBranchQuery('');
    }
  }, [existingBranchDropdownOpen, existingBranchPickerOpen]);

  React.useEffect(() => {
    if (!sourceBranchDropdownOpen && !sourceBranchPickerOpen) {
      setSourceBranchQuery('');
    }
  }, [sourceBranchDropdownOpen, sourceBranchPickerOpen]);

  React.useEffect(() => {
    if (existingBranchDropdownOpen) {
      resetDesktopPickerScroll(existingBranchDropdownContentRef);
    }
    if (existingBranchPickerOpen) {
      resetMobilePickerScroll(existingBranchMobileListWrapperRef);
    }
  }, [
    existingBranchDropdownOpen,
    existingBranchPickerOpen,
    existingBranchQuery,
    resetDesktopPickerScroll,
    resetMobilePickerScroll,
  ]);

  React.useEffect(() => {
    if (sourceBranchDropdownOpen) {
      resetDesktopPickerScroll(sourceBranchDropdownContentRef);
    }
    if (sourceBranchPickerOpen) {
      resetMobilePickerScroll(sourceBranchMobileListWrapperRef);
    }
  }, [
    sourceBranchDropdownOpen,
    sourceBranchPickerOpen,
    sourceBranchQuery,
    resetDesktopPickerScroll,
    resetMobilePickerScroll,
  ]);

  // Validation state
  const [validation, setValidation] = React.useState<ValidationState>({
    isValidating: false,
    branchError: null,
    worktreeError: null,
    touched: false,
  });
  
  // Creation state
  const [isCreating, setIsCreating] = React.useState(false);
  const validationAbortController = React.useRef<AbortController | null>(null);

  const resolveDefaultAgentName = React.useCallback((): string | undefined => {
    const configState = useConfigStore.getState();
    const visibleAgents = configState.getVisibleAgents();

    if (configState.settingsDefaultAgent) {
      const settingsAgent = visibleAgents.find((a) => a.name === configState.settingsDefaultAgent);
      if (settingsAgent) {
        return settingsAgent.name;
      }
    }

    return visibleAgents.find((agent) => agent.name === 'build')?.name || visibleAgents[0]?.name;
  }, []);

  const resolveDefaultModelSelection = React.useCallback((): { providerID: string; modelID: string } | null => {
    const configState = useConfigStore.getState();
    const settingsDefaultModel = configState.settingsDefaultModel
      ?? (!configState.currentModelId ? configState.opencodeDefaultModel : undefined);
    if (!settingsDefaultModel) return null;

    const parsed = parseModelIdentifier(settingsDefaultModel);
    if (!parsed) return null;
    const { providerId: providerID, modelId: modelID } = parsed;

    return { providerID, modelID };
  }, []);

  const resolveDefaultVariant = React.useCallback((providerID: string, modelID: string): string | undefined => {
    const configState = useConfigStore.getState();
    const configured = parseModelIdentifier(configState.settingsDefaultModel ?? configState.opencodeDefaultModel);
    const settingsDefaultVariant = configured?.providerId === providerID && configured.modelId === modelID
      ? configured.variant ?? configState.settingsDefaultVariant : undefined;
    const currentVariant = configState.currentProviderId === providerID && configState.currentModelId === modelID
      ? configState.currentVariant
      : undefined;

    return settingsDefaultVariant ?? currentVariant;
  }, []);

  const sendLinkedContextMessage = React.useCallback(async (args: {
    sessionId: string;
    directory: string;
    issue: GitHubIssue | null;
    pr: GitHubPullRequestSummary | null;
    includeDiff: boolean;
  }) => {
    if (!projectDirectory || !github) {
      return;
    }

    const configState = useConfigStore.getState();
    const lastUsedProvider = useSelectionStore.getState().lastUsedProvider;
    const defaultModel = resolveDefaultModelSelection();
    const providerID = defaultModel?.providerID || configState.currentProviderId || lastUsedProvider?.providerID;
    const modelID = defaultModel?.modelID || configState.currentModelId || lastUsedProvider?.modelID;
    const agentName = resolveDefaultAgentName() || configState.currentAgentName || undefined;

    if (!providerID || !modelID) {
      toast.error(t('session.newWorktree.error.noModelSelected'));
      return;
    }

    const variant = resolveDefaultVariant(providerID, modelID);

    if (args.issue) {
      if (!github.issueGet || !github.issueComments) {
        return;
      }

      const issueRes = await github.issueGet(projectDirectory, args.issue.number, { sourceRepo: args.issue.sourceRepo ?? null });
      if (issueRes.connected === false || !issueRes.repo || !issueRes.issue) {
        throw new Error('Failed to load issue context');
      }

      const commentsRes = await github.issueComments(projectDirectory, args.issue.number, { sourceRepo: args.issue.sourceRepo ?? null });
      if (commentsRes.connected === false) {
        throw new Error('Failed to load issue comments');
      }

      const visiblePromptText = await renderMagicPrompt('github.issue.review.visible', {
        issue_number: String(args.issue.number),
      });
      const instructionsText = await renderMagicPrompt('github.issue.review.instructions');
      const contextText = buildIssueContextText({
        repo: issueRes.repo,
        issue: issueRes.issue,
        comments: commentsRes.comments ?? [],
      });

      await useSessionUIStore.getState().sendMessage(
        visiblePromptText,
        providerID,
        modelID,
        agentName,
        undefined,
        undefined,
        [
          { text: instructionsText, synthetic: true },
          { text: contextText, synthetic: true },
        ],
        variant,
        undefined,
        { sessionId: args.sessionId },
      );

      toast.success(t('session.newWorktree.toast.sessionFromIssue'));
      return;
    }

    if (args.pr) {
      if (!github.prContext) {
        return;
      }

      const prContext = await github.prContext(projectDirectory, args.pr.number, {
        sourceRepo: args.pr.sourceRepo ?? null,
        includeDiff: args.includeDiff,
        includeCheckDetails: false,
      });
      if (prContext.connected === false || !prContext.repo || !prContext.pr) {
        throw new Error('Failed to load PR context');
      }

      const visiblePromptText = await renderMagicPrompt('github.pr.review.visible', {
        pr_number: String(args.pr.number),
      });
      const instructionsText = await renderMagicPrompt('github.pr.review.instructions');
      const contextText = buildPullRequestContextText(prContext);

      await useSessionUIStore.getState().sendMessage(
        visiblePromptText,
        providerID,
        modelID,
        agentName,
        undefined,
        undefined,
        [
          { text: instructionsText, synthetic: true },
          { text: contextText, synthetic: true },
        ],
        variant,
        undefined,
        { sessionId: args.sessionId },
      );

      toast.success(t('session.newWorktree.toast.sessionFromPr'));
    }
  }, [
    github,
    projectDirectory,
    resolveDefaultAgentName,
    resolveDefaultModelSelection,
    resolveDefaultVariant,
    t,
  ]);

  // Get current state based on mode
  const currentState = mode === 'new-branch' ? newBranchState : existingBranchState;

  // Set default source branch when the dialog opens and branches become available
  React.useEffect(() => {
    if (!open || !branches?.all || !projectDirectory) return;
    if (newBranchState.sourceBranch) return;

    const currentSourceBranch = newBranchState.sourceBranch;
    let cancelled = false;

    const loadDefaultSourceBranch = async () => {
      try {
        const rootBranch = entry ? (await git.getGitStatus(projectDirectory)).current : await getRootBranch(projectDirectory).catch(() => null);
        if (cancelled) return;

        const savedSourceBranch = localStorage.getItem(LAST_WORKTREE_SOURCE_BRANCH_KEY);
        const {
          sourceBranch: defaultSourceBranch,
          shouldClearSavedSourceBranch,
        } = resolveWorktreeSourceBranchPreference({
          branches: branches.all,
          savedSourceBranch,
          rootBranch,
        });

        if (shouldClearSavedSourceBranch) {
          localStorage.removeItem(LAST_WORKTREE_SOURCE_BRANCH_KEY);
        }

        if (cancelled || currentSourceBranch) return;

        if (defaultSourceBranch) {
          setNewBranchState(prev => ({
            ...prev,
            sourceBranch: defaultSourceBranch,
          }));
        }
      } catch {
        // ignore
      }
    };

    void loadDefaultSourceBranch();
    return () => {
      cancelled = true;
    };
  }, [open, branches?.all, projectDirectory, newBranchState.sourceBranch, entry, git]);

  // Reset state on each open. Resetting on close would empty the form during
  // the close animation, causing visible flicker.
  React.useLayoutEffect(() => {
    if (!open) return;

    setMode('new-branch');
    setExistingBranchState({
      selectedBranch: '',
      worktreeName: '',
    });
    setExistingBranchDropdownOpen(false);
    setSourceBranchDropdownOpen(false);
    setExistingBranchPickerOpen(false);
    setSourceBranchPickerOpen(false);
    setExistingBranchQuery('');
    setSourceBranchQuery('');
    setValidation({
      isValidating: false,
      branchError: null,
      worktreeError: null,
      touched: false,
    });

    const uniqueSlug = generateUniqueSlug();
    setNewBranchState({
      branchName: uniqueSlug,
      worktreeName: uniqueSlug,
      isSyncingWorktreeName: true,
      sourceBranch: '',
      linkedIssue: null,
      linkedPr: null,
      includePrDiff: false,
    });
  }, [open, generateUniqueSlug]);

  // Sync worktree name with branch name for new-branch mode
  React.useEffect(() => {
    if (mode !== 'new-branch' || !newBranchState.isSyncingWorktreeName) return;
    
    const normalizedBranch = normalizeBranchName(newBranchState.branchName);
    const newWorktreeName = slugifyWorktreeName(normalizedBranch);
    setNewBranchState(prev => ({ ...prev, worktreeName: newWorktreeName }));
  }, [mode, newBranchState.branchName, newBranchState.isSyncingWorktreeName]);

  // Validation - only runs after fields are touched
  const validateInputs = useEvent(async () => {
    if (!open || !projectRef || !validation.touched || isCreating) return;
    
    // Cancel previous validation
    validationAbortController.current?.abort();
    
    const abortController = new AbortController();
    validationAbortController.current = abortController;
    
    setValidation(prev => ({ ...prev, isValidating: true }));
    
    try {
      const branchName = mode === 'new-branch' ? newBranchState.branchName : existingBranchState.selectedBranch;
      const worktreeName = currentState.worktreeName;
      const normalizedBranch = normalizeBranchName(branchName);
      const normalizedWorktree = slugifyWorktreeName(worktreeName);
      
      let branchError: string | null = null;
      let worktreeError: string | null = null;
      
      if (!normalizedBranch) {
        branchError = t('session.newWorktree.error.branchNameRequired');
      }

      if (!normalizedWorktree) {
        worktreeError = t('session.newWorktree.error.worktreeDirectoryRequired');
      }
      
      // Only run server validation if we have values
      if (normalizedBranch && normalizedWorktree) {
        const linkedPr = mode === 'new-branch' ? newBranchState.linkedPr : null;
        const prConfig = linkedPr ? resolvePrWorktreeConfig(linkedPr, localBranches, remoteBranches) : null;
        const validationArgs = {
          mode: mode === 'existing-branch' || prConfig ? 'existing' : 'new',
          branchName: normalizedBranch,
          worktreeName: normalizedWorktree,
          existingBranch: prConfig?.existingBranch ?? (mode === 'existing-branch' ? normalizedBranch : undefined),
          ...(prConfig?.ensureRemoteName ? { ensureRemoteName: prConfig.ensureRemoteName } : {}),
          ...(prConfig?.ensureRemoteUrl ? { ensureRemoteUrl: prConfig.ensureRemoteUrl } : {}),
        } as const;
        const result = entry ? await git.validateGitWorktree!(projectDirectory!, validationArgs) : await validateWorktreeCreate(projectRef, validationArgs);
        
        if (abortController.signal.aborted) return;
        
        if (!result.ok) {
          result.errors.forEach((error) => {
            if (error.code === 'worktree_exists') {
              worktreeError = worktreeError ?? error.message;
              return;
            }

            if (error.code.startsWith('branch_')) {
              branchError = branchError ?? error.message;
            }
          });
        }
      }
      
      if (!abortController.signal.aborted) {
        setValidation(prev => ({
          ...prev,
          isValidating: false,
          branchError,
          worktreeError,
        }));
      }
    } catch {
      if (!abortController.signal.aborted) {
        setValidation(prev => ({
          ...prev,
          isValidating: false,
        }));
      }
    }
  }, [
    entry,
    git,
    projectDirectory,
    projectRef,
    mode,
    newBranchState.branchName,
    newBranchState.linkedPr,
    existingBranchState.selectedBranch,
    currentState.worktreeName,
    localBranches,
    remoteBranches,
    validation.touched,
    validationAbortController,
    isCreating,
    t,
  ]);

  // Extract branch name for dependency array
  const currentBranchName = mode === 'new-branch' ? newBranchState.branchName : existingBranchState.selectedBranch;

  // Trigger validation on input changes (only after touched)
  React.useEffect(() => {
    if (!open || !projectRef || !validation.touched || isCreating) return;
    
    const timer = setTimeout(() => {
      void validateInputs();
    }, 300);
    
    return () => { clearTimeout(timer); validationAbortController.current?.abort(); };
  }, [currentState.worktreeName, currentBranchName, newBranchState.linkedPr, localBranches, remoteBranches, mode, open, projectRef, validation.touched, isCreating, t]);

  // Handle worktree creation
  const handleCreate = async () => {
    if (!projectRef || !projectDirectory) {
      toast.error(t('session.newWorktree.error.noActiveProject'));
      return;
    }
    
    // Mark as touched and validate immediately
    setValidation(prev => ({ ...prev, touched: true }));
    
    const branchName = mode === 'new-branch' ? newBranchState.branchName : existingBranchState.selectedBranch;
    const worktreeName = currentState.worktreeName;
    const normalizedBranch = normalizeBranchName(branchName);
    const normalizedWorktree = slugifyWorktreeName(worktreeName);
    
    if (!normalizedBranch) {
      toast.error(t('session.newWorktree.error.branchNameRequired'));
      return;
    }
    
    if (!normalizedWorktree) {
      toast.error(t('session.newWorktree.error.worktreeDirectoryRequired'));
      return;
    }

    validationAbortController.current?.abort();
    validationAbortController.current = null;

    setValidation((prev) => ({
      ...prev,
      isValidating: false,
      branchError: null,
      worktreeError: null,
    }));
    
    setIsCreating(true);
    
    try {
      const linkedPr = mode === 'new-branch' ? newBranchState.linkedPr : null;
      const linkedIssue = mode === 'new-branch' ? newBranchState.linkedIssue : null;
      const linkedPrState = mode === 'new-branch' ? newBranchState.linkedPr : null;
      const includePrDiff = mode === 'new-branch' ? newBranchState.includePrDiff : false;
      const shouldCreateSession = Boolean(linkedIssue || linkedPrState);

      if (entry && host && activeProject?.hostId) {
        const capturedProject = activeProject;
        useProjectsStore.getState().setActiveProjectIdOnly(capturedProject.id);
        const prConfig = linkedPr ? resolvePrWorktreeConfig(linkedPr, localBranches, remoteBranches) : null;
        const title = linkedIssue ? `#${linkedIssue.number} ${linkedIssue.title}`.trim() : linkedPr ? `#${linkedPr.number} ${linkedPr.title}`.trim() : undefined;
        const result = await createRemoteWorktreeDraft(capturedProject, {
          mode: prConfig || mode === 'existing-branch' ? 'existing' : 'new',
          worktreeName: normalizedWorktree,
          branchName: mode === 'new-branch' ? normalizedBranch : undefined,
          existingBranch: prConfig?.existingBranch ?? (mode === 'existing-branch' ? normalizedBranch : undefined),
          ...(mode === 'new-branch' && !prConfig && newBranchState.sourceBranch ? { startRef: newBranchState.sourceBranch } : {}),
          ...(prConfig ? { setUpstream: prConfig.setUpstream, upstreamRemote: prConfig.upstreamRemote, upstreamBranch: prConfig.upstreamBranch,
            ...(prConfig.ensureRemoteName ? { ensureRemoteName: prConfig.ensureRemoteName } : {}), ...(prConfig.ensureRemoteUrl ? { ensureRemoteUrl: prConfig.ensureRemoteUrl } : {}) } : {}),
        }, { title, createSession: shouldCreateSession, kind: linkedPr ? 'pr' : 'standard', createdFromBranch: prConfig?.sourceLabel ?? newBranchState.sourceBranch,
          isSelected: () => useProjectsStore.getState().activeProjectId === capturedProject.id });
        entry.sdk();
        const selected = useSessionNavigationStore.getState().remoteSession;
        if (selected?.projectId === capturedProject.id && selected.location.hubId === entry.location.hubId && selected.location.hostId === entry.location.hostId && selected.location.directory === result.path && selected.sessionId === (result.id ?? null)) {
          onWorktreeCreated?.(result.path, { ...(result.id ? { sessionId: result.id } : {}), remote: true });
        }
        onOpenChange(false);
        toast.success(t('session.newWorktree.toast.worktreeCreated'));
        if (result.id && shouldCreateSession) {
          void sendRemoteWorktreeContext(host.registry, entry, result.path, result.id, { issue: linkedIssue, pr: linkedPr, includeDiff: includePrDiff }, t('session.newWorktree.error.sendGitHubContextFailed')).catch((error: unknown) => {
            toast.error(t('session.newWorktree.error.sendGitHubContextFailed'), { description: error instanceof Error ? error.message : String(error) });
          });
        }
        return;
      }

      const [setupCommands, resolvedRootTrackingRemote] = await Promise.all([
        getWorktreeSetupCommands(projectRef),
        resolveRootTrackingRemote(projectDirectory),
      ]);
      const sourceBranch = newBranchState.sourceBranch;

      let sourceLabel = '';
      const args = (() => {
        if (linkedPr) {
          const prConfig = resolvePrWorktreeConfig(linkedPr, localBranches, remoteBranches);
          sourceLabel = prConfig.sourceLabel;
          return {
            preferredName: normalizedBranch || normalizedWorktree,
            mode: 'existing' as const,
            branchName: normalizedBranch,
            worktreeName: normalizedWorktree,
            existingBranch: prConfig.existingBranch,
            setupCommands,
            setUpstream: prConfig.setUpstream,
            upstreamRemote: prConfig.upstreamRemote,
            upstreamBranch: prConfig.upstreamBranch,
            returnAfterDirectoryCreated: true,
            ...(prConfig.ensureRemoteName ? { ensureRemoteName: prConfig.ensureRemoteName } : {}),
            ...(prConfig.ensureRemoteUrl ? { ensureRemoteUrl: prConfig.ensureRemoteUrl } : {}),
          };
        }

        sourceLabel = mode === 'new-branch' ? sourceBranch : '';
        return {
          preferredName: normalizedBranch || normalizedWorktree,
          mode: mode === 'existing-branch' ? 'existing' as const : 'new' as const,
          branchName: mode === 'existing-branch' ? undefined : normalizedBranch,
          worktreeName: normalizedWorktree,
          existingBranch: mode === 'existing-branch' ? normalizedBranch : undefined,
          setupCommands,
          returnAfterDirectoryCreated: true,
          ...(sourceBranch && mode === 'new-branch' ? { startRef: sourceBranch } : {}),
        };
      })();
      
      const resolvedArgs = await withWorktreeUpstreamDefaults(projectDirectory, args, {
        resolvedRootTrackingRemote,
      });

      const metadata = await createWorktree(projectRef, resolvedArgs);
      recordRecentBranchUsage(projectDirectory, metadata.branch || normalizedBranch);
      if (mode === 'new-branch' && sourceBranch) {
        recordRecentBranchUsage(projectDirectory, sourceBranch);
      }

      let createdSessionId: string | null = null;

      if (shouldCreateSession) {
        if (await getWorktreeSetupWaitEnabled(projectRef)) {
          await waitForWorktreeBootstrap(metadata.worktreeRoot ?? metadata.path);
        }

        const sessionTitle = linkedIssue
          ? `#${linkedIssue.number} ${linkedIssue.title}`.trim()
          : linkedPrState
            ? `#${linkedPrState.number} ${linkedPrState.title}`.trim()
            : t('session.newWorktree.newSessionTitle');

        const worktreeMetadataPatch = buildSessionWorktreeMetadataPatch(metadata, projectRef);
        const session = await sessionActions.createSession(sessionTitle, metadata.path, null, worktreeMetadataPatch);
        if (!session?.id) {
          throw new Error('Failed to create session');
        }
        useSessionUIStore.getState().setWorktreeMetadata(session.id, metadata);

        createdSessionId = session.id;
        onWorktreeCreated?.(metadata.path, { sessionId: createdSessionId });
        onOpenChange(false);
        setIsCreating(false);

        void sessionActions.updateSessionTitle(session.id, sessionTitle).catch(() => undefined);

        try {
          useSessionUIStore.getState().initializeNewYuriSession(session.id, useConfigStore.getState().agents);
        } catch {
          // ignore
        }
      } else {
        onOpenChange(false);
        setIsCreating(false);
      }
      
      // Save the last source-branch choice for the next open.
      const lastSourceBranch = resolveWorktreeSourceBranchToPersist({
        mode,
        sourceBranch: newBranchState.sourceBranch,
        linkedPr: !!newBranchState.linkedPr,
        selectedBranch: existingBranchState.selectedBranch,
      });

      if (lastSourceBranch) {
        localStorage.setItem(LAST_WORKTREE_SOURCE_BRANCH_KEY, lastSourceBranch);
      }
      
      toast.success(t('session.newWorktree.toast.worktreeCreated'), {
        description: t('session.newWorktree.toast.worktreeCreatedDescription', {
          target: `${metadata.branch || metadata.name}${sourceLabel ? ` ${t('session.newWorktree.fromSource', { source: sourceLabel })}` : ''}`,
        }),
      });

      if (createdSessionId) {
        void sendLinkedContextMessage({
          sessionId: createdSessionId,
          directory: metadata.path,
          issue: linkedIssue,
          pr: linkedPrState,
          includeDiff: includePrDiff,
        }).catch((error) => {
          const message = error instanceof Error ? error.message : t('session.newWorktree.error.sendGitHubContextFailed');
          toast.error(t('session.newWorktree.error.sendGitHubContextFailed'), { description: message });
        });
      } else {
        onWorktreeCreated?.(metadata.path);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : t('session.newWorktree.error.createWorktreeFailed');
      toast.error(t('session.newWorktree.error.createWorktreeFailed'), { description: message });
    } finally {
      setIsCreating(false);
    }
  };

  // Handle mode change
  const handleModeChange = (newMode: Mode) => {
    setMode(newMode);
    setValidation(prev => ({ ...prev, touched: false, branchError: null, worktreeError: null }));
  };

  // Handle GitHub selection
  const handleGitHubSelect = (result: {
    type: 'issue' | 'pr';
    item: GitHubIssue | GitHubPullRequestSummary;
    includeDiff?: boolean;
  } | null) => {
    if (!result) {
      setNewBranchState(prev => ({
        ...prev,
        linkedIssue: null,
        linkedPr: null,
        includePrDiff: false,
        branchName: '',
      }));
      return;
    }

    if (result.type === 'issue') {
      const issue = result.item as GitHubIssue;
      const newBranchName = `issue-${issue.number}-${generateBranchSlug()}`;
      setNewBranchState(prev => ({
        ...prev,
        linkedIssue: issue,
        linkedPr: null,
        includePrDiff: false,
        branchName: newBranchName,
        worktreeName: slugifyWorktreeName(newBranchName),
        isSyncingWorktreeName: true,
      }));
    } else if (result.type === 'pr') {
      const pr = result.item as GitHubPullRequestSummary;
      setNewBranchState(prev => ({
        ...prev,
        linkedPr: pr,
        linkedIssue: null,
        includePrDiff: result.includeDiff ?? false,
        branchName: pr.head,
        worktreeName: slugifyWorktreeName(pr.head),
        isSyncingWorktreeName: true,
      }));
    }
  };

  // GitHub connection check
  const isGitHubConnected = githubAuthChecked && githubAuthStatus?.connected === true;

  // Check if form is valid for submission
  const isFormValid = mode === 'existing-branch'
    ? !!existingBranchState.selectedBranch && !!existingBranchState.worktreeName && !validation.branchError && !validation.worktreeError
    : !!normalizeBranchName(newBranchState.branchName) && !!newBranchState.worktreeName && !validation.branchError && !validation.worktreeError;

  const canCreate = isFormValid && !isCreating;

  const handleClearLinkedItem = () => {
    setNewBranchState(prev => ({
      ...prev,
      linkedIssue: null,
      linkedPr: null,
      branchName: '',
      includePrDiff: false,
      isSyncingWorktreeName: true,
    }));
  };

  const scopeLoadError = entry && (remoteWorktrees.error || githubAuthQuery.error) ? <div role="alert" className="typography-micro text-destructive">
    {(remoteWorktrees.error || githubAuthQuery.error)?.message}
    <Button size="xs" variant="ghost" onClick={() => { void remoteWorktrees.refetch(); void githubAuthQuery.refetch(); }}>{t('remoteProjects.retry')}</Button>
  </div> : null;

  // Footer content
  const footerContent = (
    <div className={cn('flex gap-2', isMobile ? 'flex-col w-full' : 'flex-row items-center')}>
      {scopeLoadError}
      {/* Validation error */}
      <div className={cn('flex items-center gap-1.5 text-destructive', isMobile ? 'w-full justify-center order-first' : 'mr-auto')}> 
        {validation.touched && (validation.branchError || validation.worktreeError) && (
          <>
            <Icon name="error-warning" className="h-3.5 w-3.5" />
            <span className="typography-micro">
              {validation.branchError || validation.worktreeError}
            </span>
          </>
        )}
      </div>
      
      {/* Buttons */}
      <div className={cn('flex gap-2', isMobile && 'w-full')}>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onOpenChange(false)}
          disabled={isCreating}
          className={cn(isMobile && 'flex-1')}
        >
          {t('session.newWorktree.actions.cancel')}
        </Button>
        <Button
          size="sm"
          onClick={handleCreate}
          disabled={!canCreate || isCreating}
          className={cn('gap-1.5', isMobile && 'flex-1')}
        >
          {isCreating && <Icon name="loader-4" className="h-3.5 w-3.5 animate-spin" />}
          {isCreating ? t('session.newWorktree.actions.creating') : t('session.newWorktree.actions.createWorktree')}
        </Button>
      </div>
    </div>
  );

  return (
    <>
      {isMobile ? (
        <MobileResizableSheet
          id={`new-worktree-sheet-${mobileSheetId}`}
          open={open}
          onOpenChange={onOpenChange}
          title={<h2 className="truncate typography-ui-label font-semibold text-foreground">{t('session.newWorktree.title')}</h2>}
          ariaLabel={t('session.newWorktree.title')}
          closeAriaLabel={t('mobile.surface.closeAria')}
          resizeAriaLabel={t('mobile.sessions.sheet.resizeAria')}
        >
          <div className="flex min-h-0 flex-1 flex-col">
            <MobileWorktreeFields open={open}>
              {/* Mode Selection - using SortableTabsStrip */}
              <div className="w-full mb-4">
                <SortableTabsStrip
                  items={[
                    { id: 'new-branch', label: t('session.newWorktree.mode.newBranch'), icon: <Icon name="git-branch" className="h-3.5 w-3.5" /> },
                    { id: 'existing-branch', label: t('session.newWorktree.mode.existingBranch'), icon: <Icon name="git-repository" className="h-3.5 w-3.5" /> },
                  ]}
                  activeId={mode}
                  onSelect={(id) => handleModeChange(id as Mode)}
                  variant="active-pill"
                  layoutMode="fit"
                  className="w-full"
                />
              </div>

              <div className="space-y-6">
                {renderBranchReadError()}
            {/* Branch Name / Existing Branch Selection */}
            {mode === 'existing-branch' ? (
              <div className="space-y-1.5">
                <label className="typography-ui-label text-foreground block font-semibold">
                  {t('session.newWorktree.selectBranch')}
                </label>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setExistingBranchPickerOpen(true)}
                    className="flex-1 justify-between h-9"
                  >
                    <span className={existingBranchState.selectedBranch ? 'text-foreground' : 'text-muted-foreground'}>
                      {existingBranchState.selectedBranch || t('session.newWorktree.chooseBranch')}
                    </span>
                    <Icon name="git-branch" className="h-4 w-4 text-muted-foreground" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 w-8 px-0 shrink-0"
                    onClick={handleFetchBranches}
                    disabled={!canFetchBranches || isLoadingBranches}
                    title={t('session.newWorktree.fetchBranches')}
                  >
                    {isLoadingBranches ? <Icon name="loader-4" className="size-4 animate-spin" /> : <Icon name="refresh" className="size-4" />}
                  </Button>
                </div>
                
                {/* Mobile Branch Picker Overlay */}
                <MobileOverlayPanel
                  open={existingBranchPickerOpen}
                  title={t('session.newWorktree.selectBranch')}
                  onClose={() => setExistingBranchPickerOpen(false)}
                >
                  <div className="space-y-4" ref={existingBranchMobileListWrapperRef}>
                    <Input
                      value={existingBranchQuery}
                      onChange={(e) => setExistingBranchQuery(e.target.value)}
                      placeholder={t('session.newWorktree.searchBranches')}
                      className="h-8"
                    />
                    {renderBranchReadError()}
                    {isLoadingBranches ? (
                      <div className="px-2 py-8 text-center typography-small text-muted-foreground">
                        {t('session.newWorktree.loadingBranches')}
                      </div>
                    ) : !branchReadError && localBranches.length === 0 && remoteBranches.length === 0 ? (
                      <div className="px-2 py-8 text-center typography-small text-muted-foreground">
                        {t('session.newWorktree.noBranchesFound')}
                      </div>
                    ) : (
                      <div className="space-y-4">
                        {hasExistingBranchQuery && hasExistingBranchMatches && (
                          <div className="space-y-2">
                            <div className="typography-small font-semibold text-foreground px-2">
                              {t('session.newWorktree.matchingBranches')}
                            </div>
                            <div className="space-y-1">
                              {existingBranchRankedGroups.matching.map((branch) => (
                                <button
                                  key={`${branch.source}-${branch.value}`}
                                  onClick={() => {
                                    recordRecentBranchUsage(projectDirectory, branch.value);
                                    setExistingBranchState(prev => ({
                                      ...prev,
                                      selectedBranch: branch.value,
                                      worktreeName: slugifyWorktreeName(branch.label),
                                    }));
                                    setValidation(prev => ({ ...prev, touched: true }));
                                    setExistingBranchPickerOpen(false);
                                  }}
                                  className={cn(
                                    'w-full text-left px-3 py-2.5 rounded-md transition-colors',
                                    existingBranchState.selectedBranch === branch.value
                                      ? 'bg-interactive-selection text-interactive-selection-foreground'
                                      : 'hover:bg-interactive-hover'
                                  )}
                                >
                                  <span className="typography-small break-all">{branch.label}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {hasExistingBranchQuery && !hasExistingBranchMatches && (
                          <div className="px-2 py-1 text-center typography-small text-muted-foreground">
                            {t('session.newWorktree.noMatchingBranches')}
                          </div>
                        )}

                        {existingBranchRankedGroups.otherLocal.length > 0 && (
                          <div className="space-y-2">
                            <div className="typography-small font-semibold text-foreground px-2">
                              {hasExistingBranchQuery ? t('session.newWorktree.otherLocalBranches') : t('session.newWorktree.localBranches')}
                            </div>
                            <div className="space-y-1">
                              {existingBranchRankedGroups.otherLocal.map((branch) => (
                                <button
                                  key={branch}
                                  onClick={() => {
                                    setExistingBranchState(prev => ({
                                      ...prev,
                                      selectedBranch: branch,
                                      worktreeName: slugifyWorktreeName(branch),
                                    }));
                                    setValidation(prev => ({ ...prev, touched: true }));
                                    setExistingBranchPickerOpen(false);
                                  }}
                                  className={cn(
                                    'w-full text-left px-3 py-2.5 rounded-md transition-colors',
                                    existingBranchState.selectedBranch === branch
                                      ? 'bg-interactive-selection text-interactive-selection-foreground'
                                      : 'hover:bg-interactive-hover'
                                  )}
                                >
                                  <span className="typography-small break-all">{branch}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {existingBranchRankedGroups.otherRemote.length > 0 && (
                          <div className="space-y-2">
                            <div className="typography-small font-semibold text-foreground px-2">
                              {hasExistingBranchQuery ? t('session.newWorktree.otherRemoteBranches') : t('session.newWorktree.remoteBranches')}
                            </div>
                            <div className="space-y-1">
                              {existingBranchRankedGroups.otherRemote.map((branch) => (
                                <button
                                  key={`remotes/${branch}`}
                                  onClick={() => {
                                    setExistingBranchState(prev => ({
                                      ...prev,
                                      selectedBranch: `remotes/${branch}`,
                                      worktreeName: slugifyWorktreeName(branch),
                                    }));
                                    setValidation(prev => ({ ...prev, touched: true }));
                                    setExistingBranchPickerOpen(false);
                                  }}
                                  className={cn(
                                    'w-full text-left px-3 py-2.5 rounded-md transition-colors',
                                    existingBranchState.selectedBranch === `remotes/${branch}`
                                      ? 'bg-interactive-selection text-interactive-selection-foreground'
                                      : 'hover:bg-interactive-hover'
                                  )}
                                >
                                  <span className="typography-small break-all">{branch}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </MobileOverlayPanel>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex flex-col items-start gap-1.5">
                  <label className="typography-ui-label text-foreground block font-semibold">
                    {t('session.newWorktree.branchName')}
                  </label>
                  {mode === 'new-branch' && isGitHubConnected && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setGithubDialogOpen(true)}
                      className="gap-1.5 h-7"
                    >
                      <Icon name="github" className="size-4 text-status-success" />
                        {newBranchState.linkedIssue || newBranchState.linkedPr ? t('session.newWorktree.actions.change') : t('session.newWorktree.actions.startFromGitHubIssuePr')}
                    </Button>
                  )}
                </div>
                <Input
                  value={newBranchState.branchName}
                  onChange={(e) => {
                    setNewBranchState(prev => ({
                      ...prev,
                      branchName: e.target.value,
                      isSyncingWorktreeName: true,
                      linkedIssue: null,
                      linkedPr: null,
                    }));
                  }}
                  onBlur={() => setValidation(prev => ({ ...prev, touched: true }))}
                  placeholder={t('session.newWorktree.branchNamePlaceholder')}
                  disabled={!!newBranchState.linkedPr}
                  className={cn(
                    'h-8',
                    validation.touched && validation.branchError && 'border-destructive',
                    newBranchState.linkedPr && 'bg-muted text-muted-foreground'
                  )}
                />
                {newBranchState.linkedPr && (
                  <div className="flex items-center gap-1.5 text-muted-foreground">
                    <Icon name="check" className="h-3.5 w-3.5 text-status-success" />
                    <span className="typography-micro">
                      {t('session.newWorktree.usingPrBranch', { branch: newBranchState.linkedPr.head })}
                    </span>
                  </div>
                )}
                {newBranchState.linkedIssue && !newBranchState.linkedPr && (
                  <div className="flex items-center gap-1.5 text-muted-foreground">
                    <Icon name="check" className="h-3.5 w-3.5 text-status-success" />
                    <span className="typography-micro">
                      {t('session.newWorktree.fromIssue', { number: newBranchState.linkedIssue.number, title: newBranchState.linkedIssue.title })}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Worktree Directory */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="typography-ui-label text-foreground font-semibold">
                  {t('session.newWorktree.worktreeDirectory')}
                </label>
                {mode !== 'existing-branch' && (
                  <button
                    onClick={() => {
                      const syncedName = slugifyWorktreeName(mode === 'new-branch' ? newBranchState.branchName : '');
                      setNewBranchState(prev => ({
                        ...prev,
                        worktreeName: syncedName,
                        isSyncingWorktreeName: true,
                      }));
                    }}
                    disabled={!newBranchState.branchName || newBranchState.worktreeName === slugifyWorktreeName(newBranchState.branchName)}
                    className={cn(
                      'flex items-center gap-1 typography-micro transition-colors px-1.5 py-0.5 rounded',
                      newBranchState.worktreeName === slugifyWorktreeName(newBranchState.branchName) || !newBranchState.branchName
                        ? 'text-muted-foreground/40 cursor-not-allowed'
                        : 'text-muted-foreground hover:text-foreground hover:bg-muted'
                    )}
                    title={t('session.newWorktree.resetToMatchBranchName')}
                  >
                    <Icon name="refresh" className="h-3 w-3" />
                    <span>{t('session.newWorktree.actions.reset')}</span>
                  </button>
                )}
              </div>
              <Input
                value={currentState.worktreeName}
                onChange={(e) => {
                  if (mode === 'new-branch') {
                    setNewBranchState(prev => ({
                      ...prev,
                      worktreeName: e.target.value,
                      isSyncingWorktreeName: false,
                    }));
                  } else {
                    setExistingBranchState(prev => ({
                      ...prev,
                      worktreeName: e.target.value,
                    }));
                  }
                }}
                onBlur={() => setValidation(prev => ({ ...prev, touched: true }))}
                placeholder={t('session.newWorktree.worktreeDirectoryPlaceholder')}
                className={cn(
                  'h-8',
                  validation.touched && validation.worktreeError && 'border-destructive'
                )}
              />
            </div>

            {/* Source Branch - Only for New Branch mode, hide when PR is selected */}
            {mode === 'new-branch' && !newBranchState.linkedPr && (
              <div className="space-y-1.5">
                <label className="typography-ui-label text-foreground block font-semibold">
                  {t('session.newWorktree.sourceBranch')}
                </label>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setSourceBranchPickerOpen(true)}
                  className="w-full justify-between h-9"
                >
                  <span className={newBranchState.sourceBranch ? 'text-foreground' : 'text-muted-foreground'}>
                    {newBranchState.sourceBranch || t('session.newWorktree.selectSourceBranchPlaceholder')}
                  </span>
                  <Icon name="git-branch" className="h-4 w-4 text-muted-foreground" />
                </Button>
                {newBranchState.sourceBranch && (
                  <div className="typography-micro text-muted-foreground">
                    {t('session.newWorktree.newBranchFromSource', { source: newBranchState.sourceBranch })}
                  </div>
                )}
                
                {/* Mobile Source Branch Picker Overlay */}
                <MobileOverlayPanel
                  open={sourceBranchPickerOpen}
                  title={t('session.newWorktree.selectSourceBranch')}
                  onClose={() => setSourceBranchPickerOpen(false)}
                >
                  <div className="space-y-4" ref={sourceBranchMobileListWrapperRef}>
                    <Input
                      value={sourceBranchQuery}
                      onChange={(e) => setSourceBranchQuery(e.target.value)}
                      placeholder={t('session.newWorktree.searchBranches')}
                      className="h-8"
                    />
                    {renderBranchReadError()}
                    {isLoadingBranches ? (
                      <div className="px-2 py-8 text-center typography-small text-muted-foreground">
                        {t('session.newWorktree.loadingBranches')}
                      </div>
                    ) : !branchReadError && localBranches.length === 0 && remoteBranches.length === 0 ? (
                      <div className="px-2 py-8 text-center typography-small text-muted-foreground">
                        {t('session.newWorktree.noBranchesFound')}
                      </div>
                    ) : (
                      <div className="space-y-4">
                        {hasSourceBranchQuery && hasSourceBranchMatches && (
                          <div className="space-y-2">
                            <div className="typography-small font-semibold text-foreground px-2">
                              {t('session.newWorktree.matchingBranches')}
                            </div>
                            <div className="space-y-1">
                              {sourceBranchRankedGroups.matching.map((branch) => (
                                <button
                                  key={`${branch.source}-${branch.value}`}
                                  onClick={() => {
                                    recordRecentBranchUsage(projectDirectory, branch.value);
                                    setNewBranchState(prev => ({ ...prev, sourceBranch: branch.value }));
                                    setSourceBranchPickerOpen(false);
                                  }}
                                  className={cn(
                                    'w-full text-left px-3 py-2.5 rounded-md transition-colors',
                                    newBranchState.sourceBranch === branch.value
                                      ? 'bg-interactive-selection text-interactive-selection-foreground'
                                      : 'hover:bg-interactive-hover'
                                  )}
                                >
                                  <span className="typography-small break-all">{branch.label}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {hasSourceBranchQuery && !hasSourceBranchMatches && (
                          <div className="px-2 py-1 text-center typography-small text-muted-foreground">
                            {t('session.newWorktree.noMatchingBranches')}
                          </div>
                        )}

                        {sourceBranchRankedGroups.otherLocal.length > 0 && (
                          <div className="space-y-2">
                            <div className="typography-small font-semibold text-foreground px-2">
                              {hasSourceBranchQuery ? t('session.newWorktree.otherLocalBranches') : t('session.newWorktree.localBranches')}
                            </div>
                            <div className="space-y-1">
                              {sourceBranchRankedGroups.otherLocal.map((branch) => (
                                <button
                                  key={branch}
                                  onClick={() => {
                                    setNewBranchState(prev => ({ ...prev, sourceBranch: branch }));
                                    setSourceBranchPickerOpen(false);
                                  }}
                                  className={cn(
                                    'w-full text-left px-3 py-2.5 rounded-md transition-colors',
                                    newBranchState.sourceBranch === branch
                                      ? 'bg-interactive-selection text-interactive-selection-foreground'
                                      : 'hover:bg-interactive-hover'
                                  )}
                                >
                                  <span className="typography-small break-all">{branch}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {sourceBranchRankedGroups.otherRemote.length > 0 && (
                          <div className="space-y-2">
                            <div className="typography-small font-semibold text-foreground px-2">
                              {hasSourceBranchQuery ? t('session.newWorktree.otherRemoteBranches') : t('session.newWorktree.remoteBranches')}
                            </div>
                            <div className="space-y-1">
                              {sourceBranchRankedGroups.otherRemote.map((branch) => (
                                <button
                                  key={`remotes/${branch}`}
                                  onClick={() => {
                                    setNewBranchState(prev => ({ ...prev, sourceBranch: `remotes/${branch}` }));
                                    setSourceBranchPickerOpen(false);
                                  }}
                                  className={cn(
                                    'w-full text-left px-3 py-2.5 rounded-md transition-colors',
                                    newBranchState.sourceBranch === `remotes/${branch}`
                                      ? 'bg-interactive-selection text-interactive-selection-foreground'
                                      : 'hover:bg-interactive-hover'
                                  )}
                                >
                                  <span className="typography-small break-all">{branch}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </MobileOverlayPanel>
              </div>
            )}

            {/* Linked Item Preview - Two row minimal display */}
            {(newBranchState.linkedIssue || newBranchState.linkedPr) && mode === 'new-branch' && (
              <div className="mt-2 px-2 py-1.5 rounded bg-muted/30">
                {/* Row 1: Type, number, title, actions */}
                <div className="flex items-center gap-2">
                  <Icon name="github" className="h-3.5 w-3.5 text-status-success shrink-0" />
                  
                    {newBranchState.linkedIssue && (
                      <span className="typography-micro text-muted-foreground shrink-0">
                        {t('session.newWorktree.issueNumber', { number: newBranchState.linkedIssue.number })}
                      </span>
                    )}
                    {newBranchState.linkedPr && (
                      <span className="typography-micro text-muted-foreground shrink-0">
                        {t('session.newWorktree.prNumber', { number: newBranchState.linkedPr.number })}
                      </span>
                    )}
                  
                  <span className="typography-micro text-foreground truncate flex-1">
                    {newBranchState.linkedIssue?.title || newBranchState.linkedPr?.title}
                  </span>
                  
                  <a
                    href={newBranchState.linkedIssue?.url || newBranchState.linkedPr?.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-muted-foreground hover:text-foreground shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Icon name="external-link" className="h-3 w-3" />
                  </a>
                  
                  <button
                    onClick={handleClearLinkedItem}
                    className="text-muted-foreground hover:text-foreground shrink-0 p-0.5 rounded hover:bg-muted transition-colors"
                  >
                    <Icon name="close" className="h-3.5 w-3.5" />
                  </button>
                </div>
                
                {/* Row 2: PR branch info + diff indicator */}
                {newBranchState.linkedPr && (
                  <div className="flex items-center gap-2 mt-0.5 pl-5">
                    <span className="typography-micro text-muted-foreground">
                      {newBranchState.linkedPr.head} → {newBranchState.linkedPr.base}
                    </span>
                      {newBranchState.includePrDiff && (
                        <span className="typography-micro px-1 py-0.5 rounded bg-status-success/10 text-status-success">
                          {t('session.newWorktree.includeDiffBadge')}
                        </span>
                      )}
                  </div>
                )}
              </div>
            )}
              </div>
            </MobileWorktreeFields>
            <div className="shrink-0 border-t border-border/50 px-4 pb-3 pt-2">
              {footerContent}
            </div>
          </div>
        </MobileResizableSheet>
      ) : (
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent className="max-w-lg max-h-[80vh] flex flex-col">
            <DialogHeader className="flex flex-row items-center justify-between">
              <div className="flex items-center gap-3">
                <DialogTitle className="flex items-center gap-2 shrink-0">
                  <Icon name="git-branch" className="h-5 w-5" />
                  {t('session.newWorktree.title')}
                </DialogTitle>
                
                {/* Mode Selection - using SortableTabsStrip */}
                <div className="w-[280px] shrink-0">
                  <SortableTabsStrip
                    items={[
                      { id: 'new-branch', label: t('session.newWorktree.mode.newBranch'), icon: <Icon name="git-branch" className="h-3.5 w-3.5" /> },
                      { id: 'existing-branch', label: t('session.newWorktree.mode.existingBranch'), icon: <Icon name="git-repository" className="h-3.5 w-3.5" /> },
                    ]}
                    activeId={mode}
                    onSelect={(id) => handleModeChange(id as Mode)}
                    variant="active-pill"
                    layoutMode="fit"
                    className="w-full"
                  />
                </div>
              </div>
            </DialogHeader>

            <div className="flex-1 overflow-y-auto mt-2 space-y-6">
              {renderBranchReadError()}
              {/* Branch Name / Existing Branch Selection */}
              {mode === 'existing-branch' ? (
                <div className="space-y-1.5">
                  <label className="typography-ui-label text-foreground block font-semibold">
                    {t('session.newWorktree.selectBranch')}
                  </label>
                  <div className="flex items-center gap-2">
                    <DropdownMenu open={existingBranchDropdownOpen} onOpenChange={setExistingBranchDropdownOpen}>
                      <DropdownMenuTrigger asChild>
                        <Button variant="outline" size="sm" className="h-9 min-w-[220px] max-w-full justify-between gap-2">
                          <span className={cn('truncate', existingBranchState.selectedBranch ? 'text-foreground' : 'text-muted-foreground')}>
                            {existingBranchState.selectedBranch || t('session.newWorktree.chooseBranch')}
                          </span>
                          <Icon name="arrow-down-s" className="h-4 w-4 shrink-0 text-muted-foreground" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" sideOffset={6} portalToBody className="w-[min(42rem,calc(100vw-2rem))] p-0 max-h-[min(var(--available-height),24rem)] flex flex-col overflow-hidden" ref={existingBranchDropdownContentRef}>
                        <Command shouldFilter={false}>
                        <CommandInput
                          placeholder={t('session.newWorktree.searchBranches')}
                          value={existingBranchQuery}
                          onValueChange={setExistingBranchQuery}
                          onKeyDown={stopDropdownTypeahead}
                        />
                        <CommandList disableHorizontal>
                          {renderBranchReadError()}
                          {isLoadingBranches ? (
                            <div className="px-2 py-4 text-center typography-small text-muted-foreground">
                              {t('session.newWorktree.loadingBranches')}
                            </div>
                          ) : !branchReadError && localBranches.length === 0 && remoteBranches.length === 0 ? (
                            <CommandEmpty>{t('session.newWorktree.noBranchesFound')}</CommandEmpty>
                          ) : (
                            <>
                              {hasExistingBranchQuery && hasExistingBranchMatches && (
                                <CommandGroup heading={t('session.newWorktree.matchingBranches')}>
                                  {existingBranchRankedGroups.matching.map((branch) => (
                                    <CommandItem
                                      key={`${branch.source}-${branch.value}`}
                                      value={branch.value}
                                      onSelect={() => {
                                        recordRecentBranchUsage(projectDirectory, branch.value);
                                        setExistingBranchState((prev) => ({
                                          ...prev,
                                          selectedBranch: branch.value,
                                          worktreeName: slugifyWorktreeName(branch.label),
                                        }));
                                        setValidation((prev) => ({ ...prev, touched: true }));
                                        setExistingBranchDropdownOpen(false);
                                      }}
                                    >
                                      <span className="typography-small break-all">{branch.label}</span>
                                    </CommandItem>
                                  ))}
                                </CommandGroup>
                              )}

                              {hasExistingBranchQuery && !hasExistingBranchMatches && (
                                <div className="px-2 py-1 text-center typography-small text-muted-foreground">
                                  {t('session.newWorktree.noMatchingBranches')}
                                </div>
                              )}

                              {existingBranchRankedGroups.otherLocal.length > 0 && (
                                <>
                                  {hasExistingBranchQuery && <CommandSeparator />}
                                  <CommandGroup heading={hasExistingBranchQuery ? t('session.newWorktree.otherLocalBranches') : t('session.newWorktree.localBranches')}>
                                    {existingBranchRankedGroups.otherLocal.map((branch) => (
                                      <CommandItem
                                        key={`local-${branch}`}
                                        value={branch}
                                        onSelect={() => {
                                          setExistingBranchState((prev) => ({
                                            ...prev,
                                            selectedBranch: branch,
                                            worktreeName: slugifyWorktreeName(branch),
                                          }));
                                          setValidation((prev) => ({ ...prev, touched: true }));
                                          setExistingBranchDropdownOpen(false);
                                        }}
                                      >
                                        <span className="typography-small break-all">{branch}</span>
                                      </CommandItem>
                                    ))}
                                  </CommandGroup>
                                </>
                              )}

                              {existingBranchRankedGroups.otherRemote.length > 0 && (
                                <>
                                  {(existingBranchRankedGroups.otherLocal.length > 0 || hasExistingBranchQuery) && (
                                    <CommandSeparator />
                                  )}
                                  <CommandGroup heading={hasExistingBranchQuery ? t('session.newWorktree.otherRemoteBranches') : t('session.newWorktree.remoteBranches')}>
                                    {existingBranchRankedGroups.otherRemote.map((branch) => (
                                      <CommandItem
                                        key={`remote-${branch}`}
                                        value={`remotes/${branch}`}
                                        onSelect={() => {
                                          setExistingBranchState((prev) => ({
                                            ...prev,
                                            selectedBranch: `remotes/${branch}`,
                                            worktreeName: slugifyWorktreeName(branch),
                                          }));
                                          setValidation((prev) => ({ ...prev, touched: true }));
                                          setExistingBranchDropdownOpen(false);
                                        }}
                                      >
                                        <span className="typography-small break-all">{branch}</span>
                                      </CommandItem>
                                    ))}
                                  </CommandGroup>
                                </>
                              )}
                            </>
                          )}
                        </CommandList>
                        </Command>
                      </DropdownMenuContent>
                    </DropdownMenu>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 w-8 px-0 shrink-0"
                      onClick={handleFetchBranches}
                      disabled={!canFetchBranches || isLoadingBranches}
                      title={t('session.newWorktree.fetchBranches')}
                    >
                      {isLoadingBranches ? <Icon name="loader-4" className="size-4 animate-spin" /> : <Icon name="refresh" className="size-4" />}
                    </Button>
                  </div>
                </div>
            ) : (
              <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="typography-ui-label text-foreground block font-semibold">
                      {t('session.newWorktree.branchName')}
                    </label>
                    {mode === 'new-branch' && isGitHubConnected && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setGithubDialogOpen(true)}
                        className="gap-1.5 h-7"
                      >
                        <Icon name="github" className="size-4 text-status-success" />
                      {newBranchState.linkedIssue || newBranchState.linkedPr ? t('session.newWorktree.actions.change') : t('session.newWorktree.actions.startFromGitHubIssuePr')}
                      </Button>
                    )}
                  </div>
                  <Input
                    value={newBranchState.branchName}
                    onChange={(e) => {
                      setNewBranchState(prev => ({
                        ...prev,
                        branchName: e.target.value,
                        isSyncingWorktreeName: true,
                        linkedIssue: null,
                        linkedPr: null,
                      }));
                    }}
                    onBlur={() => setValidation(prev => ({ ...prev, touched: true }))}
                    placeholder={t('session.newWorktree.branchNamePlaceholder')}
                    disabled={!!newBranchState.linkedPr}
                    className={cn(
                      'h-8',
                      validation.touched && validation.branchError && 'border-destructive',
                      newBranchState.linkedPr && 'bg-muted text-muted-foreground'
                    )}
                  />
                  {newBranchState.linkedPr && (
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <Icon name="check" className="h-3.5 w-3.5 text-status-success" />
                      <span className="typography-micro">
                        {t('session.newWorktree.usingPrBranch', { branch: newBranchState.linkedPr.head })}
                      </span>
                    </div>
                  )}
                  {newBranchState.linkedIssue && !newBranchState.linkedPr && (
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <Icon name="check" className="h-3.5 w-3.5 text-status-success" />
                      <span className="typography-micro">
                        {t('session.newWorktree.fromIssue', { number: newBranchState.linkedIssue.number, title: newBranchState.linkedIssue.title })}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Worktree Directory */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="typography-ui-label text-foreground font-semibold">
                    {t('session.newWorktree.worktreeDirectory')}
                  </label>
                  {mode !== 'existing-branch' && (
                    <button
                      onClick={() => {
                        const syncedName = slugifyWorktreeName(mode === 'new-branch' ? newBranchState.branchName : '');
                        setNewBranchState(prev => ({
                          ...prev,
                          worktreeName: syncedName,
                          isSyncingWorktreeName: true,
                        }));
                      }}
                      disabled={!newBranchState.branchName || newBranchState.worktreeName === slugifyWorktreeName(newBranchState.branchName)}
                      className={cn(
                        'flex items-center gap-1 typography-micro transition-colors px-1.5 py-0.5 rounded',
                        newBranchState.worktreeName === slugifyWorktreeName(newBranchState.branchName) || !newBranchState.branchName
                          ? 'text-muted-foreground/40 cursor-not-allowed'
                          : 'text-muted-foreground hover:text-foreground hover:bg-muted'
                      )}
                      title={t('session.newWorktree.resetToMatchBranchName')}
                    >
                      <Icon name="refresh" className="h-3 w-3" />
                      <span>{t('session.newWorktree.actions.reset')}</span>
                    </button>
                  )}
                </div>
                <Input
                  value={currentState.worktreeName}
                  onChange={(e) => {
                    if (mode === 'new-branch') {
                      setNewBranchState(prev => ({
                        ...prev,
                        worktreeName: e.target.value,
                        isSyncingWorktreeName: false,
                      }));
                    } else {
                      setExistingBranchState(prev => ({
                        ...prev,
                        worktreeName: e.target.value,
                      }));
                    }
                  }}
                  onBlur={() => setValidation(prev => ({ ...prev, touched: true }))}
                  placeholder={t('session.newWorktree.worktreeDirectoryPlaceholder')}
                  className={cn(
                    'h-8',
                    validation.touched && validation.worktreeError && 'border-destructive'
                  )}
                />
              </div>

              {/* Source Branch - Only for New Branch mode, hide when PR is selected */}
              {mode === 'new-branch' && !newBranchState.linkedPr && (
                <div className="space-y-1.5">
                <label className="typography-ui-label text-foreground block font-semibold">
                  {t('session.newWorktree.sourceBranch')}
                </label>
                  <DropdownMenu open={sourceBranchDropdownOpen} onOpenChange={setSourceBranchDropdownOpen}>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" size="sm" className="h-9 min-w-[220px] max-w-full justify-between gap-2">
                        <span className={cn('truncate', newBranchState.sourceBranch ? 'text-foreground' : 'text-muted-foreground')}>
                            {newBranchState.sourceBranch || t('session.newWorktree.selectSourceBranchPlaceholder')}
                        </span>
                        <Icon name="arrow-down-s" className="h-4 w-4 shrink-0 text-muted-foreground" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" portalToBody className="w-[min(42rem,calc(100vw-2rem))] p-0 max-h-[min(var(--available-height),24rem)] flex flex-col overflow-hidden" ref={sourceBranchDropdownContentRef}>
                      <Command shouldFilter={false}>
                        <CommandInput
                          placeholder={t('session.newWorktree.searchBranches')}
                          value={sourceBranchQuery}
                          onValueChange={setSourceBranchQuery}
                          onKeyDown={stopDropdownTypeahead}
                        />
                        <CommandList disableHorizontal>
                          {renderBranchReadError()}
                          {isLoadingBranches ? (
                            <div className="px-2 py-4 text-center typography-small text-muted-foreground">
                              {t('session.newWorktree.loadingBranches')}
                            </div>
                          ) : !branchReadError && localBranches.length === 0 && remoteBranches.length === 0 ? (
                            <CommandEmpty>{t('session.newWorktree.noBranchesFound')}</CommandEmpty>
                          ) : (
                            <>
                              {hasSourceBranchQuery && hasSourceBranchMatches && (
                                <CommandGroup heading={t('session.newWorktree.matchingBranches')}>
                                  {sourceBranchRankedGroups.matching.map((branch) => (
                                    <CommandItem
                                      key={`${branch.source}-${branch.value}`}
                                      value={branch.value}
                                      onSelect={() => {
                                        recordRecentBranchUsage(projectDirectory, branch.value);
                                        setNewBranchState((prev) => ({ ...prev, sourceBranch: branch.value }));
                                        setSourceBranchDropdownOpen(false);
                                      }}
                                    >
                                      <span className="typography-small break-all">{branch.label}</span>
                                    </CommandItem>
                                  ))}
                                </CommandGroup>
                              )}

                              {hasSourceBranchQuery && !hasSourceBranchMatches && (
                                <div className="px-2 py-1 text-center typography-small text-muted-foreground">
                                  {t('session.newWorktree.noMatchingBranches')}
                                </div>
                              )}

                              {sourceBranchRankedGroups.otherLocal.length > 0 && (
                                <>
                                  {hasSourceBranchQuery && <CommandSeparator />}
                                  <CommandGroup heading={hasSourceBranchQuery ? t('session.newWorktree.otherLocalBranches') : t('session.newWorktree.localBranches')}>
                                    {sourceBranchRankedGroups.otherLocal.map((branch) => (
                                      <CommandItem
                                        key={`local-${branch}`}
                                        value={branch}
                                        onSelect={() => {
                                          setNewBranchState((prev) => ({ ...prev, sourceBranch: branch }));
                                          setSourceBranchDropdownOpen(false);
                                        }}
                                      >
                                        <span className="typography-small break-all">{branch}</span>
                                      </CommandItem>
                                    ))}
                                  </CommandGroup>
                                </>
                              )}

                              {sourceBranchRankedGroups.otherRemote.length > 0 && (
                                <>
                                  {(sourceBranchRankedGroups.otherLocal.length > 0 || hasSourceBranchQuery) && (
                                    <CommandSeparator />
                                  )}
                                  <CommandGroup heading={hasSourceBranchQuery ? t('session.newWorktree.otherRemoteBranches') : t('session.newWorktree.remoteBranches')}>
                                    {sourceBranchRankedGroups.otherRemote.map((branch) => (
                                      <CommandItem
                                        key={`remote-${branch}`}
                                        value={`remotes/${branch}`}
                                        onSelect={() => {
                                          setNewBranchState((prev) => ({ ...prev, sourceBranch: `remotes/${branch}` }));
                                          setSourceBranchDropdownOpen(false);
                                        }}
                                      >
                                        <span className="typography-small break-all">{branch}</span>
                                      </CommandItem>
                                    ))}
                                  </CommandGroup>
                                </>
                              )}
                            </>
                          )}
                        </CommandList>
                      </Command>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  {newBranchState.sourceBranch && (
                    <div className="typography-micro text-muted-foreground">
                      {t('session.newWorktree.newBranchFromSource', { source: newBranchState.sourceBranch })}
                    </div>
                  )}
                </div>
              )}

              {/* Linked Item Preview - Two row minimal display */}
              {(newBranchState.linkedIssue || newBranchState.linkedPr) && mode === 'new-branch' && (
                <div className="mt-2 px-2 py-1.5 rounded bg-muted/30">
                  {/* Row 1: Type, number, title, actions */}
                  <div className="flex items-center gap-2">
                    <Icon name="github" className="h-3.5 w-3.5 text-status-success shrink-0" />
                    
                    {newBranchState.linkedIssue && (
                      <span className="typography-micro text-muted-foreground shrink-0">
                        {t('session.newWorktree.issueNumber', { number: newBranchState.linkedIssue.number })}
                      </span>
                    )}
                    {newBranchState.linkedPr && (
                      <span className="typography-micro text-muted-foreground shrink-0">
                        {t('session.newWorktree.prNumber', { number: newBranchState.linkedPr.number })}
                      </span>
                    )}
                    
                    <span className="typography-micro text-foreground truncate flex-1">
                      {newBranchState.linkedIssue?.title || newBranchState.linkedPr?.title}
                    </span>
                    
                    <a
                      href={newBranchState.linkedIssue?.url || newBranchState.linkedPr?.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-muted-foreground hover:text-foreground shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Icon name="external-link" className="h-3 w-3" />
                    </a>
                    
                    <button
                      onClick={handleClearLinkedItem}
                      className="text-muted-foreground hover:text-foreground shrink-0 p-0.5 rounded hover:bg-muted transition-colors"
                    >
                      <Icon name="close" className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  
                  {/* Row 2: PR branch info + diff indicator */}
                  {newBranchState.linkedPr && (
                    <div className="flex items-center gap-2 mt-0.5 pl-5">
                      <span className="typography-micro text-muted-foreground">
                        {newBranchState.linkedPr.head} → {newBranchState.linkedPr.base}
                      </span>
                      {newBranchState.includePrDiff && (
                        <span className="typography-micro px-1 py-0.5 rounded bg-status-success/10 text-status-success">
                          {t('session.newWorktree.includeDiffBadge')}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <DialogFooter className="mt-1 flex items-center justify-between">
              {scopeLoadError}
              {/* Validation error - inline with buttons */}
              <div className="flex items-center gap-1.5 text-destructive">
                {validation.touched && (validation.branchError || validation.worktreeError) && (
                  <>
                    <Icon name="error-warning" className="h-3.5 w-3.5" />
                    <span className="typography-micro">
                      {validation.branchError || validation.worktreeError}
                    </span>
                  </>
                )}
              </div>
              
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                  disabled={isCreating}
                >
                  {t('session.newWorktree.actions.cancel')}
                </Button>
                <Button
                  size="sm"
                  onClick={handleCreate}
                  disabled={!canCreate || isCreating}
                  className="gap-1.5"
                >
                  {isCreating && <Icon name="loader-4" className="h-3.5 w-3.5 animate-spin" />}
                  {isCreating ? t('session.newWorktree.actions.creating') : t('session.newWorktree.actions.createWorktree')}
                </Button>
              </div>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      <GitHubIntegrationDialog
        projectId={activeProject?.id}
        open={githubDialogOpen}
        onOpenChange={setGithubDialogOpen}
        onSelect={handleGitHubSelect}
      />
    </>
  );
}
