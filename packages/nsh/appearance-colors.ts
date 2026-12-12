import { colorScheme as systemScheme, token as systemToken, type Tokens } from 'nsh';
import type { DesktopAppearance } from './desktop-appearance';

// Resolve the rendering owner on each read. Settings and Mini Chat inherit their workspace.
let readWindow: (() => DesktopAppearance | undefined) | undefined;

export function setWindowColorReader(reader?: typeof readWindow) {
  readWindow = reader;
}

export function colorScheme() {
  return readWindow?.()?.scheme() ?? systemScheme();
}

export function token<K extends keyof Tokens>(name: K): Tokens[K] {
  const owner = readWindow?.();
  return owner?.colors()?.[name] ?? systemToken(name);
}
