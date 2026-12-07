/** Structural projection of yuriConfig.YuriProjectAction; no browser configuration transport is imported. */
export type TerminalAction = { id: string; name: string; command: string; icon?: string | null; platforms?: ('macos' | 'linux' | 'windows')[]; autoOpenUrl?: boolean; openUrl?: string; desktopOpenSshForward?: string };
/** Same newline/control normalization as ProjectActionsButton.runAction. Runs only after a user's explicit action. */
export function terminalActionInput(action: TerminalAction): string | null {
  if (!action.id || action.id.length > 128 || !action.name || action.name.length > 256 || !action.command.trim() || action.command.length > 16_000) return null;
  const result = action.command.trim().replace(/\r\n|\r/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  return result ? `${result}\r` : null;
}
