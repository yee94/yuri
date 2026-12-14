import { validateGuiSvg } from './file-icons';

export const GUI_CHROME_DECORATIONS_REGISTRY = 'yuri.chrome-decorations';

export const GUI_CHROME_SLOT_IDS = [
    'sidebar.brand-badge',
    'sidebar.top-canopy',
    'sidebar.backdrop',
    'sidebar.footer-corner',
    'titlebar.leading',
    'composer.frame',
    'workspace.backdrop',
    'welcome.hero',
    'empty.tasks',
] as const;

export type GuiChromeSlotId = (typeof GUI_CHROME_SLOT_IDS)[number];

export const GUI_CHROME_ANCHORS = [
    'top-left',
    'top-right',
    'top-center',
    'bottom-left',
    'bottom-right',
    'bottom-center',
    'fill',
    'inline',
] as const;

export type GuiChromeAnchor = (typeof GUI_CHROME_ANCHORS)[number];
export type GuiChromeEasing = 'linear' | 'easeIn' | 'easeOut' | 'easeInOut';
export type GuiChromeDimension = number | string;

export type GuiChromeKeyframe = Readonly<{
    offset?: number;
    translateX?: number;
    translateY?: number;
    scale?: number;
    rotate?: number;
    opacity?: number;
}>;

export type GuiChromeMotionSpec = Readonly<{
    keyframes: readonly GuiChromeKeyframe[];
    duration: number;
    easing?: GuiChromeEasing;
    iterations?: 'infinite' | number;
    delay?: number;
}>;

export type GuiChromeStateStyle =
    | GuiChromeMotionSpec
    | Readonly<{ opacity: number }>;

export type GuiChromeAssetVariant = Readonly<{
    dark: string;
    light: string;
}>;

export type GuiChromeLayerAction =
    | Readonly<{
        type: 'playMotion';
        selfMotion?: GuiChromeMotionSpec;
        triggerLayerIds?: readonly string[];
    }>
    | Readonly<{
        type: 'cycleState';
        feedbackMotion?: GuiChromeMotionSpec;
    }>;

export type GuiChromeLayer = Readonly<{
    id: string;
    asset: GuiChromeAssetVariant;
    anchor?: GuiChromeAnchor;
    x?: GuiChromeDimension;
    y?: GuiChromeDimension;
    width?: GuiChromeDimension;
    height?: GuiChromeDimension;
    zIndex?: number;
    opacity?: number;
    quietOpacity?: number;
    motion?: GuiChromeMotionSpec;
    stateMotions?: Readonly<Record<string, GuiChromeStateStyle>>;
    triggerOnly?: boolean;
    triggerMotion?: GuiChromeMotionSpec;
    onPress?: GuiChromeLayerAction;
}>;

export type GuiChromeSlotSpec = Readonly<{
    width?: number;
    height?: number;
    marginTop?: number;
    marginBottom?: number;
    states?: readonly string[];
    onPress?: GuiChromeLayerAction;
    layers: readonly GuiChromeLayer[];
}>;

export type GuiChromeRimStyle = Readonly<{
    dark: string;
    light: string;
    darkBorderAlpha?: number;
    lightBorderAlpha?: number;
}>;

export type GuiChromeDecoration = Readonly<{
    key: string;
    pluginId: string;
    id: string;
    title: string;
    whenThemeIds?: readonly string[];
    chrome?: Readonly<{
        composerRim?: GuiChromeRimStyle;
        sidebarRim?: GuiChromeRimStyle;
    }>;
    slots: Readonly<Partial<Record<GuiChromeSlotId, GuiChromeSlotSpec>>>;
}>;

