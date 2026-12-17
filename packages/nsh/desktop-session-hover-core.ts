import {
  getWorkspaceDisplayLabel,
  getWorkspacePaths,
  isWorkspaceId,
  normalizeWorkspacePath,
} from '../ui/src/lib/workspacePaths';
import type { SessionCheckout, SessionYuriWorktreeMetadata } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { resolveModelDisplayName, type DesktopCatalogModel } from './desktop-model-catalog';
import type { Connection, Project } from './model';

const SENSITIVE_QUERY_KEY = /(?:^|[_-])(?:token|secret|key|auth|password|pass|code|ticket|session|sig|signature)$/i;
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

export type DesktopSessionHoverModel = Readonly<{
  sessionId: string;
  title: string;
  time: string;
  project: Project | undefined;
  projectLabel: string;
  isMultiPathWorkspace: boolean;
  branchDisplay: string | null;
  pathLines: readonly string[];
  hostLabel: string | null;
  model: Readonly<{ providerID: string; id: string; label: string }> | null;
}>;

export type DesktopSessionHoverInput = Readonly<{
  sessionId: string;
  title: string;
  time: string;
  directory?: string | null;
  projectId?: string | null;
  projectLabel?: string | null;
  indexedWorkspaceId?: string | null;
  liveWorkspaceId?: string | null;
  projects?: readonly Project[];
  checkout?: SessionCheckout | null;
  worktree?: Pick<SessionYuriWorktreeMetadata, 'branch' | 'name' | 'path' | 'worktreeRoot'> | null;
  branch?: string | null;
  currentBranch?: string | null;
  model?: { providerID?: string | null; id?: string | null } | null;
  directoryCatalog?: readonly DesktopCatalogModel[] | null;
  connection?: Pick<Connection, 'id' | 'label' | 'url' | 'transport'> | null;
  remoteHostLabel?: string | null;
  remoteWorkspacePaths?: readonly string[] | null;
  localHostLabel: string;
  detachedHeadLabel: string;
}>;

/**
 * Redacts embedded credentials and sensitive query parameters when a host label is a URL,
 * matching Electron's `redactSensitiveUrl` without relying on browser-only globals.
 */
export function redactDesktopHostLabel(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  if (!URL_SCHEME_PATTERN.test(trimmed)) return trimmed;

  const schemeEnd = trimmed.indexOf('://') + 3;
  const hashIndex = trimmed.indexOf('#', schemeEnd);
  const withoutHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const hashPart = hashIndex >= 0 ? trimmed.slice(hashIndex) : '';
  const queryIndex = withoutHash.indexOf('?', schemeEnd);
  const basePart = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const queryPart = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';

  const slashIndex = basePart.indexOf('/', schemeEnd);
  const authority = slashIndex >= 0 ? basePart.slice(schemeEnd, slashIndex) : basePart.slice(schemeEnd);
  const pathPart = slashIndex >= 0 ? basePart.slice(slashIndex) : '';
  const atIndex = authority.lastIndexOf('@');
  const cleanAuthority = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
  const cleanBase = `${basePart.slice(0, schemeEnd)}${cleanAuthority}${pathPart}`;

  if (!queryPart) return `${cleanBase}${hashPart}`;

  const cleanParams = queryPart
    .split('&')
    .map(segment => {
      if (!segment) return segment;
      const eqIndex = segment.indexOf('=');
      const rawKey = eqIndex >= 0 ? segment.slice(0, eqIndex) : segment;
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // Keep raw key if malformed percent-encoding.
      }
      return SENSITIVE_QUERY_KEY.test(decodedKey) ? `${rawKey}=%5BREDACTED%5D` : segment;
    })
    .join('&');

  return `${cleanBase}?${cleanParams}${hashPart}`;
}

export function resolveDesktopHostLabel(
  connection: Pick<Connection, 'id' | 'label' | 'url' | 'transport'> | null | undefined,
  localHostLabel: string,
): string | null {
  if (!connection) return null;
  if (connection.id === 'local') return localHostLabel;
  return redactDesktopHostLabel(connection.label) || null;
}

/** Sidebar horizontal chrome outside session row triggers: outer (8 + 10) + list/shelf (10 + 10). */
export const DESKTOP_SIDEBAR_ROW_HORIZONTAL_INSET = 38;
const DESKTOP_SESSION_HOVER_VISUAL_GAP = 14;

/**
 * Computes the horizontal `HoverCard` offset (in root-view points) so the floating detail card
 * clears the sidebar's right glass border across `<DesktopZoomViewport>` zoom levels.
 *
 * - Patched native hosts (`scaledOverlayAnchors === true`) already scale anchored overlay bounds
 *   by the enclosing scroll zoom in `nsh-core`, so only the zoomed visual gap is needed.
 * - Unpatched hosts (legacy desktop binaries receiving a JS-only OTA or the upstream `nsh test`
 *   CLI) compute `anchor.right = localX * zoom + localWidth` without scaling `localWidth`;
 *   compensating by `triggerWidth * (zoom - 1)` places the card at the same root-view x.
 */
