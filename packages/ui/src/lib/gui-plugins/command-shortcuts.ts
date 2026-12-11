import type { ShortcutAction } from '@/lib/shortcuts';
import type { Command } from '@opencode/plugin/gui';

/** Optional Yuri extension; other hosts can ignore priority and page. */
export type YuriGuiCommand = Command & {
  readonly priority?: number;
  /** Optional plugin-owned page id; NSH executes page navigation natively without spawning a hidden WebView. */
  readonly page?: string;
};

export type GuiCommandShortcut = Readonly<ShortcutAction & {
  pluginId: string;
  commandId: string;
  scope?: string;
  editable?: true;
  /** Resolved host page key (`guiPageKey(pluginId, pageId)`) when this shortcut targets a plugin page. */
  pageKey?: string;
  /** True when the shortcut explicitly declares a page target (`yuri.page.bind` or `Command.page`). */
  declarative?: boolean;
}>;

export function guiCommandShortcutId(pluginId: string, commandId: string): string {
  return `gui-plugin:${JSON.stringify([pluginId, commandId])}`;
}

export function guiPageShortcutId(pluginId: string, pageId: string): string {
  return `gui-plugin-page:${JSON.stringify([pluginId, pageId])}`;
}
