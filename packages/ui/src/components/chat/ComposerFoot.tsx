import React from 'react';
import { cn } from '@/lib/utils';

const DesktopComposerEdgeFade: React.FC = () => (
    <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-full z-0 h-11 bg-gradient-to-t from-[var(--surface-background)] to-transparent"
    />
);

export function ComposerFoot({ isMobile, expanded, overlay = true, className, footRef, children }: {
    isMobile: boolean;
    expanded: boolean;
    overlay?: boolean;
    className?: string;
    footRef?: React.Ref<HTMLDivElement>;
    children: React.ReactNode;
}) {
    return <div ref={footRef} className={cn('relative z-10',
        isMobile && 'yuri-mobile-composer-foot',
        isMobile && overlay && 'yuri-mobile-composer-foot--overlay',
        expanded ? 'flex-1 min-h-0 bg-background' : 'bg-background',
        className,
    )}>
        {!isMobile && !expanded && overlay ? <DesktopComposerEdgeFade /> : null}
        {React.Children.toArray(children)}
    </div>;
}
