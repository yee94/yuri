import React from 'react';
import { cn } from '@/lib/utils';
import { tasksAllDoneArtwork as artwork } from '@/lib/tasksAllDoneArtwork';

export function TasksAllDoneIllustration({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${artwork.size} ${artwork.size}`}
      className={cn('size-28 text-muted-foreground', className)}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle {...artwork.backdrop} />
      <g transform={artwork.paperTransform}>
        {artwork.paper.map(([tag, properties], index) => React.createElement(tag, { ...properties, key: index }))}
      </g>
      <circle {...artwork.seal} />
      <path {...artwork.check} stroke="var(--background)" />
      {artwork.accents.map(([tag, properties], index) => React.createElement(tag, { ...properties, key: index }))}
    </svg>
  );
}