export function computeDesktopSessionHoverOffset(input: {
  zoomFactor: number;
  sidebarWidth: number;
  scaledOverlayAnchors: boolean;
}): number {
  const z = Number.isFinite(input.zoomFactor) && input.zoomFactor > 0 ? input.zoomFactor : 1;
  const visualGap = DESKTOP_SESSION_HOVER_VISUAL_GAP * z;
  if (input.scaledOverlayAnchors || Math.abs(z - 1) < 1e-4) {
    return Math.round(visualGap);
  }
  const triggerWidth = Math.max(0, input.sidebarWidth - DESKTOP_SIDEBAR_ROW_HORIZONTAL_INSET);
  return Math.round(triggerWidth * (z - 1) + visualGap);
}

/**
 * Pure resolution for the desktop sidebar session hover card, matching Electron `SessionHoverDetails`.
 * Reads only already-loaded metadata — never fetches transcripts or probes Git/Hosts.
 */
export function resolveDesktopSessionHoverModel(input: DesktopSessionHoverInput): DesktopSessionHoverModel {
  const isRemote = typeof input.remoteHostLabel === 'string' && input.remoteHostLabel.trim().length > 0;
  const findLocalProject = (id?: string | null) =>
    id && input.projects ? input.projects.find(candidate => candidate.id === id) : undefined;

  let workspace: Project | undefined;
  if (!isRemote) {
    const rowProject = findLocalProject(input.projectId);
    // The tree's workspace owns the row even when its live session snapshot only names the executing project.
    if (rowProject && (isWorkspaceId(rowProject.id) || (rowProject.paths?.length ?? 0) > 1)) {
      workspace = rowProject;
    } else {
      const indexedWorkspace = findLocalProject(input.indexedWorkspaceId);
      if (indexedWorkspace) {
        workspace = indexedWorkspace;
      } else {
        const liveWorkspace = findLocalProject(input.liveWorkspaceId);
        if (liveWorkspace && (isWorkspaceId(liveWorkspace.id) || (liveWorkspace.paths?.length ?? 0) > 1)) {
          workspace = liveWorkspace;
        } else {
          workspace = rowProject ?? liveWorkspace;
        }
      }
    }
  }

  const attachedPaths = isRemote
    ? (input.remoteWorkspacePaths ?? []).map(p => normalizeWorkspacePath(p)).filter(Boolean)
    : getWorkspacePaths(workspace);
  const workspacePaths = attachedPaths.length > 1 ? attachedPaths : null;
  const projectLabel = workspace
    ? (workspace.label?.trim() || workspace.name?.trim() || getWorkspaceDisplayLabel(workspace) || '').trim()
    : (input.projectLabel?.trim() || '');

  const rawDir = input.directory?.trim() || '';
  const rawWorktreePath = input.worktree?.path?.trim() || '';
  const absolutePath = (input.checkout ? rawDir : rawWorktreePath || rawDir) || null;
  const checkoutDirectory = absolutePath ? normalizeWorkspacePath(absolutePath) : null;

  const currentBranch = !isRemote ? input.currentBranch?.trim() || undefined : undefined;
  const savedBranch = (input.worktree ? input.worktree.branch : input.branch)?.trim() || '';
  const branchDisplay = input.checkout
    ? (input.checkout.branch ?? input.detachedHeadLabel)
    : currentBranch === 'HEAD'
      ? input.detachedHeadLabel
      : currentBranch || (savedBranch === 'HEAD' ? null : savedBranch) || null;

  const pathLines: string[] = [
    ...(workspacePaths ?? []),
    ...(absolutePath && checkoutDirectory && !workspacePaths?.includes(checkoutDirectory) ? [absolutePath] : []),
  ];

  const hostLabel = isRemote
    ? input.remoteHostLabel!.trim()
    : resolveDesktopHostLabel(input.connection, input.localHostLabel);

  const modelId = input.model?.id?.trim() || '';
  const providerId = input.model?.providerID?.trim() || '';
  const model = modelId
    ? {
        providerID: providerId,
        id: modelId,
        label: isRemote
          ? resolveModelDisplayName(providerId || undefined, modelId, []) || modelId
          : resolveModelDisplayName(providerId || undefined, modelId, input.directoryCatalog ?? []) || modelId,
      }
    : null;

  return {
    sessionId: input.sessionId,
    title: input.title,
    time: input.time,
    project: workspace,
    projectLabel,
    isMultiPathWorkspace: Boolean(workspacePaths),
    branchDisplay,
    pathLines,
    hostLabel,
    model,
  };
}
