import React from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import type { SetupTourStep } from '@/stores/useSetupTourStore';
import { cn } from '@/lib/utils';

type StageItem =
  | { kind: 'tour'; step: SetupTourStep; label: string }
  | { kind: 'opencode'; label: string };

export function TourStageHeader({
  activeStage,
  showConnectionStep = true,
  includeOpenCodeStep = false,
  openCodeReady = true,
  disabled = false,
  onSelectTourStep,
  onSelectOpenCodeStep,
}: {
  activeStage: SetupTourStep | 'opencode';
  showConnectionStep?: boolean;
  includeOpenCodeStep?: boolean;
  openCodeReady?: boolean;
  disabled?: boolean;
  onSelectTourStep: (step: SetupTourStep) => void;
  onSelectOpenCodeStep?: () => void;
}): React.ReactElement {
  const { t } = useI18n();

  const stages: StageItem[] = [
    { kind: 'tour', step: 0, label: t('tour.welcome') },
    ...(includeOpenCodeStep ? [{ kind: 'opencode' as const, label: 'OpenCode' }] : []),
    { kind: 'tour', step: 1, label: t('tour.models') },
    { kind: 'tour', step: 2, label: t('tour.plugins') },
    ...(showConnectionStep ? [{ kind: 'tour' as const, step: 3 as const, label: t('tour.connect') }] : []),
    { kind: 'tour', step: 4, label: t('tour.ready') },
  ];

  const activeIndex = Math.max(
    0,
    stages.findIndex((item) =>
      activeStage === 'opencode'
        ? item.kind === 'opencode'
        : item.kind === 'tour' && item.step === activeStage,
    ),
  );
  const stageCount = stages.length;
  const stageNumber = activeIndex + 1;

  return (
    <header className="yuri-tour-header relative z-10">
      <div
        className="yuri-tour-prog"
        role="progressbar"
        aria-label={t('tour.welcomeTitle')}
        aria-valuemin={1}
        aria-valuemax={stageCount}
        aria-valuenow={stageNumber}
      >
        <i style={{ width: `${(stageNumber / stageCount) * 100}%` }} />
      </div>
      <nav
        className={cn(
          'yuri-tour-stage-nav',
          stageCount === 6 ? 'is-six' : showConnectionStep ? 'is-five' : 'is-four',
        )}
        aria-label={t('tour.welcomeTitle')}
      >
        {stages.map((item, index) => {
          const active = index === activeIndex;
          const completed = index < activeIndex;
          const lockedAhead = activeStage === 'opencode' && item.kind === 'tour' && item.step > 0;
          const openCodeDone = item.kind === 'opencode' && openCodeReady;
          const tabDisabled = disabled || lockedAhead || openCodeDone;
          const key = item.kind === 'opencode' ? 'opencode' : `tour-${item.step}`;

          return (
            <Button
              key={key}
              variant="ghost"
              size="sm"
              disabled={tabDisabled}
              aria-current={active ? 'step' : undefined}
              className={cn(
                'yuri-tour-stage-tab',
                active && 'is-active',
                completed && 'is-completed',
              )}
              onClick={() => {
                if (item.kind === 'opencode') {
                  onSelectOpenCodeStep?.();
                } else {
                  onSelectTourStep(item.step);
                }
              }}
            >
              <span
                className="yuri-tour-stage-num font-mono tabular-nums"
                aria-hidden="true"
              >
                {String(index + 1).padStart(2, '0')}
              </span>
              <span className="yuri-tour-stage-label">{item.label}</span>
            </Button>
          );
        })}
      </nav>
    </header>
  );
}
