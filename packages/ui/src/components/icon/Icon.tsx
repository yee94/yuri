import type { IconName } from './icons';
import { iconSpriteData } from './sprite';

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" className={className}
    dangerouslySetInnerHTML={{ __html: iconSpriteData[name] }} />;
}
