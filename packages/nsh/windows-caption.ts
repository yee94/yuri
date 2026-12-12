import { platform } from 'nsh';
import { isAvailable, titleBar, windowState } from 'nsh/desktop';

// NSH draws the Win32 caption above app content. Measurements are in window points.
const initialCaption = { right: 3 * 46, height: 48 };
const noCaption = { right: 0, height: 0 };

export function windowsCaption() {
  if (platform.os !== 'windows') return noCaption;
  if (!isAvailable) return initialCaption;
  const area = titleBar();
  if (area.height > 0) return area;
  return windowState()?.mode === 'fullScreen' ? noCaption : initialCaption;
}
