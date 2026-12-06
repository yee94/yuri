import React from 'react';
import { useEvent } from '@reactuses/core';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import type { MagpieRefreshTarget } from '@/lib/quota/magpieRefresh';
import { useQuotaStore } from '@/stores/useQuotaStore';

interface MagpieQuotaRefreshButtonProps {
  label: string;
  refreshing: boolean;
  disabled?: boolean;
  size?: 'card' | 'account';
  className?: string;
  onRefresh: () => void;
}

export const MagpieQuotaRefreshButton: React.FC<MagpieQuotaRefreshButtonProps> = ({
  label,
  refreshing,
  disabled = false,
  size = 'card',
  className,
  onRefresh,
}) => (
  <button
    type="button"
    data-usage-refresh-btn="true"
    aria-label={label}
    title={label}
    disabled={disabled || refreshing}
    onPointerDown={(event) => event.stopPropagation()}
    onClick={(event) => {
      event.stopPropagation();
      if (!disabled && !refreshing) onRefresh();
    }}
    className={cn(
      'inline-flex shrink-0 items-center justify-center text-muted-foreground/60 transition-colors',
      'group-hover/usage:text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
      size === 'account' ? 'h-5 w-5 rounded' : 'h-6 w-6 rounded-md',
      refreshing && 'cursor-default text-foreground',
      disabled && !refreshing && 'cursor-not-allowed opacity-45',
      className,
    )}
  >
    <Icon
      name="refresh"
      className={cn(
        size === 'account' ? 'h-3 w-3' : 'h-3.5 w-3.5',
        refreshing && 'animate-spin',
      )}
    />
  </button>
);

const EMPTY_REFRESHING_MAGPIE_ITEMS: Record<string, boolean> = {};

export function useMagpieQuotaRefreshAction() {
  const refreshingMagpieKeys = useQuotaStore((state) => state.isRefreshingMagpieItem ?? EMPTY_REFRESHING_MAGPIE_ITEMS);
  const refreshItem = useEvent(async (target: MagpieRefreshTarget) => {
    const ok = await useQuotaStore.getState().refreshMagpieItem(target);
    if (!ok) {
      const error = useQuotaStore.getState().magpieError;
      if (error) toast.error(error);
    }
  });
  return { refreshingMagpieKeys, refreshItem };
}
