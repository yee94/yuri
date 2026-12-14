import type { IconName } from '@opencode/plugin/gui';
import type { JSX } from 'solid-js';

export const GUI_PAGE_REGISTRY = 'yuri.page';
export const GUI_PAGES_CONTRACT = 'yuri.pages';

/** A global placement for the same plugin-owned Solid content as file panels. */
export interface GuiPage {
    readonly id: string;
    readonly title: string;
    readonly icon?: IconName;
    /** Optional default global keyboard shortcut (e.g. `mod+shift+m`) that opens or toggles this page natively in NSH. */
    readonly bind?: string;
    render(): JSX.Element;
}

export interface GuiPagesAPI {
    open(id: string): boolean;
    current(): string | undefined;
}

export function guiPageKey(pluginId: string, pageId: string): string {
    return JSON.stringify([pluginId, pageId]);
}

export function guiPagePluginId(key: string | null): string | undefined {
    try {
        const identity: unknown = JSON.parse(key ?? 'null');
        if (Array.isArray(identity) && identity.length === 2 && identity.every(value => typeof value === 'string')) return identity[0];
    } catch { /* Invalid transient selection has no plugin owner. */ }
    return undefined;
}

function hasControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
}

export function validateGuiPage(value: unknown): GuiPage {
    if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string'
        || !value.id.trim() || value.id.length > 128 || !('title' in value) || typeof value.title !== 'string'
        || !('render' in value) || typeof value.render !== 'function'
        || ('bind' in value && value.bind !== undefined && (typeof value.bind !== 'string' || !value.bind.trim() || value.bind.length > 128 || hasControlChar(value.bind)))) {
        throw new Error('Invalid yuri.page contribution');
    }
    return value as GuiPage;
}
