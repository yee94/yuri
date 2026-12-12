import { currentWindow, focusedWindow, isAvailable } from 'nsh/desktop';

// NSH scopes bindings inside <Window> automatically. The implicit main window
// is the application root, so its bindings would otherwise reach every window.
// Read during the binding effect, while the component's owner is available.
export function desktopWindowAcceptsKeys(): boolean {
  if (!isAvailable || currentWindow().id !== 'main') return true;
  const focused = focusedWindow();
  return !focused || focused.id === 'main';
}
