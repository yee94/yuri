import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from "@/components/icon/Icon";
import type { GitMergeInProgress, GitRebaseInProgress } from '@/lib/api/types';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

const TONE_STYLES = {
  info: {
    card: 'border-[color-mix(in_srgb,var(--status-info)_16%,var(--border))] bg-[color-mix(in_srgb,var(--status-info)_9%,var(--background))]',
    badge:
      'bg-[color-mix(in_srgb,var(--status-info)_16%,var(--background))] text-[color-mix(in_srgb,var(--status-info)_78%,var(--foreground))] ring-1 ring-inset ring-[color-mix(in_srgb,var(--status-info)_20%,transparent)]',
  },
  warning: {
    card: 'border-[color-mix(in_srgb,var(--status-warning)_28%,var(--border))] bg-[color-mix(in_srgb,var(--status-warning)_14%,var(--background))]',
    badge:
      'bg-[color-mix(in_srgb,var(--status-warning)_28%,var(--background))] text-[color-mix(in_srgb,var(--status-warning)_45%,var(--foreground))] ring-1 ring-inset ring-[color-mix(in_srgb,var(--status-warning)_32%,transparent)]',
  },
} as const;

interface InProgressOperationBannerProps {
  mergeInProgress: GitMergeInProgress | null | undefined;
  rebaseInProgress: GitRebaseInProgress | null | undefined;
  onContinue: () => Promise<void>;
  onAbort: () => Promise<void>;
  onResolveWithAI?: () => void;
  hasUnresolvedConflicts?: boolean;
  isLoading?: boolean;
}

export const InProgressOperationBanner: React.FC<InProgressOperationBannerProps> = ({
  mergeInProgress,
  rebaseInProgress,
  onContinue,
  onAbort,
  onResolveWithAI,
  hasUnresolvedConflicts = false,
  isLoading = false,
}) => {
  const { t } = useI18n();
  const [processingAction, setProcessingAction] = React.useState<'continue' | 'abort' | null>(null);

  // Only show banner if we have actual in-progress operation data
  const hasMergeInProgress = mergeInProgress && mergeInProgress.head;
  const hasRebaseInProgress = rebaseInProgress && (rebaseInProgress.headName || rebaseInProgress.onto);
  const operation = hasMergeInProgress ? 'merge' : hasRebaseInProgress ? 'rebase' : null;
  
  if (!operation) {
    return null;
  }

  const handleContinue = async () => {
    setProcessingAction('continue');
    try {
      await onContinue();
    } finally {
      setProcessingAction(null);
    }
  };

  const handleAbort = async () => {
    setProcessingAction('abort');
    try {
      await onAbort();
    } finally {
      setProcessingAction(null);
    }
  };

  const isProcessing = processingAction !== null;

  const operationLabel = operation === 'merge' ? t('gitView.operation.merge') : t('gitView.operation.rebase');
  const operationIconName = operation === 'merge' ? 'git-merge' : 'git-branch';

  // Build description
  let description = '';
  if (mergeInProgress) {
    description = mergeInProgress.message 
      ? t('gitView.operation.mergingMessage', { message: mergeInProgress.message })
      : t('gitView.operation.mergeInProgressWithHead', { head: mergeInProgress.head });
  } else if (rebaseInProgress) {
    description = rebaseInProgress.headName 
      ? t('gitView.operation.rebasingOnto', { headName: rebaseInProgress.headName, onto: rebaseInProgress.onto || '' })
      : t('gitView.operation.rebaseInProgress');
  }

  const tone = hasUnresolvedConflicts ? TONE_STYLES.warning : TONE_STYLES.info;

  return (
    <div
      className={cn(
        'shrink-0 mx-2 mt-1.5 mb-0.5 rounded-lg border px-2.5 py-1.5',
        tone.card,
      )}
    >
      <div className="flex items-start gap-2 min-w-0">
        <span
          className={cn(
            'mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md',
            tone.badge,
          )}
        >
          <Icon name={operationIconName} className="size-3.5" />
        </span>

        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium leading-4 text-foreground truncate">
            {t('gitView.operation.inProgressTitle', { operation: operationLabel })}
          </p>
          {description && (
            <p
              className="mt-0.5 text-[11px] leading-[15px] text-muted-foreground truncate"
              title={description}
            >
              {description}
            </p>
          )}
          {hasUnresolvedConflicts && (
            <p className="mt-1 text-[11px] leading-[15px] text-foreground">
              {t('gitView.operation.resolveConflictsHint')}
            </p>
          )}
        </div>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center justify-end gap-x-1.5 gap-y-1">
        {processingAction !== 'continue' && (
          <Button
            variant="ghost"
            size="xs"
            onClick={handleAbort}
            disabled={isProcessing || isLoading}
            className="text-xs text-muted-foreground hover:text-foreground"
          >
            {processingAction === 'abort' ? (
              <Icon name="loader-4" className="size-3.5 animate-spin" />
            ) : (
              <Icon name="close" className="size-3.5" />
            )}
            {t('gitView.operation.abort')}
          </Button>
        )}

        {hasUnresolvedConflicts && onResolveWithAI && (
          <Button
            variant="default"
            size="xs"
            onClick={onResolveWithAI}
            disabled={isProcessing || isLoading}
            className="text-xs"
          >
            <Icon name="sparkling" className="size-3.5" />
            {t('gitView.operation.resolveWithAi')}
          </Button>
        )}

        {!hasUnresolvedConflicts && (
          <Button
            variant="default"
            size="xs"
            onClick={handleContinue}
            disabled={isProcessing || isLoading}
            className="text-xs"
          >
            {processingAction === 'continue' ? (
              <Icon name="loader-4" className="size-3.5 animate-spin" />
            ) : (
              <Icon name="check" className="size-3.5" />
            )}
            {t('gitView.operation.continue')}
          </Button>
        )}
      </div>
    </div>
  );
};
