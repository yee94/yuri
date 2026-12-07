import React from 'react';
import { useDocumentVisibility, useEvent, useInterval, useMediaQuery } from '@reactuses/core';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { YuriLogo } from '@/components/ui/YuriLogo';
import { useI18n, type I18nKey } from '@/lib/i18n';
import { cn } from '@/lib/utils';

type TheaterCardState = 'idle' | 'run' | 'done';

interface TheaterCardFrame {
  state: TheaterCardState;
  taskKey: I18nKey;
}

interface TheaterFrame {
  act: 0 | 1 | 2;
  captionKey: I18nKey;
  pulse: 'a' | 'b' | 'c' | 'bc';
  cards: [TheaterCardFrame, TheaterCardFrame, TheaterCardFrame];
}

const THEATER_ACTS: readonly { act: 0 | 1 | 2; labelKey: I18nKey; startIdx: number }[] = [
  { act: 0, labelKey: 'tour.theaterActMessages', startIdx: 0 },
  { act: 1, labelKey: 'tour.theaterActBrowser', startIdx: 2 },
  { act: 2, labelKey: 'tour.theaterActVoice', startIdx: 3 },
];

const THEATER_FRAMES: readonly TheaterFrame[] = [
  {
    act: 0,
    captionKey: 'tour.theaterCaption0',
    pulse: 'b',
    cards: [
      { state: 'done', taskKey: 'tour.connectNodeChannelsSub' },
      { state: 'run', taskKey: 'tour.profileDesc' },
      { state: 'idle', taskKey: 'tour.egoLiteDesc' },
    ],
  },
  {
    act: 0,
    captionKey: 'tour.theaterCaption1',
    pulse: 'a',
    cards: [
      { state: 'done', taskKey: 'tour.cueDesc' },
      { state: 'done', taskKey: 'tour.eficyDesc' },
      { state: 'idle', taskKey: 'tour.egoLiteDesc' },
    ],
  },
  {
    act: 1,
    captionKey: 'tour.theaterCaption2',
    pulse: 'c',
    cards: [
      { state: 'done', taskKey: 'tour.connectNodeChannels' },
      { state: 'run', taskKey: 'tour.connectNodeLocal' },
      { state: 'run', taskKey: 'tour.egoLiteDesc' },
    ],
  },
  {
    act: 2,
    captionKey: 'tour.theaterCaption3',
    pulse: 'bc',
    cards: [
      { state: 'done', taskKey: 'tour.voiceCardTitle' },
      { state: 'done', taskKey: 'tour.connectNodeLocal' },
      { state: 'run', taskKey: 'tour.voiceCardDesc' },
    ],
  },
];

const CARD_SLOTS: readonly { icon: IconName; titleKey: I18nKey }[] = [
  { icon: 'chat-4', titleKey: 'tour.theaterActMessages' },
  { icon: 'folder', titleKey: 'tour.connectNodeLocal' },
  { icon: 'compass-3', titleKey: 'tour.theaterActBrowser' },
];

