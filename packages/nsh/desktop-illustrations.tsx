import {
  createAnimatedValue,
  effect,
  Image,
  lifecycle,
  reduceMotion,
  Scroll,
  Text,
  View,
  type ViewStyle,
} from 'nsh';
import { Button } from 'nsh/base';
import {
  fileNonPreviewableArtwork,
  filePreviewUnavailableArtwork,
  type FileNonPreviewableBadge,
} from '../ui/src/lib/filePreviewUnavailableArtwork';
import { tasksAllDoneArtwork } from '../ui/src/lib/tasksAllDoneArtwork';
import { YuriMark } from './branding';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopPalette,
  type DesktopPalette,
} from './desktop-theme';
import { t } from './i18n';
import { DesktopChromeSlot, hasActiveChromeSlot } from './desktop-chrome-slot';

function serializeSvgElement(
  tag: string,
  props: Record<string, string | number>,
  colorMap: Readonly<Record<string, string>>,
): string {
  const attrs = Object.entries(props)
    .map(([name, value]) => {
      const attrName = name.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
      const attrValue = typeof value === 'string' ? (colorMap[value] ?? value) : String(value);
      return `${attrName}="${attrValue}"`;
    })
    .join(' ');
  return `<${tag} ${attrs}/>`;
}

/**
 * Serializes Electron's shared `filePreviewUnavailableArtwork` SVG geometry
 * using the active desktop theme palette.
 */
function buildDesktopFilePreviewUnavailableArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'muted' | 'card' | 'border' | 'error'>,
): string {
  const colorMap: Record<string, string> = {
    currentColor: palette.mutedForeground,
    'var(--surface-muted)': palette.muted,
    'var(--surface-elevated)': palette.card,
    'var(--interactive-border)': palette.border,
    'var(--status-error)': palette.error,
  };
  const shapes = filePreviewUnavailableArtwork.map(([tag, props]) =>
    serializeSvgElement(tag, props, colorMap),
  );
  return (
    'data:image/svg+xml,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" fill="none">${shapes.join('')}</svg>`,
    )
  );
}

/**
 * Serializes Electron's shared `tasksAllDoneArtwork` SVG geometry using the
 * active desktop theme palette and cutout surface color.
 */
function buildDesktopTasksAllDoneArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'sidebar' | 'background'>,
  cutoutColor?: string,
): string {
  const fg = palette.mutedForeground;
  const bg = cutoutColor ?? palette.sidebar ?? palette.background;
  const colorMap = { currentColor: fg };
  const paperShapes = tasksAllDoneArtwork.paper
    .map(([tag, props]) => serializeSvgElement(tag, props, colorMap))
    .join('');
  const accentShapes = tasksAllDoneArtwork.accents
    .map(([tag, props]) => serializeSvgElement(tag, props, colorMap))
    .join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${tasksAllDoneArtwork.size}" height="${tasksAllDoneArtwork.size}" viewBox="0 0 ${tasksAllDoneArtwork.size} ${tasksAllDoneArtwork.size}" fill="none" stroke="${fg}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    serializeSvgElement('circle', tasksAllDoneArtwork.backdrop, colorMap) +
    `<g transform="${tasksAllDoneArtwork.paperTransform}">${paperShapes}</g>` +
    serializeSvgElement('circle', tasksAllDoneArtwork.seal, colorMap) +
    serializeSvgElement('path', { ...tasksAllDoneArtwork.check, stroke: bg }, colorMap) +
    accentShapes +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Folded-document outline matching Electron's `GuiPreviewLoading.tsx` (80×80).
 * Animated content lines are layered natively on top so pulsing works without
 * relying on CSS/SMIL animations inside static SVG image decoding.
 */
function buildDesktopGuiPreviewDocumentSvgUri(strokeColor: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80" fill="none">` +
    `<path d="M23 9h23l13 13v43a6 6 0 0 1-6 6H23a6 6 0 0 1-6-6V15a6 6 0 0 1 6-6Z" stroke="${strokeColor}" stroke-width="1.5" opacity="0.45"/>` +
    `<path d="M46 9v10a3 3 0 0 0 3 3h10" stroke="${strokeColor}" stroke-width="1.5" opacity="0.45"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Studio acoustic stage SVG illustration (280×160) framing the centered
 * microphone test button with multi-stop radial ambient aura, concentric
 * orbital rings, twin luminous swept arcs, acoustic emission brackets,
 * symmetric equalizer bars, and Yuri's signature star accents.
 * Shared by desktop and mobile microphone test sheets across light & dark themes.
 */
export function buildDesktopDictationRingArtworkUri(options: {
  stroke: string;
  accent: string;
  recording: boolean;
  dark?: boolean;
  state?: 'idle' | 'recording' | 'busy' | 'failed' | 'done';
}): string {
  const { stroke, accent, recording } = options;
  const dark = options.dark !== false;
  const mode = options.state ?? (recording ? 'recording' : 'idle');
  const active = mode === 'recording';
  const busy = mode === 'busy';
  const failed = mode === 'failed';
  const done = mode === 'done';
  // Light surfaces need slightly stronger contrast for hairline rings and bars.
  const k = dark ? 1 : 1.24;
  const op = (n: number) => Math.min(0.95, n * k).toFixed(2);

  const glowCenterOpacity = active ? op(0.32) : failed ? op(0.22) : done ? op(0.24) : busy ? op(0.22) : op(0.16);
  const glowMidOpacity = active ? op(0.12) : failed ? op(0.08) : done ? op(0.09) : op(0.05);
  const outerRingOpacity = active ? op(0.28) : failed ? op(0.22) : done ? op(0.24) : op(0.15);
  const innerRingOpacity = active ? op(0.28) : failed ? op(0.18) : op(0.14);
  const bezelRingOpacity = active ? op(0.24) : op(0.10);
  const arcOpacity = active ? '0.88' : failed ? op(0.56) : done ? op(0.66) : busy ? op(0.68) : op(0.46);
  const outerArcOpacity = active ? '0.52' : done ? op(0.34) : op(0.22);
  const waveInnerOpacity = active ? op(0.68) : failed ? op(0.22) : done ? op(0.42) : busy ? op(0.46) : op(0.26);
  const waveOuterOpacity = active ? op(0.34) : done ? op(0.18) : op(0.11);
  const barColor = active || done ? accent : stroke;
  const barPrimaryOpacity = active ? '0.88' : failed ? op(0.30) : done ? op(0.56) : busy ? op(0.52) : op(0.36);
  const barMidOpacity = active ? op(0.56) : failed ? op(0.20) : done ? op(0.34) : op(0.22);
  const barOuterOpacity = active ? op(0.32) : failed ? op(0.12) : op(0.13);
  const sparkleColor = active || done || failed ? accent : stroke;
  const sparkleOpacity = active ? '0.78' : done ? op(0.62) : failed ? op(0.46) : op(0.36);
  const tickOpacity = active ? op(0.48) : op(0.20);

  // Symmetric 5-bar equalizer heights react subtly to recording vs resting states.
  const bars = active
    ? [
        { xL: 54, xR: 223, h: 30, fill: accent, o: barPrimaryOpacity },
        { xL: 45, xR: 232, h: 46, fill: barColor, o: barPrimaryOpacity },
        { xL: 36, xR: 241, h: 34, fill: barColor, o: barMidOpacity },
        { xL: 27, xR: 250, h: 20, fill: barColor, o: barOuterOpacity },
        { xL: 18, xR: 259, h: 10, fill: barColor, o: barOuterOpacity },
      ]
    : [
        { xL: 54, xR: 223, h: 22, fill: accent, o: barPrimaryOpacity },
        { xL: 45, xR: 232, h: 36, fill: barColor, o: barPrimaryOpacity },
        { xL: 36, xR: 241, h: 24, fill: barColor, o: barMidOpacity },
        { xL: 27, xR: 250, h: 14, fill: barColor, o: barOuterOpacity },
        { xL: 18, xR: 259, h: 8, fill: barColor, o: barOuterOpacity },
      ];
  const barRects = bars
    .map(({ xL, xR, h, fill, o }) => {
      const y = (80 - h / 2).toFixed(1);
      return (
        `<rect x="${xL}" y="${y}" width="3" height="${h}" rx="1.5" fill="${fill}" fill-opacity="${o}"/>` +
        `<rect x="${xR}" y="${y}" width="3" height="${h}" rx="1.5" fill="${fill}" fill-opacity="${o}"/>`
      );
    })
    .join('');

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="280" height="160" viewBox="0 0 280 160" fill="none">` +
    `<defs>` +
    `<radialGradient id="micGlow" cx="140" cy="80" r="78" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="${accent}" stop-opacity="${glowCenterOpacity}"/>` +
    `<stop offset="50%" stop-color="${accent}" stop-opacity="${glowMidOpacity}"/>` +
    `<stop offset="100%" stop-color="${accent}" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<linearGradient id="arcTop" x1="112" y1="22" x2="192" y2="54" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="${accent}" stop-opacity="0"/>` +
    `<stop offset="50%" stop-color="${accent}" stop-opacity="${arcOpacity}"/>` +
    `<stop offset="100%" stop-color="${accent}" stop-opacity="0"/>` +
    `</linearGradient>` +
    `<linearGradient id="arcBottom" x1="168" y1="138" x2="88" y2="106" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="${accent}" stop-opacity="0"/>` +
    `<stop offset="50%" stop-color="${accent}" stop-opacity="${arcOpacity}"/>` +
    `<stop offset="100%" stop-color="${accent}" stop-opacity="0"/>` +
    `</linearGradient>` +
    `<linearGradient id="outerArc" x1="90" y1="24" x2="192" y2="30" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="${accent}" stop-opacity="0"/>` +
    `<stop offset="50%" stop-color="${accent}" stop-opacity="${outerArcOpacity}"/>` +
    `<stop offset="100%" stop-color="${accent}" stop-opacity="0"/>` +
    `</linearGradient>` +
    `</defs>` +
    // Soft ambient radial aura behind the mic orb
    `<circle cx="140" cy="80" r="78" fill="url(#micGlow)"/>` +
    // Concentric precision orbital rings (integer dasharray only for tiny-skia safety)
    `<circle cx="140" cy="80" r="70" stroke="${active || failed ? accent : stroke}" stroke-opacity="${outerRingOpacity}" stroke-width="1" stroke-dasharray="3 6"/>` +
    `<circle cx="140" cy="80" r="60" stroke="${stroke}" stroke-opacity="${innerRingOpacity}" stroke-width="1"/>` +
    `<circle cx="140" cy="80" r="51" stroke="${active ? accent : stroke}" stroke-opacity="${bezelRingOpacity}" stroke-width="0.75"/>` +
    // Swept luminous orbital arcs (explicit paths avoid dash flattening warnings)
    `<path d="M113 26A60 60 0 0 1 190 47" stroke="url(#arcTop)" stroke-width="2" stroke-linecap="round"/>` +
    `<path d="M167 134A60 60 0 0 1 90 113" stroke="url(#arcBottom)" stroke-width="2" stroke-linecap="round"/>` +
    `<path d="M98 24A70 70 0 0 1 182 24" stroke="url(#outerArc)" stroke-width="1.25" stroke-linecap="round"/>` +
    // Studio dial cardinal ticks & diagonal micro-nodes
    `<path d="M140 6v5M140 149v5M66 80h5M209 80h5" stroke="${active ? accent : stroke}" stroke-opacity="${tickOpacity}" stroke-width="1.25" stroke-linecap="round"/>` +
    `<circle cx="97.5" cy="37.5" r="1.4" fill="${active ? accent : stroke}" fill-opacity="${tickOpacity}"/>` +
    `<circle cx="182.5" cy="122.5" r="1.4" fill="${active ? accent : stroke}" fill-opacity="${tickOpacity}"/>` +
    // Dual-layer acoustic emission wave brackets flanking left and right
    `<path d="M72 58a28 28 0 0 0 0 44" stroke="${accent}" stroke-opacity="${waveInnerOpacity}" stroke-width="1.5" stroke-linecap="round"/>` +
    `<path d="M208 58a28 28 0 0 1 0 44" stroke="${accent}" stroke-opacity="${waveInnerOpacity}" stroke-width="1.5" stroke-linecap="round"/>` +
    `<path d="M64 51a37 37 0 0 0 0 58" stroke="${accent}" stroke-opacity="${waveOuterOpacity}" stroke-width="1.15" stroke-linecap="round"/>` +
    `<path d="M216 51a37 37 0 0 1 0 58" stroke="${accent}" stroke-opacity="${waveOuterOpacity}" stroke-width="1.15" stroke-linecap="round"/>` +
    // Subtle horizon baseline beneath the equalizer wings
    `<path d="M14 80h46M220 80h46" stroke="${stroke}" stroke-opacity="${op(0.08)}" stroke-width="1" stroke-linecap="round"/>` +
    // Symmetric acoustic equalizer bars
    barRects +
    // Delicate 4-point Yuri sparkles & constellation dots
    `<path d="M56 24q0 4.6-4.6 4.6q4.6 0 4.6 4.6q0-4.6 4.6-4.6q-4.6 0-4.6-4.6z" fill="${sparkleColor}" fill-opacity="${sparkleOpacity}"/>` +
    `<path d="M226 122q0 3.8-3.8 3.8q3.8 0 3.8 3.8q0-3.8 3.8-3.8q-3.8 0-3.8-3.8z" fill="${sparkleColor}" fill-opacity="${sparkleOpacity}"/>` +
    `<circle cx="232" cy="32" r="2.2" fill="${accent}" fill-opacity="${active ? '0.68' : op(0.32)}"/>` +
    `<circle cx="48" cy="128" r="2" fill="${stroke}" fill-opacity="${op(0.24)}"/>` +
    `<circle cx="80" cy="140" r="1.5" fill="${accent}" fill-opacity="${active ? '0.52' : op(0.24)}"/>` +
    `<circle cx="202" cy="20" r="1.6" fill="${stroke}" fill-opacity="${op(0.22)}"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Illustrated client-to-host connection bridge SVG (240×160) shared by global
 * connecting/loading states across Desktop Chat, Sidebar, and Pickers.
 * Animated signal beads are layered natively on top via `createAnimatedValue`
 * so motion runs at 60fps and respects `reduceMotion()`.
 */
export function buildDesktopConnectingArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'muted' | 'card' | 'border' | 'primary'>,
): string {
  const fg = palette.mutedForeground;
  const muted = palette.muted;
  const card = palette.card;
  const border = palette.border;
  const accent = palette.primary;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" fill="none">` +
    `<circle cx="120" cy="82" r="56" fill="${muted}" opacity="0.78"/>` +
    `<circle cx="120" cy="82" r="68" stroke="${fg}" stroke-opacity="0.1" stroke-width="1.25" stroke-dasharray="4 6"/>` +
    // Left node: local client window card
    `<rect x="24" y="48" width="68" height="58" rx="12" fill="${card}" stroke="${border}" stroke-width="1.75"/>` +
    `<rect x="31" y="55" width="54" height="44" rx="7" stroke="${fg}" stroke-opacity="0.22" stroke-width="1.25" stroke-dasharray="3 4"/>` +
    `<circle cx="40" cy="64" r="2.2" fill="${fg}" opacity="0.28"/>` +
    `<circle cx="48" cy="64" r="2.2" fill="${fg}" opacity="0.2"/>` +
    `<rect x="38" y="74" width="34" height="5" rx="2.5" fill="${fg}" opacity="0.2"/>` +
    `<rect x="38" y="84" width="24" height="5" rx="2.5" fill="${fg}" opacity="0.13"/>` +
    // Right node: remote / host server stack
    `<rect x="148" y="42" width="68" height="30" rx="10" fill="${card}" stroke="${border}" stroke-width="1.75"/>` +
    `<circle cx="161" cy="57" r="3.5" fill="${accent}" opacity="0.45"/>` +
    `<rect x="171" y="54.5" width="32" height="5" rx="2.5" fill="${fg}" opacity="0.22"/>` +
    `<rect x="148" y="80" width="68" height="30" rx="10" fill="${card}" stroke="${border}" stroke-width="1.75"/>` +
    `<circle cx="161" cy="95" r="3.5" fill="${fg}" opacity="0.24"/>` +
    `<rect x="171" y="92.5" width="26" height="5" rx="2.5" fill="${fg}" opacity="0.16"/>` +
    // Curved dashed link bridge
    `<path d="M94 77Q120 62 146 77" stroke="${fg}" stroke-opacity="0.3" stroke-width="1.75" stroke-dasharray="4 5" stroke-linecap="round"/>` +
    // Subtle decorative sparks echoing Electron / ModelPicker empty illustrations
    `<path d="M120 26v8m-4-4h8" stroke="${fg}" stroke-opacity="0.28" stroke-width="1.75" stroke-linecap="round"/>` +
    `<circle cx="52" cy="30" r="2.5" fill="${fg}" opacity="0.2"/>` +
    `<circle cx="192" cy="126" r="3" fill="${fg}" opacity="0.18"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Delicate concentric orbital ring SVG (188×188) framing the centered YuriMark
 * on the global startup / remote-connecting splash screen.
 */
export function buildDesktopStartupConnectingRingUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'primary'>,
): string {
  const fg = palette.mutedForeground;
  const accent = palette.primary;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="188" height="188" viewBox="0 0 188 188" fill="none">` +
    `<circle cx="94" cy="94" r="88" stroke="${fg}" stroke-opacity="0.12" stroke-width="1" stroke-dasharray="4 7"/>` +
    `<circle cx="94" cy="94" r="76" stroke="${fg}" stroke-opacity="0.18" stroke-width="1.25"/>` +
    `<circle cx="94" cy="94" r="76" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.75" stroke-dasharray="34 444" stroke-linecap="round" transform="rotate(-118 94 94)"/>` +
    `<circle cx="170" cy="70" r="2.5" fill="${fg}" opacity="0.28"/>` +
    `<circle cx="24" cy="126" r="2" fill="${fg}" opacity="0.22"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

function createPreviewLinePulse(delayMs: number) {
  const opacity = createAnimatedValue(0.65);
  effect(() => {
    if (reduceMotion() || lifecycle() !== 'active') {
      opacity.set(0.65);
      return;
    }
    opacity.set(0.25);
    void opacity.keyframes([0.25, 1, 1, 0.25], {
      duration: 1800,
      delay: delayMs,
      easing: 'easeInOut',
      iterations: 'infinite',
      frameRate: 24,
    });
    return () => {
      void opacity.stop();
    };
  });
  return opacity;
}

/**
 * Clean Git working-tree illustration SVG (120×120): a calm repository card
 * with a settled commit-branch graph and an emerald-accented check seal,
 * matching Yuri's geometric line-art aesthetic across light and dark themes.
 */
export function buildDesktopGitCleanArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'card' | 'border' | 'success'>,
): string {
  const fg = palette.mutedForeground;
  const card = palette.card;
  const border = palette.border;
  const success = palette.success;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120" fill="none">` +
    // Soft ambient backdrop & delicate dashed orbital halo
    `<circle cx="60" cy="60" r="44" fill="${fg}" fill-opacity="0.06"/>` +
    `<circle cx="60" cy="60" r="51" stroke="${fg}" stroke-opacity="0.11" stroke-width="1" stroke-dasharray="3 5"/>` +
    // Slightly tilted repository card with minimalist Git branch/merge graph
    `<g transform="rotate(-4 56 58)">` +
    `<rect x="28" y="26" width="56" height="64" rx="10" fill="${card}" fill-opacity="0.92" stroke="${border}" stroke-width="1.5"/>` +
    `<path d="M44 41v34" stroke="${fg}" stroke-opacity="0.45" stroke-width="1.8" stroke-linecap="round"/>` +
    `<path d="M64 49c0 9-20 7-20 17" stroke="${fg}" stroke-opacity="0.4" stroke-width="1.8" stroke-linecap="round"/>` +
    `<circle cx="44" cy="41" r="4" fill="${card}" stroke="${fg}" stroke-opacity="0.7" stroke-width="1.8"/>` +
    `<circle cx="44" cy="75" r="4" fill="${card}" stroke="${fg}" stroke-opacity="0.55" stroke-width="1.8"/>` +
    `<circle cx="64" cy="49" r="3.6" fill="${card}" stroke="${fg}" stroke-opacity="0.6" stroke-width="1.8"/>` +
    `<path d="M55 72h16" stroke="${fg}" stroke-opacity="0.26" stroke-width="1.8" stroke-linecap="round"/>` +
    `<path d="M55 78h11" stroke="${fg}" stroke-opacity="0.18" stroke-width="1.8" stroke-linecap="round"/>` +
    `</g>` +
    // Bottom-right clean check seal badge
    `<circle cx="82" cy="80" r="19" fill="${success}" fill-opacity="0.08"/>` +
    `<circle cx="82" cy="80" r="15" fill="${card}" stroke="${success}" stroke-opacity="0.48" stroke-width="1.5"/>` +
    `<path d="M75.5 80.5l4.2 4.2 8.8-9.2" stroke="${success}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>` +
    // Delicate sparkle & dot accents echoing tasksAllDoneArtwork
    `<path d="M21 31q0 4.5-4.5 4.5q4.5 0 4.5 4.5q0-4.5 4.5-4.5q-4.5 0-4.5-4.5z" fill="${fg}" fill-opacity="0.5"/>` +
    `<path d="M97 26q0 3.2-3.2 3.2q3.2 0 3.2 3.2q0-3.2 3.2-3.2q-3.2 0-3.2-3.2z" fill="${fg}" fill-opacity="0.38"/>` +
    `<circle cx="16" cy="72" r="2" fill="${fg}" fill-opacity="0.32"/>` +
    `<circle cx="104" cy="54" r="1.8" fill="${fg}" fill-opacity="0.28"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Centered clean-working-tree empty state with Git branch-check SVG illustration,
 * primary heading, and descriptive subtitle. Shared by Git sidebar, Changes sheet,
 * and Diff workbench empty views.
 */
export function DesktopGitCleanEmpty(props: {
  testID?: string;
  artworkTestID?: string;
  title?: string;
  description?: string;
  compact?: boolean;
  size?: number;
  palette?: Pick<DesktopPalette, 'foreground' | 'mutedForeground' | 'card' | 'border' | 'success'>;
  style?: ViewStyle;
}) {
  const p = () => props.palette ?? desktopPalette();
  const compact = () => props.compact === true;
  const dim = () => props.size ?? (compact() ? 92 : 108);
  const titleText = () => props.title ?? t('gitView.empty.cleanTitle');
  const descText = () => props.description ?? t('gitView.empty.cleanDescription');
  return (
    <View
      testID={props.testID ?? 'git-clean-empty-state'}
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: compact() ? 20 : 28,
        paddingTop: compact() ? 20 : 28,
        paddingBottom: compact() ? 40 : 48,
        ...props.style,
      }}
    >
      <View style={{ width: '100%', maxWidth: compact() ? 220 : 280, alignItems: 'center' }}>
        <Image
          testID={props.artworkTestID ?? 'git-clean-empty-artwork'}
          accessible={false}
          src={buildDesktopGitCleanArtworkUri(p())}
          style={{ width: dim(), height: dim() }}
        />
        <Text
          style={{
            marginTop: compact() ? 10 : 14,
            fontSize: compact() ? 13 : 14,
            lineHeight: compact() ? 18 : 20,
            fontWeight: '600',
            color: p().foreground,
            textAlign: 'center',
          }}
        >
          {titleText()}
        </Text>
        <If when={!!descText()}>
          <Text
            style={{
              marginTop: 5,
              fontSize: 12,
              lineHeight: 17,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {descText()}
          </Text>
        </If>
      </View>
    </View>
  );
}

/**
 * Electron `SidebarTaskList` empty-tasks illustration (`size-20` clipboard with check seal).
 */
export function DesktopTasksAllDoneEmpty(props: {
  testID?: string;
  artworkTestID?: string;
  message?: string;
  surfaceColor?: string;
  size?: number;
}) {
  const p = () => desktopPalette();
  const dim = () => props.size ?? 80;
  return (
    <View
      testID={props.testID ?? 'desktop-sidebar-tasks-empty'}
      style={{
        paddingTop: 24,
        paddingBottom: 8,
        paddingHorizontal: 12,
        alignItems: 'center',
        gap: 4,
      }}
    >
      <If
        when={hasActiveChromeSlot('empty.tasks')}
        else={() => (
          <Image
            testID={props.artworkTestID ?? 'desktop-tasks-all-done-artwork'}
            accessible={false}
            src={buildDesktopTasksAllDoneArtworkUri(p(), props.surfaceColor ?? p().sidebar)}
            style={{ width: dim(), height: dim() }}
          />
        )}
      >
        <DesktopChromeSlot slot="empty.tasks" testID={props.artworkTestID ?? 'desktop-tasks-all-done-artwork'} />
      </If>
      <Text
        style={{
          fontSize: 12,
          lineHeight: 16,
          color: p().mutedForeground,
          textAlign: 'center',
        }}
      >
        {props.message ?? t('sessions.sidebar.task.empty')}
      </Text>
    </View>
  );
}

/**
 * Serializes the shared `fileNonPreviewableArtwork` SVG geometry (160×132)
 * using the active desktop theme palette.
 */
export function buildDesktopFileNonPreviewableArtworkUri(
  palette: Pick<DesktopPalette, 'foreground' | 'mutedForeground' | 'muted' | 'card' | 'border'>,
  badge: FileNonPreviewableBadge = 'external',
): string {
  const colorMap: Record<string, string> = {
    currentColor: palette.mutedForeground,
    'var(--surface-foreground)': palette.foreground,
    'var(--surface-muted)': palette.muted,
    'var(--surface-elevated)': palette.card,
    'var(--interactive-border)': palette.border,
  };
  const render = (items: ReadonlyArray<readonly [string, Record<string, string | number>]>) =>
    items.map(([tag, props]) => serializeSvgElement(tag, props, colorMap)).join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fileNonPreviewableArtwork.width}" height="${fileNonPreviewableArtwork.height}" viewBox="0 0 ${fileNonPreviewableArtwork.width} ${fileNonPreviewableArtwork.height}" fill="none">` +
    render(fileNonPreviewableArtwork.backdrop) +
    `<g transform="${fileNonPreviewableArtwork.backCardTransform}">${render(fileNonPreviewableArtwork.backCard)}</g>` +
    `<g transform="${fileNonPreviewableArtwork.frontCardTransform}">${render(fileNonPreviewableArtwork.frontCard)}</g>` +
    render(fileNonPreviewableArtwork.seal) +
    render(fileNonPreviewableArtwork.badges[badge]) +
    render(fileNonPreviewableArtwork.accents) +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Centered non-previewable file state with geometric SVG illustration,
 * filename title, plain-language description, and up to three desktop actions.
 */
export function DesktopFileNonPreviewable(props: {
  testID?: string;
  artworkTestID?: string;
  badge?: FileNonPreviewableBadge;
  title?: string;
  description?: string;
  primaryLabel?: string;
  primaryTestID?: string;
  primaryDisabled?: boolean;
  onPrimary?: () => void;
  secondaryLabel?: string;
  secondaryTestID?: string;
  secondaryDisabled?: boolean;
  onSecondary?: () => void;
  tertiaryLabel?: string;
  tertiaryTestID?: string;
  tertiaryDisabled?: boolean;
  onTertiary?: () => void;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const hasActions = () =>
    Boolean(
      (props.onPrimary && props.primaryLabel) ||
        (props.onSecondary && props.secondaryLabel) ||
        (props.onTertiary && props.tertiaryLabel),
    );
  return (
    <View
      testID={props.testID}
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 28,
        paddingVertical: 24,
        ...props.style,
      }}
    >
      <View style={{ width: '100%', maxWidth: 368, alignItems: 'center' }}>
        <Image
          testID={props.artworkTestID ?? 'file-non-previewable-artwork'}
          accessible={false}
          src={buildDesktopFileNonPreviewableArtworkUri(p(), props.badge ?? 'external')}
          style={{ width: 128, height: 106 }}
        />
        <If when={!!props.title}>
          <Text
            style={{
              marginTop: 14,
              fontSize: 14,
              lineHeight: 20,
              fontWeight: '600',
              color: p().foreground,
              textAlign: 'center',
              numberOfLines: 1,
              textOverflow: 'ellipsis-middle',
              maxWidth: 320,
            }}
          >
            {props.title}
          </Text>
        </If>
        <Text
          style={{
            marginTop: props.title ? 6 : 14,
            fontSize: 12.5,
            lineHeight: 19,
            color: p().mutedForeground,
            textAlign: 'center',
            maxWidth: 336,
          }}
        >
          {props.description ?? t('filesView.binary.description')}
        </Text>
        <If when={hasActions()}>
          <View
            style={{
              marginTop: 18,
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            <If when={!!props.onPrimary && !!props.primaryLabel}>
              <Button
                testID={props.primaryTestID}
                disabled={props.primaryDisabled}
                style={{
                  ...desktopButtonStyle('solid', 'md'),
                  alignSelf: 'auto',
                  opacity: props.primaryDisabled ? 0.5 : 1,
                }}
                hoverStyle={desktopButtonHoverStyle('solid')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  if (!props.primaryDisabled) props.onPrimary?.();
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.primaryLabel}
                </Text>
              </Button>
            </If>
            <If when={!!props.onSecondary && !!props.secondaryLabel}>
              <Button
                testID={props.secondaryTestID}
                disabled={props.secondaryDisabled}
                style={{
                  ...desktopButtonStyle('secondary', 'md'),
                  alignSelf: 'auto',
                  opacity: props.secondaryDisabled ? 0.5 : 1,
                }}
                hoverStyle={desktopButtonHoverStyle('secondary')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  if (!props.secondaryDisabled) props.onSecondary?.();
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.secondaryLabel}
                </Text>
              </Button>
            </If>
            <If when={!!props.onTertiary && !!props.tertiaryLabel}>
              <Button
                testID={props.tertiaryTestID}
                disabled={props.tertiaryDisabled}
                style={{
                  ...desktopButtonStyle('ghost', 'md'),
                  alignSelf: 'auto',
                  opacity: props.tertiaryDisabled ? 0.5 : 1,
                }}
                hoverStyle={desktopButtonHoverStyle('ghost')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => {
                  if (!props.tertiaryDisabled) props.onTertiary?.();
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
                  {props.tertiaryLabel}
                </Text>
              </Button>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

/**
 * Electron `FilePreviewError` + `FilePreviewState` aligned unavailable/error canvas
 * for file previews, image previews, diff errors, GUI plugin failures, and browser errors.
 */
export function DesktopFilePreviewError(props: {
  testID?: string;
  artworkTestID?: string;
  title?: string;
  message?: string;
  error?: boolean;
  onRetry?: () => void;
  retryLabel?: string;
  retryTestID?: string;
  secondaryLabel?: string;
  secondaryTestID?: string;
  onSecondary?: () => void;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const hasActions = () => Boolean(props.onRetry || (props.onSecondary && props.secondaryLabel));
  return (
    <Scroll
      testID={props.testID}
      style={{ flex: 1, minHeight: 240, ...props.style }}
      contentStyle={{
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingVertical: 20,
      }}
    >
      <View style={{ width: '100%', maxWidth: 384, alignItems: 'center' }}>
        <Image
          testID={props.artworkTestID ?? 'file-preview-unavailable-artwork'}
          accessible={false}
          src={buildDesktopFilePreviewUnavailableArtworkUri(p())}
          style={{ width: 120, height: 80 }}
        />
        <Text
          role={props.error === false ? undefined : 'alert'}
          style={{
            marginTop: 20,
            fontSize: 13,
            lineHeight: 18,
            fontWeight: '500',
            color: p().foreground,
            textAlign: 'center',
          }}
        >
          {props.title ?? t('filesView.error.previewUnavailable')}
        </Text>
        <If when={!!props.message}>
          <Text
            style={{
              marginTop: 8,
              fontSize: 12,
              lineHeight: 18,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {props.message}
          </Text>
        </If>
        <If when={hasActions()}>
          <View
            style={{
              marginTop: 20,
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            <If when={!!props.onRetry}>
              <Button
                testID={props.retryTestID}
                style={{ ...desktopButtonStyle('solid', 'md'), alignSelf: 'auto' }}
                hoverStyle={desktopButtonHoverStyle('solid')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => props.onRetry?.()}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.retryLabel ?? t('contextPanel.preview.actions.retry')}
                </Text>
              </Button>
            </If>
            <If when={!!props.onSecondary && !!props.secondaryLabel}>
              <Button
                testID={props.secondaryTestID}
                style={{ ...desktopButtonStyle('secondary', 'md'), alignSelf: 'auto' }}
                hoverStyle={desktopButtonHoverStyle('secondary')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => props.onSecondary?.()}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.secondaryLabel}
                </Text>
              </Button>
            </If>
          </View>
        </If>
      </View>
    </Scroll>
  );
}

/**
 * Electron `GuiPreviewLoading` + `FilePreviewState` aligned folded-document
 * loading state with 3 staggered pulsing lines and optional "View source" action.
 */
export function DesktopGuiPreviewLoading(props: {
  testID?: string;
  artworkTestID?: string;
  onViewSource?: () => void;
  viewSourceTestID?: string;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const line1 = createPreviewLinePulse(0);
  const line2 = createPreviewLinePulse(200);
  const line3 = createPreviewLinePulse(400);

  return (
    <View
      testID={props.testID}
      style={{
        flex: 1,
        minHeight: 240,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingVertical: 20,
        ...props.style,
      }}
    >
      <View style={{ width: '100%', maxWidth: 384, alignItems: 'center' }}>
        <View
          testID={props.artworkTestID ?? 'desktop-gui-preview-loading-artwork'}
          accessible={false}
          style={{ width: 80, height: 80, position: 'relative' }}
        >
          <Image
            accessible={false}
            src={buildDesktopGuiPreviewDocumentSvgUri(p().mutedForeground)}
            style={{ width: 80, height: 80 }}
          />
          <View
            style={{
              position: 'absolute',
              top: 33.5,
              left: 26.5,
              width: 23,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line1,
            }}
          />
          <View
            style={{
              position: 'absolute',
              top: 43.5,
              left: 26.5,
              width: 23,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line2,
            }}
          />
          <View
            style={{
              position: 'absolute',
              top: 53.5,
              left: 26.5,
              width: 15,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line3,
            }}
          />
        </View>
        <View style={{ marginTop: 20, alignItems: 'center', gap: 6 }}>
          <Text
            style={{
              fontSize: 13,
              lineHeight: 18,
              fontWeight: '500',
              color: p().foreground,
              textAlign: 'center',
            }}
          >
            {t('guiPlugins.preview.loadingTitle')}
          </Text>
          <Text
            style={{
              fontSize: 12,
              lineHeight: 18,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {t('guiPlugins.preview.loadingDescription')}
          </Text>
        </View>
        <If when={!!props.onViewSource}>
          <Button
            testID={props.viewSourceTestID ?? 'desktop-gui-preview-view-source'}
            style={{ ...desktopButtonStyle('ghost', 'md'), alignSelf: 'auto', marginTop: 16 }}
            hoverStyle={desktopButtonHoverStyle('ghost')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => props.onViewSource?.()}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
              {t('guiPlugins.preview.viewSource')}
            </Text>
          </Button>
        </If>
      </View>
    </View>
  );
}

/**
 * Electron `ChatEmptyState` aligned centered 140×140 Yuri watermark (opacity 0.2)
 * for empty chat sessions and unreachable host error notices.
 */
export function DesktopChatEmptyState(props: {
  testID?: string;
  logoTestID?: string;
  bottomInset?: number;
  rightReserve?: number;
  errorTitle?: string;
  errorMessage?: string;
}) {
  const p = () => desktopPalette();
  return (
    <View
      testID={props.testID ?? 'desktop-chat-empty-state'}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: props.rightReserve ?? 0,
        bottom: 0,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingBottom: (props.bottomInset ?? 0) + 24,
        gap: 24,
        pointerEvents: 'box-none',
      }}
    >
      <YuriMark
        pixelSize={140}
        opacity={0.2}
        dark={p().dark}
        decorative
        testID={props.logoTestID ?? 'desktop-chat-empty-logo'}
      />
      <If
        when={!!props.errorTitle}
        else={() => (
          <Text style={{ fontSize: 14, lineHeight: 20, color: p().mutedForeground, textAlign: 'center' }}>
            {t('chat.emptyState.startNewChat')}
          </Text>
        )}
      >
        <View style={{ maxWidth: 420, alignItems: 'center', gap: 8 }}>
          <Text role="alert" style={{ fontSize: 14, lineHeight: 20, fontWeight: '500', color: p().error, textAlign: 'center' }}>
            {props.errorTitle}
          </Text>
          <If when={!!props.errorMessage}>
            <Text style={{ fontSize: 12, lineHeight: 18, color: p().mutedForeground, textAlign: 'center' }}>
              {props.errorMessage}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

/**
 * Global illustrated connecting / initial-loading state shared across Desktop
 * Chat, Sidebar, and Pickers. Renders a theme-adaptive client↔host bridge SVG
 * with 3 staggered native signal pulse beads (respecting `reduceMotion()`).
 */
export function DesktopConnectingState(props: {
  testID?: string;
  artworkTestID?: string;
  title?: string;
  description?: string;
  size?: 'default' | 'compact';
  overlay?: boolean;
  bottomInset?: number;
  rightReserve?: number;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const compact = () => props.size === 'compact';
  const artW = () => (compact() ? 114 : 150);
  const artH = () => (compact() ? 76 : 100);
  const beadSize = () => (compact() ? 4.5 : 5.5);
  const pulse1 = createPreviewLinePulse(0);
  const pulse2 = createPreviewLinePulse(220);
  const pulse3 = createPreviewLinePulse(440);

  const containerStyle = (): ViewStyle =>
    props.overlay
      ? {
          position: 'absolute',
          top: 0,
          left: 0,
          right: props.rightReserve ?? 0,
          bottom: 0,
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: 24,
          paddingBottom: (props.bottomInset ?? 0) + 24,
          pointerEvents: 'box-none',
          ...props.style,
        }
      : {
          flex: compact() ? undefined : 1,
          width: '100%',
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: compact() ? 14 : 24,
          paddingVertical: compact() ? 20 : 28,
          ...props.style,
        };

  return (
    <View testID={props.testID ?? 'desktop-connecting-state'} style={containerStyle()}>
      <View style={{ width: '100%', maxWidth: compact() ? 260 : 340, alignItems: 'center' }}>
        <View
          testID={props.artworkTestID ?? 'desktop-connecting-artwork'}
          accessible={false}
          style={{ width: artW(), height: artH(), position: 'relative' }}
        >
          <Image
            accessible={false}
            src={buildDesktopConnectingArtworkUri(p())}
            style={{ width: artW(), height: artH() }}
          />
          <View
            style={{
              position: 'absolute',
              left: artW() * 0.43 - beadSize() / 2,
              top: artH() * 0.44 - beadSize() / 2,
              width: beadSize(),
              height: beadSize(),
              borderRadius: beadSize() / 2,
              backgroundColor: p().primary,
              opacity: pulse1,
            }}
          />
          <View
            style={{
              position: 'absolute',
              left: artW() * 0.5 - beadSize() / 2,
              top: artH() * 0.415 - beadSize() / 2,
              width: beadSize(),
              height: beadSize(),
              borderRadius: beadSize() / 2,
              backgroundColor: p().primary,
              opacity: pulse2,
            }}
          />
          <View
            style={{
              position: 'absolute',
              left: artW() * 0.57 - beadSize() / 2,
              top: artH() * 0.44 - beadSize() / 2,
              width: beadSize(),
              height: beadSize(),
              borderRadius: beadSize() / 2,
              backgroundColor: p().primary,
              opacity: pulse3,
            }}
          />
        </View>
        <Text
          style={{
            marginTop: compact() ? 10 : 16,
            fontSize: compact() ? 12.5 : 13.5,
            lineHeight: compact() ? 17 : 19,
            fontWeight: '500',
            color: p().foreground,
            textAlign: 'center',
          }}
        >
          {props.title ?? t('remoteProjects.state.connecting')}
        </Text>
        <If when={!!props.description}>
          <Text
            style={{
              marginTop: 4,
              fontSize: compact() ? 11.5 : 12,
              lineHeight: compact() ? 16 : 18,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {props.description}
          </Text>
        </If>
      </View>
    </View>
  );
}
