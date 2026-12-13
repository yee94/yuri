import { platform } from 'nsh';
import { mobilePressClass } from './mobile-press-motion';
import { vivoGlass } from './glass-surface';

export function navigationIconActionClass(placement: 'navigation' | 'group' | 'sheet' = 'navigation') {
  if (platform?.desktop) {
    return 'size-7 shrink-0 items-center justify-center rounded-full p-0 hover:bg-accent active:bg-accent disabled:opacity-40';
  }
  // UIKit 26 adds 8 pt to custom bar items, with a 44 pt minimum glass diameter.
  const systemGlass = placement !== 'sheet' && platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const androidBar = placement !== 'sheet' && platform.os === 'android';
  const surface = systemGlass ? 'size-9' : androidBar ? 'size-10 bg-card border border-border/50' : placement === 'group' ? 'size-10' : 'size-10 bg-secondary';
  const glass = platform.os === 'android' && vivoGlass() ? ' bg-linear-to-b from-foreground/15 via-foreground/5 to-foreground/10 border border-foreground/20 border-t-foreground/35' : '';
  return `${surface}${glass} shrink-0 items-center justify-center rounded-full p-0 ${mobilePressClass('icon')} disabled:opacity-40`;
}