const SLOT_SET = new Set<string>(GUI_CHROME_SLOT_IDS);
const ANCHOR_SET = new Set<string>(GUI_CHROME_ANCHORS);
const EASING_SET = new Set<string>(['linear', 'easeIn', 'easeOut', 'easeInOut']);
const PERCENT_RE = /^-?\d+(?:\.\d+)?%$/;
const PNG_DATA_URI_RE = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/;
const SVG_DATA_URI_RE = /^data:image\/svg\+xml,[^\r\n]+$/;
const COLOR_RE = /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|rgba?\([^()\r\n]{1,64}\))$/i;
const MAX_ASSET_BYTES = 256 * 1024;
const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;
const MAX_WINDOW_BYTES = 4 * 1024 * 1024;
const MAX_CONTRIBUTIONS_PER_PLUGIN = 8;
const MAX_CONTRIBUTIONS_PER_WINDOW = 32;
const MAX_LAYERS_PER_SLOT = 24;

function record(value: unknown, message = 'Expected a chrome decoration object'): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
    return value as Record<string, unknown>;
}

function safeString(value: unknown, max: number, label: string): string {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid ${label}`);
    return value;
}

function finiteNumber(value: unknown, min: number, max: number, label: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        throw new Error(`Invalid ${label}`);
    }
    return value;
}

function dimension(value: unknown, label: string): GuiChromeDimension {
    if (typeof value === 'number') return finiteNumber(value, -2000, 4000, label);
    if (typeof value === 'string' && value.length <= 16 && PERCENT_RE.test(value)) return value;
    throw new Error(`Invalid ${label}`);
}

function validateKeyframe(raw: unknown): GuiChromeKeyframe {
    const obj = record(raw, 'Invalid chrome motion keyframe');
    const out: {
        offset?: number;
        translateX?: number;
        translateY?: number;
        scale?: number;
        rotate?: number;
        opacity?: number;
    } = {};
    if (obj.offset !== undefined) out.offset = finiteNumber(obj.offset, 0, 1, 'keyframe.offset');
    if (obj.translateX !== undefined) out.translateX = finiteNumber(obj.translateX, -400, 400, 'keyframe.translateX');
    if (obj.translateY !== undefined) out.translateY = finiteNumber(obj.translateY, -400, 400, 'keyframe.translateY');
    if (obj.scale !== undefined) out.scale = finiteNumber(obj.scale, 0.05, 4, 'keyframe.scale');
    if (obj.rotate !== undefined) out.rotate = finiteNumber(obj.rotate, -720, 720, 'keyframe.rotate');
    if (obj.opacity !== undefined) out.opacity = finiteNumber(obj.opacity, 0, 1, 'keyframe.opacity');
    if (Object.keys(out).length === 0) throw new Error('Chrome motion keyframe requires at least one animated property');
    return Object.freeze(out);
}

function validateMotion(raw: unknown): GuiChromeMotionSpec {
    const obj = record(raw, 'Invalid chrome motion');
    if (!Array.isArray(obj.keyframes) || obj.keyframes.length < 2 || obj.keyframes.length > 16) {
        throw new Error('Chrome motion requires 2–16 keyframes');
    }
    const keyframes = Object.freeze(obj.keyframes.map(validateKeyframe));
    const duration = finiteNumber(obj.duration, 60, 60_000, 'motion.duration');
    const easing = obj.easing === undefined ? undefined : String(obj.easing);
    if (easing !== undefined && !EASING_SET.has(easing)) throw new Error('Invalid motion easing');
    let iterations: 'infinite' | number | undefined;
    if (obj.iterations !== undefined) {
        if (obj.iterations === 'infinite') iterations = 'infinite';
        else iterations = Math.round(finiteNumber(obj.iterations, 1, 20, 'motion.iterations'));
    }
    const delay = obj.delay === undefined ? undefined : finiteNumber(obj.delay, 0, 30_000, 'motion.delay');
    return Object.freeze({
        keyframes,
        duration,
        ...(easing ? { easing: easing as GuiChromeEasing } : {}),
        ...(iterations !== undefined ? { iterations } : {}),
        ...(delay !== undefined ? { delay } : {}),
    });
}

function validateStateStyle(raw: unknown): GuiChromeStateStyle {
    const obj = record(raw, 'Invalid chrome state style');
    if ('keyframes' in obj) return validateMotion(obj);
    return Object.freeze({ opacity: finiteNumber(obj.opacity, 0, 1, 'stateStyle.opacity') });
}

function validateAction(raw: unknown): GuiChromeLayerAction {
    const obj = record(raw, 'Invalid chrome interaction action');
    if (obj.type === 'playMotion') {
        const selfMotion = obj.selfMotion === undefined ? undefined : validateMotion(obj.selfMotion);
        let triggerLayerIds: readonly string[] | undefined;
        if (obj.triggerLayerIds !== undefined) {
            if (!Array.isArray(obj.triggerLayerIds) || obj.triggerLayerIds.length > 8) {
                throw new Error('Invalid triggerLayerIds');
            }
            triggerLayerIds = Object.freeze(obj.triggerLayerIds.map((id) => safeString(id, 128, 'triggerLayerId')));
        }
        if (!selfMotion && !triggerLayerIds?.length) throw new Error('playMotion requires selfMotion or triggerLayerIds');
        return Object.freeze({
            type: 'playMotion',
            ...(selfMotion ? { selfMotion } : {}),
            ...(triggerLayerIds?.length ? { triggerLayerIds } : {}),
        });
    }
    if (obj.type === 'cycleState') {
        const feedbackMotion = obj.feedbackMotion === undefined ? undefined : validateMotion(obj.feedbackMotion);
        return Object.freeze({
            type: 'cycleState',
            ...(feedbackMotion ? { feedbackMotion } : {}),
        });
    }
    throw new Error('Unsupported chrome interaction action');
}

function validateWireAssetUri(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > MAX_ASSET_BYTES) {
        throw new Error('Chrome decoration asset exceeds size limit or is invalid');
    }
    if (PNG_DATA_URI_RE.test(value)) return value;
    if (SVG_DATA_URI_RE.test(value)) {
        let decoded: string;
        try {
            decoded = decodeURIComponent(value.slice('data:image/svg+xml,'.length));
        } catch {
            throw new Error('Malformed chrome SVG data URI');
        }
        if (!/^\s*<svg[\s>]/.test(decoded) || /<\s*script\b|<\s*foreignobject\b|\son[a-z]+\s*=|javascript:/i.test(decoded)) {
            throw new Error('Unsafe chrome SVG data URI');
        }
        return value;
    }
    throw new Error('Chrome decoration asset must be an inline SVG or PNG data URI');
}

function normalizeHostAssetSource(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > MAX_ASSET_BYTES) {
        throw new Error('Chrome decoration asset exceeds size limit or is invalid');
    }
    if (PNG_DATA_URI_RE.test(value)) return value;
    if (SVG_DATA_URI_RE.test(value)) {
        let decoded: string;
        try {
            decoded = decodeURIComponent(value.slice('data:image/svg+xml,'.length));
        } catch {
            throw new Error('Malformed chrome SVG data URI');
        }
        return validateGuiSvg(decoded);
    }
    return validateGuiSvg(value);
}

function validateAssetVariant(raw: unknown, normalizeAsset: (v: unknown) => string): GuiChromeAssetVariant {
    if (typeof raw === 'string') {
        const uri = normalizeAsset(raw);
        return Object.freeze({ dark: uri, light: uri });
    }
    const obj = record(raw, 'Invalid chrome asset');
    const dark = normalizeAsset(obj.dark ?? obj.svg ?? obj.png);
    const lightSource = obj.light ?? obj.lightSvg ?? obj.lightPng;
    const light = lightSource === undefined ? dark : normalizeAsset(lightSource);
    return Object.freeze({ dark, light });
}

function validateRim(raw: unknown): GuiChromeRimStyle {
    const obj = record(raw, 'Invalid chrome rim style');
    const dark = safeString(obj.dark, 64, 'rim.dark').trim();
    const light = obj.light === undefined ? dark : safeString(obj.light, 64, 'rim.light').trim();
    if (!COLOR_RE.test(dark) || !COLOR_RE.test(light)) throw new Error('Invalid chrome rim color');
    const darkBorderAlpha = obj.darkBorderAlpha === undefined ? undefined : finiteNumber(obj.darkBorderAlpha, 0, 1, 'rim.darkBorderAlpha');
    const lightBorderAlpha = obj.lightBorderAlpha === undefined ? undefined : finiteNumber(obj.lightBorderAlpha, 0, 1, 'rim.lightBorderAlpha');
    return Object.freeze({
        dark,
        light,
        ...(darkBorderAlpha !== undefined ? { darkBorderAlpha } : {}),
        ...(lightBorderAlpha !== undefined ? { lightBorderAlpha } : {}),
    });
}

function validateLayer(raw: unknown, seenIds: Set<string>, normalizeAsset: (v: unknown) => string): GuiChromeLayer {
    const obj = record(raw, 'Invalid chrome layer');
    const id = safeString(obj.id, 128, 'layer.id');
    if (seenIds.has(id)) throw new Error(`Duplicate chrome layer id: ${id}`);
    seenIds.add(id);
    const asset = validateAssetVariant(obj.asset, normalizeAsset);
    const anchor = obj.anchor === undefined ? undefined : String(obj.anchor);
    if (anchor !== undefined && !ANCHOR_SET.has(anchor)) throw new Error(`Invalid chrome anchor: ${anchor}`);
    const x = obj.x === undefined ? undefined : dimension(obj.x, 'layer.x');
    const y = obj.y === undefined ? undefined : dimension(obj.y, 'layer.y');
    const width = obj.width === undefined ? undefined : dimension(obj.width, 'layer.width');
    const height = obj.height === undefined ? undefined : dimension(obj.height, 'layer.height');
    const zIndex = obj.zIndex === undefined ? undefined : Math.round(finiteNumber(obj.zIndex, -5, 10, 'layer.zIndex'));
    const opacity = obj.opacity === undefined ? undefined : finiteNumber(obj.opacity, 0, 1, 'layer.opacity');
    const quietOpacity = obj.quietOpacity === undefined ? undefined : finiteNumber(obj.quietOpacity, 0, 1, 'layer.quietOpacity');
    const motion = obj.motion === undefined ? undefined : validateMotion(obj.motion);
    let stateMotions: Readonly<Record<string, GuiChromeStateStyle>> | undefined;
    if (obj.stateMotions !== undefined) {
        const map = record(obj.stateMotions, 'Invalid layer.stateMotions');
        const entries = Object.entries(map);
        if (entries.length > 8) throw new Error('Too many layer stateMotions');
        const next: Record<string, GuiChromeStateStyle> = {};
        for (const [name, style] of entries) {
            next[safeString(name, 64, 'state name')] = validateStateStyle(style);
        }
        stateMotions = Object.freeze(next);
    }
    const triggerOnly = obj.triggerOnly === undefined ? undefined : Boolean(obj.triggerOnly);
    const triggerMotion = obj.triggerMotion === undefined ? undefined : validateMotion(obj.triggerMotion);
    const onPress = obj.onPress === undefined ? undefined : validateAction(obj.onPress);
    return Object.freeze({
        id,
        asset,
        ...(anchor ? { anchor: anchor as GuiChromeAnchor } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(zIndex !== undefined ? { zIndex } : {}),
        ...(opacity !== undefined ? { opacity } : {}),
        ...(quietOpacity !== undefined ? { quietOpacity } : {}),
        ...(motion ? { motion } : {}),
        ...(stateMotions ? { stateMotions } : {}),
        ...(triggerOnly ? { triggerOnly: true } : {}),
        ...(triggerMotion ? { triggerMotion } : {}),
        ...(onPress ? { onPress } : {}),
    });
}

function validateSlot(raw: unknown, normalizeAsset: (v: unknown) => string): GuiChromeSlotSpec {
    const obj = record(raw, 'Invalid chrome slot');
    if (!Array.isArray(obj.layers) || obj.layers.length === 0 || obj.layers.length > MAX_LAYERS_PER_SLOT) {
        throw new Error(`Chrome slot requires 1–${MAX_LAYERS_PER_SLOT} layers`);
    }
    const seenIds = new Set<string>();
    const layers = Object.freeze(obj.layers.map((layer) => validateLayer(layer, seenIds, normalizeAsset)));
    const width = obj.width === undefined ? undefined : finiteNumber(obj.width, 4, 480, 'slot.width');
    const height = obj.height === undefined ? undefined : finiteNumber(obj.height, 4, 240, 'slot.height');
    const marginTop = obj.marginTop === undefined ? undefined : finiteNumber(obj.marginTop, -40, 40, 'slot.marginTop');
    const marginBottom = obj.marginBottom === undefined ? undefined : finiteNumber(obj.marginBottom, -40, 40, 'slot.marginBottom');
    let states: readonly string[] | undefined;
    if (obj.states !== undefined) {
        if (!Array.isArray(obj.states) || obj.states.length < 2 || obj.states.length > 8) {
            throw new Error('Chrome slot states requires 2–8 entries');
        }
        states = Object.freeze(obj.states.map((s) => safeString(s, 64, 'slot state')));
    }
    const onPress = obj.onPress === undefined ? undefined : validateAction(obj.onPress);
    return Object.freeze({
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(marginTop !== undefined ? { marginTop } : {}),
        ...(marginBottom !== undefined ? { marginBottom } : {}),
        ...(states ? { states } : {}),
        ...(onPress ? { onPress } : {}),
        layers,
    });
}

function validateDecoration(
    pluginId: string,
    raw: unknown,
    seenKeys: Set<string>,
    normalizeAsset: (v: unknown) => string,
): GuiChromeDecoration {
    const obj = record(raw, 'Invalid chrome decoration contribution');
    const id = safeString(obj.id, 128, 'decoration.id');
    const title = safeString(obj.title ?? id, 128, 'decoration.title');
    const key = JSON.stringify([pluginId, id]);
    if (seenKeys.has(key)) throw new Error(`Duplicate chrome decoration id: ${id}`);
    seenKeys.add(key);

    let whenThemeIds: readonly string[] | undefined;
    if (obj.whenThemeIds !== undefined) {
        if (!Array.isArray(obj.whenThemeIds) || obj.whenThemeIds.length === 0 || obj.whenThemeIds.length > 32) {
            throw new Error('whenThemeIds requires 1–32 theme IDs');
        }
        whenThemeIds = Object.freeze(obj.whenThemeIds.map((tid) => safeString(tid, 256, 'whenThemeId')));
    }

    let chrome: GuiChromeDecoration['chrome'];
    if (obj.chrome !== undefined) {
        const rawChrome = record(obj.chrome, 'Invalid chrome rim configuration');
        const composerRim = rawChrome.composerRim === undefined ? undefined : validateRim(rawChrome.composerRim);
        const sidebarRim = rawChrome.sidebarRim === undefined ? undefined : validateRim(rawChrome.sidebarRim);
        if (composerRim || sidebarRim) {
            chrome = Object.freeze({
                ...(composerRim ? { composerRim } : {}),
                ...(sidebarRim ? { sidebarRim } : {}),
            });
        }
    }

    const rawSlots = obj.slots === undefined ? {} : record(obj.slots, 'Invalid chrome slots');
    const slots: Partial<Record<GuiChromeSlotId, GuiChromeSlotSpec>> = {};
    for (const [slotId, slotValue] of Object.entries(rawSlots)) {
        if (!SLOT_SET.has(slotId)) throw new Error(`Unsupported chrome slot: ${slotId}`);
        slots[slotId as GuiChromeSlotId] = validateSlot(slotValue, normalizeAsset);
    }
    if (!chrome && Object.keys(slots).length === 0) {
        throw new Error('Chrome decoration must provide at least one slot or chrome rim');
    }

    return Object.freeze({
        key,
        pluginId,
        id,
        title,
        ...(whenThemeIds ? { whenThemeIds } : {}),
        ...(chrome ? { chrome } : {}),
        slots: Object.freeze(slots),
    });
}

/** Pure wire validator (no DOMParser dependency); safe in QuickJS / NSH desktop & mobile. */
export function readGuiChromeDecorations(value: unknown): readonly GuiChromeDecoration[] {
    if (!Array.isArray(value) || value.length > MAX_CONTRIBUTIONS_PER_WINDOW) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
    }
    const encoded = JSON.stringify(value);
    if (new TextEncoder().encode(encoded).byteLength > MAX_WINDOW_BYTES) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
    }
    const seenKeys = new Set<string>();
    return Object.freeze(
        value.map((item) => {
            const obj = record(item, 'GUI_PLUGIN_INVALID_INPUT');
            const pluginId = safeString(obj.pluginId, 1024, 'pluginId');
            return validateDecoration(pluginId, obj, seenKeys, validateWireAssetUri);
        }),
    );
}

/** Host-scoped catalog for `yuri.chrome-decorations`, mirroring `GuiPluginAppearance`. */
export class GuiPluginChromeDecorations {
    private plugins = new Map<string, { entries: readonly GuiChromeDecoration[]; signature: string; bytes: number }>();
    private order: readonly string[] = [];
    private snapshot: readonly GuiChromeDecoration[] = Object.freeze([]);
    private listeners = new Set<() => void>();

    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    getSnapshot = () => this.snapshot;

    setOrder(ids: readonly string[]): void {
        if (ids.length === this.order.length && ids.every((id, index) => id === this.order[index])) return;
        this.order = [...ids];
        if (this.plugins.size) this.publish();
    }

    replace(pluginId: string, inputs: readonly unknown[]): void {
        if (inputs.length > MAX_CONTRIBUTIONS_PER_PLUGIN) {
            throw new Error('Chrome decoration contribution limit exceeded');
        }
        if (!inputs.length) {
            this.remove(pluginId);
            return;
        }
        const signature = JSON.stringify(inputs);
        if (this.plugins.get(pluginId)?.signature === signature) return;
        const bytes = new TextEncoder().encode(signature).byteLength;
        if (bytes > MAX_PLUGIN_BYTES) throw new Error('Chrome decoration resources exceed 2 MiB');
        const seenKeys = new Set<string>();
        const entries = Object.freeze(
            inputs.map((input) => validateDecoration(pluginId, input, seenKeys, normalizeHostAssetSource)),
        );
        const others = [...this.plugins].filter(([id]) => id !== pluginId).map(([, entry]) => entry);
        const totalEntries = entries.length + others.reduce((n, entry) => n + entry.entries.length, 0);
        const totalBytes = bytes + others.reduce((n, entry) => n + entry.bytes, 0);
        if (totalEntries > MAX_CONTRIBUTIONS_PER_WINDOW || totalBytes > MAX_WINDOW_BYTES) {
            throw new Error('Window chrome decoration catalog limit exceeded');
        }
        this.plugins.set(pluginId, { entries, signature, bytes });
        this.publish();
    }

    remove(pluginId: string): void {
        if (!this.plugins.delete(pluginId)) return;
        this.publish();
    }

    clear(): void {
        if (!this.plugins.size) return;
        this.plugins.clear();
        this.publish();
    }

    dispose(): void {
        this.plugins.clear();
        this.snapshot = Object.freeze([]);
        this.listeners.clear();
    }

    private publish(): void {
        const order = [...this.order, ...[...this.plugins.keys()].filter((id) => !this.order.includes(id))];
        const entries = order.flatMap((id) => this.plugins.get(id)?.entries ?? []);
        this.snapshot = Object.freeze(entries);
        for (const listener of this.listeners) listener();
    }
}
