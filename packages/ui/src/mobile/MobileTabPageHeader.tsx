import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';

import { useEvent } from '@reactuses/core';

import { cn } from '@/lib/utils';
import { mobileTabHeader, mobileTabHeaderMotion, mobileTabHeaderProgress } from './mobileTabHeaderGeometry';

export type MobileTabPageHeaderProps = {
  title: ReactNode;
  eyebrow?: string;
  trailing?: ReactNode;
  className?: string;
};

const geometry = {
  '--yuri-tab-header-top': `${mobileTabHeader.topPadding}px`,
  '--yuri-tab-header-expand': `${mobileTabHeader.expandedShift}px`,
  '--yuri-tab-header-inline': `${mobileTabHeader.inlinePadding}px`,
  '--yuri-tab-header-action-size': `${mobileTabHeader.actionSize}px`,
  '--yuri-tab-header-title-size': `${mobileTabHeader.titleSize}px`,
  '--yuri-tab-header-title-line': mobileTabHeader.titleLineHeight,
  '--yuri-tab-header-title-tracking': `${mobileTabHeader.titleTracking}em`,
  '--yuri-tab-header-title-gap': `${mobileTabHeader.titleGap}px`,
  '--yuri-tab-header-action-gap': `${mobileTabHeader.actionGap}px`,
  '--yuri-tab-header-fade-height': `${mobileTabHeader.fadeHeight}px`,
} as CSSProperties;
const spacer = { height: mobileTabHeader.expandedShift + mobileTabHeader.contentGap };

/** Safe-area-aware collapsing title + trailing actions for mobile root tabs. */
export function MobileTabPageHeader({
  title,
  eyebrow,
  trailing,
  className,
}: MobileTabPageHeaderProps) {
  const headerRef = useRef<HTMLElement>(null);
  const scrollParentRef = useRef<HTMLElement | null>(null);
  const reducedMotionRef = useRef<MediaQueryList | null>(null);
  const frameRef = useRef<number | null>(null);
  const lastProgressRef = useRef<number | null>(null);

  const writeCollapseProgress = useEvent(() => {
    frameRef.current = null;
    const header = headerRef.current;
    const scrollParent = scrollParentRef.current;
    if (!header || !scrollParent) return;

    const motion = mobileTabHeaderMotion(mobileTabHeaderProgress(scrollParent.scrollTop), reducedMotionRef.current?.matches === true);

    // Skip no-op writes so we do not dirty style when idle at the ends.
    if (
      lastProgressRef.current !== null &&
      lastProgressRef.current === motion.progress
    ) {
      return;
    }
    lastProgressRef.current = motion.progress;
    // Compositor-friendly only: CSS must not change layout box from this var.
    header.style.setProperty('--yuri-mobile-title-collapse', String(motion.progress));
    header.style.setProperty('--yuri-tab-header-translate-y', `${motion.translateY}px`);
    header.style.setProperty('--yuri-tab-header-title-scale', String(motion.titleScale));
    header.style.setProperty('--yuri-tab-header-actions-scale', String(motion.actionsScale));
  });

  const scheduleCollapseProgress = useEvent(() => {
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(writeCollapseProgress);
  });

  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;

    const scrollParent = header.closest<HTMLElement>(
      '.yuri-mobile-settings-root-surface, [role="tabpanel"]',
    );
    if (!scrollParent) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    scrollParentRef.current = scrollParent;
    reducedMotionRef.current = reducedMotion;
    lastProgressRef.current = null;
    scrollParent.addEventListener('scroll', scheduleCollapseProgress, { passive: true });
    reducedMotion.addEventListener('change', scheduleCollapseProgress);
    writeCollapseProgress();

    return () => {
      scrollParent.removeEventListener('scroll', scheduleCollapseProgress);
      reducedMotion.removeEventListener('change', scheduleCollapseProgress);
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      scrollParentRef.current = null;
      reducedMotionRef.current = null;
      lastProgressRef.current = null;
    };
    // The DOM ownership is mount-scoped; useEvent supplies current handlers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <header
        ref={headerRef}
        className={cn('yuri-mobile-collapsing-header flex shrink-0 items-start gap-4', className)}
        style={geometry}
      >
        <div className="yuri-mobile-collapsing-header-inner">
          <div className="yuri-mobile-collapsing-header-title-block min-w-0 flex-1">
            {eyebrow ? (
              <p className="yuri-mobile-collapsing-header-eyebrow truncate typography-micro font-medium text-muted-foreground">
                {eyebrow}
              </p>
            ) : null}
            <h1 className="yuri-mobile-root-page-title truncate font-semibold text-foreground">
              {title}
            </h1>
          </div>
          <div className="yuri-mobile-collapsing-header-trailing flex shrink-0 items-center">
            {trailing}
          </div>
        </div>
      </header>
      {/*
        Static in-flow clearance for the expanded visual offset. Scrolls away
        natively so collapse never rewrites sticky layout height (bounce source).
      */}
      <div className="yuri-mobile-collapsing-header-spacer" style={spacer} aria-hidden="true" />
    </>
  );
}
