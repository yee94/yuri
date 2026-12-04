import React from 'react';
import { cn } from '@/lib/utils';

export type TourPluginGlyphId = 'eficy' | 'profile';

export function TourPluginGlyph({
  id,
  className,
}: {
  id: TourPluginGlyphId;
  className?: string;
}): React.ReactElement {
  if (id === 'eficy') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={cn('size-4 shrink-0', className)}
      >
        <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
        <path d="M14 3v6h6M14 12H9v6h5M9 15h4" />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <path d="M12 17v-5M12 12 5.5 7M12 12l6.5-5M12 12V7" />
      <circle cx="4" cy="5.5" r="2" />
      <circle cx="12" cy="4.5" r="2" />
      <circle cx="20" cy="5.5" r="2" />
      <circle cx="12" cy="19" r="2.5" />
    </svg>
  );
}