export function TourCapabilitiesTheater({ paused = false }: { paused?: boolean } = {}): React.ReactElement {
  const { t } = useI18n();
  const gradientId = React.useId();
  const [frameIdx, setFrameIdx] = React.useState(0);
  const [userPaused, setUserPaused] = React.useState(false);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)', false);
  const visible = useDocumentVisibility('visible') !== 'hidden';

  const shouldTick = visible && !paused && !userPaused && !reducedMotion;

  const advanceFrame = useEvent(() => {
    setFrameIdx((prev) => (prev + 1) % THEATER_FRAMES.length);
  });

  useInterval(advanceFrame, shouldTick ? 2600 : null);

  const togglePaused = useEvent(() => {
    setUserPaused((prev) => !prev);
  });

  const frame = THEATER_FRAMES[frameIdx % THEATER_FRAMES.length];
  const showFlowDots = shouldTick;
  const thirdCardIcon: IconName = frame.act === 2 ? 'mic' : 'compass-3';
  const thirdCardTitleKey: I18nKey = frame.act === 2 ? 'tour.theaterActVoice' : 'tour.theaterActBrowser';

  const pauseLabel = t(userPaused ? 'chat.goal.action.resume' : 'chat.goal.action.pause');

  return (
    <div className="yuri-tour-theater">
      <div className="yuri-tour-theater-top">
        <div className="yuri-tour-acts-inline" role="group" aria-label={t('tour.theaterDemo')}>
          {THEATER_ACTS.map((item) => {
            const active = frame.act === item.act;
            return (
              <button
                key={item.act}
                type="button"
                aria-pressed={active}
                className={cn('yuri-tour-act-btn', active && 'is-active')}
                onClick={() => setFrameIdx(item.startIdx)}
              >
                {t(item.labelKey)}
              </button>
            );
          })}
        </div>
        <div className="yuri-tour-inline-flex">
          <span className="yuri-tour-demo-label">{t('tour.theaterDemo')}</span>
          <button
            type="button"
            className="yuri-tour-demo-pause"
            onClick={togglePaused}
            aria-label={pauseLabel}
            aria-pressed={userPaused}
            title={pauseLabel}
          >
            <Icon name={userPaused ? 'play' : 'pause'} className="size-2.5" />
          </button>
        </div>
      </div>

      <div className="yuri-tour-theater-hub">
        <span className="yuri-tour-hub-mark" aria-hidden="true">
          <YuriLogo width={17} height={17} />
        </span>
        <div key={frameIdx} className="yuri-tour-hub-caption">
          {t(frame.captionKey)}
        </div>
      </div>

      <svg
        className="yuri-tour-theater-lines"
        viewBox="0 0 600 32"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradientId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="var(--yt-cyan, var(--status-info))" />
            <stop offset="55%" stopColor="var(--yt-indigo, var(--primary-base))" />
            <stop offset="100%" stopColor="var(--yt-violet, var(--surface-foreground))" stopOpacity="0.88" />
          </linearGradient>
        </defs>
        <path
          d="M286 2 C258 18 144 14 100 30"
          className={cn('yuri-tour-wire', frame.pulse === 'a' && 'is-hot')}
          style={frame.pulse === 'a' ? { stroke: `url(#${gradientId})` } : undefined}
        />
        <path
          d="M300 2 L300 30"
          className={cn('yuri-tour-wire', (frame.pulse === 'b' || frame.pulse === 'bc') && 'is-hot')}
          style={frame.pulse === 'b' || frame.pulse === 'bc' ? { stroke: `url(#${gradientId})` } : undefined}
        />
        <path
          d="M314 2 C342 18 456 14 500 30"
          className={cn('yuri-tour-wire', (frame.pulse === 'c' || frame.pulse === 'bc') && 'is-hot')}
          style={frame.pulse === 'c' || frame.pulse === 'bc' ? { stroke: `url(#${gradientId})` } : undefined}
        />
        {showFlowDots && frame.pulse === 'a' && (
          <circle r="2.8" fill="var(--yt-cyan, var(--status-info))" className="yuri-tour-fiber-dot">
            <animateMotion dur="1s" repeatCount="indefinite" path="M286 2 C258 18 144 14 100 30" />
          </circle>
        )}
        {showFlowDots && (frame.pulse === 'b' || frame.pulse === 'bc') && (
          <circle r="2.8" fill="var(--yt-cyan, var(--status-info))" className="yuri-tour-fiber-dot">
            <animateMotion dur="0.9s" repeatCount="indefinite" path="M300 2 L300 30" />
          </circle>
        )}
        {showFlowDots && (frame.pulse === 'c' || frame.pulse === 'bc') && (
          <circle r="2.8" fill="var(--yt-violet, var(--primary-base))" className="yuri-tour-fiber-dot">
            <animateMotion dur="1s" repeatCount="indefinite" path="M314 2 C342 18 456 14 500 30" />
          </circle>
        )}
      </svg>

      <div className="yuri-tour-theater-cards">
        {frame.cards.map((card, idx) => {
          const slot = CARD_SLOTS[idx];
          const iconName: IconName = idx === 2 ? thirdCardIcon : slot.icon;
          const titleKey: I18nKey = idx === 2 ? thirdCardTitleKey : slot.titleKey;
          const statusLabel = card.state === 'run'
            ? t('sessions.scheduledTasks.dialog.status.running')
            : card.state === 'done'
              ? t('gitView.common.done')
              : t('sessions.scheduledTasks.dialog.status.idle');

          return (
            <div key={idx} className={cn('yuri-tour-tcard', `is-${card.state}`)}>
              <div className="yuri-tour-tcard-head">
                <Icon name={iconName} className="size-3.5 shrink-0" />
                <strong>{t(titleKey)}</strong>
                <span className="yuri-tour-tcard-status">
                  {card.state === 'run' && <Icon name="loader-4" className={cn('size-2.5 shrink-0', shouldTick && 'animate-spin')} />}
                  {card.state === 'done' && <Icon name="check" className="size-2.5 shrink-0" />}
                  {statusLabel}
                </span>
              </div>
              <div className="yuri-tour-tcard-task">{t(card.taskKey)}</div>
              {card.state === 'run' && shouldTick && <div className="yuri-tour-scan-beam" aria-hidden="true" />}
            </div>
          );
        })}
      </div>
    </div>
  );
}
