import React from 'react';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { MobileResizableSheet } from '@/components/ui/MobileResizableSheet';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { cn, formatPathForDisplay } from '@/lib/utils';
import type { RemoteHost } from '@/lib/remote-projects/types';
import type { RecentRepository } from '@/queries/recentRepositoryQueries';
import { normalizeDirectoryKey } from '@/lib/pathNormalization';

/** One presentation owner for local and remote directory selection. */
export function DirectoryExplorerSurface({ open, onOpenChange, mobile, origin, children, footer, trailing, hints, initialFocus, error, title: titleOverride, stacked }: {
  open: boolean; onOpenChange(open: boolean): void; mobile: boolean;
  /** Opened above another dialog: its scrim would gray the thin glass fill, so use the solid elevated fill. */
  stacked?: boolean;
  origin?: { x: number; y: number };
  children: React.ReactNode; footer: React.ReactNode; trailing?: React.ReactNode;
  hints?: React.ReactNode; initialFocus?: false;
  error?: string;
  title?: string;
}) {
  const { t } = useI18n();
  const title = titleOverride ?? t('directoryExplorerDialog.title');
  const headerActions = (trailing || error) ? (
    <div className="flex min-w-0 shrink-0 items-center gap-2">
      {trailing}
      {error ? <DirectoryErrorIndicator message={error} /> : null}
    </div>
  ) : null;
  if (mobile) return <MobileResizableSheet id="mobile-directory-explorer-sheet" open={open} onOpenChange={onOpenChange}
    title={<h2 className="yuri-directory-title truncate text-foreground">{title}</h2>} trailing={headerActions}
    ariaLabel={title} closeAriaLabel={t('mobile.surface.closeAria')} resizeAriaLabel={t('mobile.sessions.sheet.resizeAria')}
    initiallyExpanded className="yuri-directory-mobile">
    {children}<div className="yuri-directory-footer">{hints}{footer}</div>
  </MobileResizableSheet>;
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent presentation="picker" className={cn('yuri-directory-dialog', stacked && 'yuri-directory-dialog--stacked')} initialFocus={initialFocus}
      data-source-motion={origin ? '' : undefined}
      style={origin ? { transformOrigin: `calc(${origin.x}px - 50vw + 50%) calc(${origin.y}px - 10vh)` } : undefined}>
      <DialogHeader className="yuri-directory-header">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <DialogTitle className="yuri-directory-title truncate">{title}</DialogTitle>{headerActions}
        </div>
      </DialogHeader>
      {children}<DialogFooter className="yuri-directory-footer">{hints}{footer}</DialogFooter>
    </DialogContent>
  </Dialog>;
}

function DirectoryErrorIndicator({ message, children }: { message?: string; children?: React.ReactNode }) {
  return <span className="yuri-directory-status-slot" aria-hidden={!message && !children ? true : undefined}>
    {message ? <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-[var(--status-error)] hover:text-[var(--status-error)]" aria-label={message}>
          <Icon name="error-warning" className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={4} positionerClassName="z-[70]" className="max-w-[min(24rem,calc(100vw-2rem))] whitespace-pre-wrap break-words text-left">{message}</TooltipContent>
    </Tooltip> : children}
  </span>;
}

export function DirectoryHostPicker({ hosts, selectedId, onSelect }: {
  hosts: RemoteHost[]; selectedId: string; onSelect(id: string): void;
}) {
  const { t } = useI18n();
  if (hosts.length === 0) return <div className="yuri-directory-host yuri-directory-host-local" data-directory-local-host>
    <Icon name="computer" className="size-3.5 shrink-0 text-muted-foreground" />
    <span>{t('remoteProjects.local')}</span>
  </div>;
  return <div className="yuri-directory-host">
    <Icon name="computer" className="size-3.5 text-muted-foreground" />
    <select aria-label={t('remoteProjects.machine')} value={selectedId} onChange={(event) => onSelect(event.target.value)}>
      <option value="">{t('remoteProjects.local')}</option>
      {hosts.map((host) => <option key={host.id} value={host.id} disabled={host.state === 'unauthorized' || host.state === 'incompatible'}>
        {host.name}
      </option>)}
    </select>
    <Icon name="arrow-down-s" className="size-3.5 text-muted-foreground" />
  </div>;
}

export function DirectoryRecentRepositories({ repositories, home, selected, onSelect, foldersVisible, onToggleFolders, disabled }: {
  repositories: readonly RecentRepository[]; home: string; selected: string;
  onSelect(path: string): void; foldersVisible: boolean; onToggleFolders(): void; disabled: boolean;
}) {
  const { t } = useI18n();
  const root = normalizeDirectoryKey(home);
  const selectedKey = normalizeDirectoryKey(selected);
  return <>
    <h3 className="yuri-directory-section-title">{t('directoryExplorerDialog.browse.recentRepositories')}</h3>
    {repositories.map((repo, index) => {
      const path = normalizeDirectoryKey(repo.path);
      const separator = path.lastIndexOf('/');
      const parent = path.slice(0, separator) || '/';
      const parentLabel = formatPathForDisplay(parent, root);
      const active = selectedKey === path;
      return <div className={cn('yuri-directory-row', active ? 'bg-interactive-selection' : 'hover:bg-interactive-hover/50')} key={repo.path}>
        <button type="button" className="yuri-directory-entry yuri-directory-repo" data-recent-repository aria-pressed={active}
          disabled={disabled} onClick={() => onSelect(repo.path)} title={repo.path} onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const next = index + (event.key === 'ArrowDown' ? 1 : -1);
            event.currentTarget.closest('.yuri-directory-list')?.querySelectorAll<HTMLButtonElement>('[data-recent-repository]')[next]?.focus();
          }}>
          <Icon name="folder-6" className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="yuri-directory-name truncate text-foreground">{path.slice(separator + 1)}</span>
            <span className="yuri-directory-repo-meta truncate font-mono text-muted-foreground">{parentLabel}</span>
          </span>
          <span className="yuri-directory-branch yuri-directory-repo-meta flex min-w-0 items-center gap-1 font-mono text-muted-foreground" title={repo.branch}>
            <Icon name="git-branch" className="size-3 shrink-0" /><span className="truncate">{repo.branch}</span>
          </span>
          <span className="flex size-3.5 shrink-0 items-center justify-center">{active && <Icon name="check" className="size-3.5" />}</span>
        </button>
      </div>;
    })}
    <div className="yuri-directory-row hover:bg-interactive-hover/50">
      <button type="button" className="yuri-directory-entry text-muted-foreground hover:text-foreground" aria-expanded={foldersVisible}
        disabled={disabled} onClick={onToggleFolders}>
        <Icon name="folder-open" className="size-4 shrink-0" />
        <span className="yuri-directory-name flex-1">{t('directoryExplorerDialog.browse.openFolders')}</span>
        <Icon name={foldersVisible ? 'arrow-down-s' : 'arrow-right-s'} className="size-3.5" />
      </button>
    </div>
  </>;
}
