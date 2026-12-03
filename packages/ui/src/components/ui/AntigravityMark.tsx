import antigravityMark from '@/assets/antigravity-mark.png';
import { ANTIGRAVITY_NAME } from '@/lib/antigravity/identity';
import { cn } from '@/lib/utils';

export function AntigravityMark({ className, alt = ANTIGRAVITY_NAME, onError }: { className?: string; alt?: string; onError?: () => void }) {
    return <img
        src={antigravityMark}
        alt={alt}
        title={alt || undefined}
        draggable={false}
        onError={onError}
        className={cn('inline-block shrink-0 object-contain', className)}
    />;
}
