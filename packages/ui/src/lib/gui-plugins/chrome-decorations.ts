import { validateGuiSvg } from './file-icons';

export const GUI_CHROME_DECORATIONS_REGISTRY = 'yuri.chrome-decorations';

export const GUI_CHROME_SLOT_IDS = [
    'window.backdrop',
    'sidebar.top-canopy',
    'sidebar.backdrop',
    'sidebar.footer-corner',
    'header.backdrop',
    'titlebar.leading',
    'composer.backdrop',
    'composer.frame',
    'workspace.backdrop',
    'panel.backdrop',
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
export const GUI_CHROME_FITS = ['fill', 'contain', 'cover', 'tile'] as const;
export type GuiChromeFit = (typeof GUI_CHROME_FITS)[number];
export const GUI_CHROME_SEMANTIC_TOKENS = [
    'foreground',
    'mutedForeground',
    'primary',
    'border',
    'background',
] as const;
export type GuiChromeSemanticToken = (typeof GUI_CHROME_SEMANTIC_TOKENS)[number];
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

export type GuiChromeColorVariant = Readonly<{
    dark: string;
    light: string;
}>;

export type GuiChromeGradientVariant = Readonly<{
    dark: string;
    light: string;
}>;

export type GuiChromeBrandReplacement = Readonly<{
    /** Full replacement for the primary brand mark (`YuriMark`). */
    mark?: GuiChromeAssetVariant;
    /** Optional full replacement for the brand wordmark (`YuriWordmark`). */
    wordmark?: GuiChromeAssetVariant;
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

export type GuiChromeHeaderScrimMode = 'default' | 'subtle' | 'none';
export const GUI_CHROME_HEADER_SCRIM_MODES = ['default', 'subtle', 'none'] as const;

export type GuiChromeNumberVariant = Readonly<{
    dark: number;
    light: number;
}>;

export type GuiChromeShaderUniformValue =
    | number
    | GuiChromeNumberVariant
    | GuiChromeColorVariant;

export type GuiChromeShaderSpec = Readonly<{
    /** WGSL fragment shader source exposing `fn shade(uv: vec2f) -> vec4f`. */
    wgsl: string;
    /** Optional scalar or color uniforms (literal colors, semantic tokens, or dark/light variants). */
    uniforms?: Readonly<Record<string, GuiChromeShaderUniformValue>>;
    /** Host-managed low-frequency elapsed-seconds uniform name (e.g. `'time'`). Omit for static shaders. */
    timeUniform?: string;
    /** Optional host-managed reduced-motion uniform name (`1` when reduced motion is enabled, `0` otherwise). */
    reducedUniform?: string;
    /** Low-frequency clock cap in Hz (1..15, default 12). */
    fps?: number;
    /** Render scale multiplier (0.25..1, default 0.5). */
    renderScale?: number;
}>;

export type GuiChromeLayer = Readonly<{
    id: string;
    asset?: GuiChromeAssetVariant;
    fit?: GuiChromeFit;
    tileWidth?: number;
    tileHeight?: number;
    tintColor?: GuiChromeColorVariant;
    gradient?: GuiChromeGradientVariant;
    fill?: GuiChromeColorVariant;
    shader?: GuiChromeShaderSpec;
    mask?: GuiChromeGradientVariant;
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
    /** Keep the user's chat scene visible under a decorative backdrop. */
    overlay?: boolean;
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
    brand?: GuiChromeBrandReplacement;
    chrome?: Readonly<{
        composerRim?: GuiChromeRimStyle;
        sidebarRim?: GuiChromeRimStyle;
        headerScrim?: GuiChromeHeaderScrimMode;
    }>;
    slots: Readonly<Partial<Record<GuiChromeSlotId, GuiChromeSlotSpec>>>;
}>;

export type GuiWireBranding = Readonly<{
    key: string;
    pluginId: string;
    title: string;
    whenThemeIds?: readonly string[];
    logo?: GuiChromeAssetVariant;
    wordmark?: GuiChromeAssetVariant;
}>;

const SLOT_SET = new Set<string>(GUI_CHROME_SLOT_IDS);
const ANCHOR_SET = new Set<string>(GUI_CHROME_ANCHORS);
const FIT_SET = new Set<string>(GUI_CHROME_FITS);
const SEMANTIC_TOKEN_SET = new Set<string>(GUI_CHROME_SEMANTIC_TOKENS);
const HEADER_SCRIM_SET = new Set<string>(GUI_CHROME_HEADER_SCRIM_MODES);
const EASING_SET = new Set<string>(['linear', 'easeIn', 'easeOut', 'easeInOut']);
const PERCENT_RE = /^-?\d+(?:\.\d+)?%$/;
const PNG_DATA_URI_RE = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/;
const WEBP_DATA_URI_RE = /^data:image\/webp;base64,UklGR[A-Za-z0-9+/]*={0,2}$/;
const JPEG_DATA_URI_RE = /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/;
const SVG_DATA_URI_RE = /^data:image\/svg\+xml,[^\r\n]+$/;
const COLOR_RE = /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|rgba?\([^()\r\n]{1,64}\))$/i;
const GRADIENT_RE = /^(?:linear|radial)-gradient\([A-Za-z0-9#%,.\s()+-]{4,512}\)$/i;
const WGSL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const WGSL_SHADE_FN_RE = /\bfn\s+shade\s*\(/;
const WGSL_NSH_TIME_RE = /\bnsh\s*\.\s*time\b/;
const WGSL_UNBOUNDED_LOOP_RE = /\b(?:for|while|loop)\b/;
const MAX_ASSET_BYTES = 1024 * 1024;
const MAX_SVG_BYTES = 64 * 1024;
const MAX_SHADER_WGSL_BYTES = 16 * 1024;
const MAX_SHADER_UNIFORMS = 16;
const MAX_SHADERS_PER_DECORATION = 2;
const MAX_PLUGIN_BYTES = 4 * 1024 * 1024;
const MAX_WINDOW_BYTES = 8 * 1024 * 1024;
const MAX_CONTRIBUTIONS_PER_PLUGIN = 8;
const MAX_CONTRIBUTIONS_PER_WINDOW = 32;
const MAX_LAYERS_PER_SLOT = 24;
const MAX_BRANDING_PER_WINDOW = 64;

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

function isRasterDataUri(value: string): boolean {
    return PNG_DATA_URI_RE.test(value) || WEBP_DATA_URI_RE.test(value) || JPEG_DATA_URI_RE.test(value);
}

function validateWireAssetUri(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > MAX_ASSET_BYTES) {
        throw new Error('Chrome decoration asset exceeds size limit or is invalid');
    }
    if (isRasterDataUri(value)) return value;
    if (SVG_DATA_URI_RE.test(value)) {
        let decoded: string;
        try {
            decoded = decodeURIComponent(value.slice('data:image/svg+xml,'.length));
        } catch {
            throw new Error('Malformed chrome SVG data URI');
        }
        if (decoded.length > MAX_SVG_BYTES) throw new Error('Chrome SVG asset exceeds size limit');
        if (!/^\s*<svg[\s>]/.test(decoded) || /<\s*script\b|<\s*foreignobject\b|\son[a-z]+\s*=|javascript:/i.test(decoded)) {
            throw new Error('Unsafe chrome SVG data URI');
        }
        return value;
    }
    throw new Error('Chrome decoration asset must be an inline SVG, PNG, WebP, or JPEG data URI');
}

function normalizeHostAssetSource(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > MAX_ASSET_BYTES) {
        throw new Error('Chrome decoration asset exceeds size limit or is invalid');
    }
    if (isRasterDataUri(value)) return value;
    if (SVG_DATA_URI_RE.test(value)) {
        let decoded: string;
        try {
            decoded = decodeURIComponent(value.slice('data:image/svg+xml,'.length));
        } catch {
            throw new Error('Malformed chrome SVG data URI');
        }
        return validateGuiSvg(decoded, MAX_SVG_BYTES);
    }
    return validateGuiSvg(value, MAX_SVG_BYTES);
}

function validateAssetVariant(raw: unknown, normalizeAsset: (v: unknown) => string): GuiChromeAssetVariant {
    if (typeof raw === 'string') {
        const uri = normalizeAsset(raw);
        return Object.freeze({ dark: uri, light: uri });
    }
    const obj = record(raw, 'Invalid chrome asset');
    const dark = normalizeAsset(obj.dark ?? obj.svg ?? obj.png ?? obj.webp ?? obj.jpeg);
    const lightSource = obj.light ?? obj.lightSvg ?? obj.lightPng ?? obj.lightWebp ?? obj.lightJpeg;
    const light = lightSource === undefined ? dark : normalizeAsset(lightSource);
    return Object.freeze({ dark, light });
}

function validateColorTokenOrLiteral(value: unknown, label: string): string {
    const str = safeString(value, 64, label).trim();
    if (SEMANTIC_TOKEN_SET.has(str) || COLOR_RE.test(str)) return str;
    throw new Error(`Invalid ${label}`);
}

function validateColorVariant(raw: unknown, label: string): GuiChromeColorVariant {
    if (typeof raw === 'string') {
        const color = validateColorTokenOrLiteral(raw, label);
        return Object.freeze({ dark: color, light: color });
    }
    const obj = record(raw, `Invalid ${label}`);
    const dark = validateColorTokenOrLiteral(obj.dark, `${label}.dark`);
    const light = obj.light === undefined ? dark : validateColorTokenOrLiteral(obj.light, `${label}.light`);
    return Object.freeze({ dark, light });
}

function validateGradientValue(value: unknown, label: string): string {
    const str = safeString(value, 540, label).trim();
    if (!GRADIENT_RE.test(str) || /url\s*\(|expression\s*\(|javascript:/i.test(str)) {
        throw new Error(`Invalid ${label}`);
    }
    let depth = 0;
    for (const ch of str) {
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth < 0) throw new Error(`Invalid ${label}`);
        }
    }
    if (depth !== 0) throw new Error(`Invalid ${label}`);
    return str;
}

function validateGradientVariant(raw: unknown, label: string): GuiChromeGradientVariant {
    if (typeof raw === 'string') {
        const value = validateGradientValue(raw, label);
        return Object.freeze({ dark: value, light: value });
    }
    const obj = record(raw, `Invalid ${label}`);
    const dark = validateGradientValue(obj.dark, `${label}.dark`);
    const light = obj.light === undefined ? dark : validateGradientValue(obj.light, `${label}.light`);
    return Object.freeze({ dark, light });
}

function validateBrandReplacement(raw: unknown, normalizeAsset: (v: unknown) => string): GuiChromeBrandReplacement {
    const obj = record(raw, 'Invalid chrome brand replacement');
    const markSource = obj.mark ?? obj.logo;
    const mark = markSource === undefined ? undefined : validateAssetVariant(markSource, normalizeAsset);
    const wordmark = obj.wordmark === undefined ? undefined : validateAssetVariant(obj.wordmark, normalizeAsset);
    if (!mark && !wordmark) throw new Error('Chrome brand replacement requires mark or wordmark');
    return Object.freeze({
        ...(mark ? { mark } : {}),
        ...(wordmark ? { wordmark } : {}),
    });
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

function validateWgslIdentifier(value: unknown, label: string): string {
    const str = safeString(value, 32, label).trim();
    if (!WGSL_IDENT_RE.test(str)) throw new Error(`Invalid ${label}`);
    return str;
}

function validateShaderUniformValue(raw: unknown, label: string): GuiChromeShaderUniformValue {
    if (typeof raw === 'number') {
        return finiteNumber(raw, -10_000, 10_000, label);
    }
    if (typeof raw === 'string') {
        return validateColorVariant(raw, label);
    }
    const obj = record(raw, `Invalid ${label}`);
    if (typeof obj.dark === 'number') {
        const dark = finiteNumber(obj.dark, -10_000, 10_000, `${label}.dark`);
        const light = obj.light === undefined ? dark : finiteNumber(obj.light, -10_000, 10_000, `${label}.light`);
        return Object.freeze({ dark, light });
    }
    return validateColorVariant(obj, label);
}

function validateShader(raw: unknown): GuiChromeShaderSpec {
    const obj = record(raw, 'Invalid chrome shader');
    const wgsl = safeString(obj.wgsl, MAX_SHADER_WGSL_BYTES, 'shader.wgsl');
    if (new TextEncoder().encode(wgsl).byteLength > MAX_SHADER_WGSL_BYTES) {
        throw new Error('Chrome shader WGSL exceeds 16 KiB limit');
    }
    if (!WGSL_SHADE_FN_RE.test(wgsl)) {
        throw new Error('Chrome shader WGSL must define fn shade(uv: vec2f) -> vec4f');
    }
    if (WGSL_NSH_TIME_RE.test(wgsl) || /\bnsh\b(?!\s*\.\s*size\b)/.test(wgsl)) {
        throw new Error('Chrome shader WGSL must not read nsh.time directly; declare timeUniform instead');
    }
    if (WGSL_UNBOUNDED_LOOP_RE.test(wgsl)) {
        throw new Error('Chrome shader WGSL must not use for, while or loop statements');
    }
    let uniforms: Readonly<Record<string, GuiChromeShaderUniformValue>> | undefined;
    if (obj.uniforms !== undefined) {
        const map = record(obj.uniforms, 'Invalid shader.uniforms');
        const entries = Object.entries(map);
        if (entries.length > MAX_SHADER_UNIFORMS) {
            throw new Error(`Chrome shader allows at most ${MAX_SHADER_UNIFORMS} uniforms`);
        }
        const next: Record<string, GuiChromeShaderUniformValue> = {};
        for (const [key, val] of entries) {
            const name = validateWgslIdentifier(key, 'shader uniform name');
            next[name] = validateShaderUniformValue(val, `shader.uniforms.${name}`);
        }
        if (Object.keys(next).length > 0) uniforms = Object.freeze(next);
    }
    const timeUniform = obj.timeUniform === undefined ? undefined : validateWgslIdentifier(obj.timeUniform, 'shader.timeUniform');
    const reducedUniform = obj.reducedUniform === undefined ? undefined : validateWgslIdentifier(obj.reducedUniform, 'shader.reducedUniform');
    const fps = obj.fps === undefined ? undefined : finiteNumber(obj.fps, 1, 15, 'shader.fps');
    const renderScale = obj.renderScale === undefined ? undefined : finiteNumber(obj.renderScale, 0.25, 1, 'shader.renderScale');
    return Object.freeze({
        wgsl,
        ...(uniforms ? { uniforms } : {}),
        ...(timeUniform ? { timeUniform } : {}),
        ...(reducedUniform ? { reducedUniform } : {}),
        ...(fps !== undefined ? { fps } : {}),
        ...(renderScale !== undefined ? { renderScale } : {}),
    });
}

function validateLayer(raw: unknown, seenIds: Set<string>, normalizeAsset: (v: unknown) => string): GuiChromeLayer {
    const obj = record(raw, 'Invalid chrome layer');
    const id = safeString(obj.id, 128, 'layer.id');
    if (seenIds.has(id)) throw new Error(`Duplicate chrome layer id: ${id}`);
    seenIds.add(id);
    const asset = obj.asset === undefined ? undefined : validateAssetVariant(obj.asset, normalizeAsset);
    const gradient = obj.gradient === undefined ? undefined : validateGradientVariant(obj.gradient, 'layer.gradient');
    const fill = obj.fill === undefined ? undefined : validateColorVariant(obj.fill, 'layer.fill');
    const shader = obj.shader === undefined ? undefined : validateShader(obj.shader);
    if (!asset && !gradient && !fill && !shader) {
        throw new Error('Chrome layer requires at least one visual source (asset, gradient, fill, or shader)');
    }
    const fit = obj.fit === undefined ? undefined : String(obj.fit);
    if (fit !== undefined && !FIT_SET.has(fit)) throw new Error(`Invalid chrome layer fit: ${fit}`);
    const tileWidth = obj.tileWidth === undefined ? undefined : finiteNumber(obj.tileWidth, 16, 2048, 'layer.tileWidth');
    const tileHeight = obj.tileHeight === undefined ? undefined : finiteNumber(obj.tileHeight, 16, 2048, 'layer.tileHeight');
    const tintColor = obj.tintColor === undefined ? undefined : validateColorVariant(obj.tintColor, 'layer.tintColor');
    const mask = obj.mask === undefined ? undefined : validateGradientVariant(obj.mask, 'layer.mask');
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
        ...(asset ? { asset } : {}),
        ...(fit ? { fit: fit as GuiChromeFit } : {}),
        ...(tileWidth !== undefined ? { tileWidth } : {}),
        ...(tileHeight !== undefined ? { tileHeight } : {}),
        ...(tintColor ? { tintColor } : {}),
        ...(gradient ? { gradient } : {}),
        ...(fill ? { fill } : {}),
        ...(shader ? { shader } : {}),
        ...(mask ? { mask } : {}),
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
    if (obj.overlay !== undefined && typeof obj.overlay !== 'boolean') throw new Error('Invalid slot.overlay');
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
        ...(obj.overlay === true ? { overlay: true } : {}),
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

    const brand = obj.brand === undefined ? undefined : validateBrandReplacement(obj.brand, normalizeAsset);

    let chrome: GuiChromeDecoration['chrome'];
    if (obj.chrome !== undefined) {
        const rawChrome = record(obj.chrome, 'Invalid chrome rim configuration');
        const composerRim = rawChrome.composerRim === undefined ? undefined : validateRim(rawChrome.composerRim);
        const sidebarRim = rawChrome.sidebarRim === undefined ? undefined : validateRim(rawChrome.sidebarRim);
        let headerScrim: GuiChromeHeaderScrimMode | undefined;
        if (rawChrome.headerScrim !== undefined) {
            const mode = safeString(rawChrome.headerScrim, 16, 'chrome.headerScrim').trim();
            if (!HEADER_SCRIM_SET.has(mode)) throw new Error(`Invalid chrome.headerScrim: ${mode}`);
            headerScrim = mode as GuiChromeHeaderScrimMode;
        }
        if (composerRim || sidebarRim || headerScrim) {
            chrome = Object.freeze({
                ...(composerRim ? { composerRim } : {}),
                ...(sidebarRim ? { sidebarRim } : {}),
                ...(headerScrim ? { headerScrim } : {}),
            });
        }
    }

    const rawSlots = obj.slots === undefined ? {} : record(obj.slots, 'Invalid chrome slots');
    const slots: Partial<Record<GuiChromeSlotId, GuiChromeSlotSpec>> = {};
    let shaderCount = 0;
    for (const [slotId, slotValue] of Object.entries(rawSlots)) {
        if (!SLOT_SET.has(slotId)) throw new Error(`Unsupported chrome slot: ${slotId}`);
        const slot = validateSlot(slotValue, normalizeAsset);
        for (const layer of slot.layers) {
            if (layer.shader) shaderCount += 1;
        }
        if (shaderCount > MAX_SHADERS_PER_DECORATION) {
            throw new Error(`Chrome decoration allows at most ${MAX_SHADERS_PER_DECORATION} shader layers`);
        }
        slots[slotId as GuiChromeSlotId] = slot;
    }
    if (!brand && !chrome && Object.keys(slots).length === 0) {
        throw new Error('Chrome decoration must provide at least one brand, slot, or chrome rim');
    }

    return Object.freeze({
        key,
        pluginId,
        id,
        title,
        ...(whenThemeIds ? { whenThemeIds } : {}),
        ...(brand ? { brand } : {}),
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

/** Pure wire validator for inline `theme.chrome` inside Host Theme JSON files (safe in QuickJS / NSH). */
export function readGuiThemeChrome(themeId: string, raw: unknown): GuiChromeDecoration | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    try {
        const obj = raw as Record<string, unknown>;
        const encoded = JSON.stringify(obj);
        if (new TextEncoder().encode(encoded).byteLength > MAX_PLUGIN_BYTES) return null;
        const rimSource = obj.chrome ?? (obj.composerRim !== undefined || obj.sidebarRim !== undefined || obj.headerScrim !== undefined
            ? {
                ...(obj.composerRim !== undefined ? { composerRim: obj.composerRim } : {}),
                ...(obj.sidebarRim !== undefined ? { sidebarRim: obj.sidebarRim } : {}),
                ...(obj.headerScrim !== undefined ? { headerScrim: obj.headerScrim } : {}),
            }
            : undefined);
        const normalizedInput: Record<string, unknown> = {
            id: `theme:${themeId}`,
            title: themeId,
            whenThemeIds: [themeId],
            ...(obj.brand !== undefined ? { brand: obj.brand } : {}),
            ...(rimSource !== undefined ? { chrome: rimSource } : {}),
            ...(obj.slots !== undefined ? { slots: obj.slots } : {}),
        };
        return validateDecoration('yuri.theme.inline', normalizedInput, new Set<string>(), validateWireAssetUri);
    } catch {
        return null;
    }
}

/** Pure wire validator for `yuri.branding` synced into NSH (no DOMParser dependency). */
export function readGuiBranding(value: unknown): readonly GuiWireBranding[] {
    if (!Array.isArray(value) || value.length > MAX_BRANDING_PER_WINDOW) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
    }
    const encoded = JSON.stringify(value);
    if (new TextEncoder().encode(encoded).byteLength > MAX_WINDOW_BYTES) {
        throw new Error('GUI_PLUGIN_INVALID_INPUT');
    }
    const seenKeys = new Set<string>();
    return Object.freeze(
        value.map((item): GuiWireBranding => {
            const obj = record(item, 'GUI_PLUGIN_INVALID_INPUT');
            const key = safeString(obj.key, 1024, 'branding.key');
            if (seenKeys.has(key)) throw new Error('GUI_PLUGIN_INVALID_INPUT');
            seenKeys.add(key);
            const pluginId = safeString(obj.pluginId, 1024, 'branding.pluginId');
            const title = safeString(obj.title, 128, 'branding.title');
            let whenThemeIds: readonly string[] | undefined;
            if (obj.whenThemeIds !== undefined) {
                if (!Array.isArray(obj.whenThemeIds) || obj.whenThemeIds.length === 0 || obj.whenThemeIds.length > 32) {
                    throw new Error('GUI_PLUGIN_INVALID_INPUT');
                }
                whenThemeIds = Object.freeze(obj.whenThemeIds.map((tid) => safeString(tid, 256, 'whenThemeId')));
            }
            const logo = obj.logo === undefined ? undefined : validateAssetVariant(obj.logo, validateWireAssetUri);
            const wordmark = obj.wordmark === undefined ? undefined : validateAssetVariant(obj.wordmark, validateWireAssetUri);
            if (!logo && !wordmark) throw new Error('GUI_PLUGIN_INVALID_INPUT');
            return Object.freeze({
                key,
                pluginId,
                title,
                ...(whenThemeIds ? { whenThemeIds } : {}),
                ...(logo ? { logo } : {}),
                ...(wordmark ? { wordmark } : {}),
            });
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
        if (bytes > MAX_PLUGIN_BYTES) throw new Error('Chrome decoration resources exceed 4 MiB');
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
