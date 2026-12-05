import { platform } from 'nsh';

export function navigationIconActionClass(placement: 'navigation' | 'group' | 'sheet' = 'navigation') {
  // UIKit 26 adds 8 pt to custom bar items, with a 44 pt minimum glass diameter.
  const systemGlass = placement !== 'sheet' && platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const androidBar = placement !== 'sheet' && platform.os === 'android';
  const surface = systemGlass ? 'size-9' : androidBar ? 'size-10 bg-card border border-border/50' : placement === 'group' ? 'size-10' : 'size-10 border border-foreground/12 bg-foreground/10';
  return `${surface} shrink-0 items-center justify-center rounded-full p-0 active:bg-foreground/20 disabled:opacity-40`;
}
