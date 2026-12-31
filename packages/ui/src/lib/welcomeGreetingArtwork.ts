/**
 * Pure platform-neutral SVG geometry & data-URI builder for Yuri's default
 * welcome greeting illustrations ("淡淡的打招呼").
 *
 * Follows Yuri's understated geometric line-art aesthetic (`tasksAllDoneArtwork`,
 * `fileNonPreviewableArtwork`, `desktop-illustrations`, `chat-btw`):
 * 6% soft ambient disc, delicate dashed orbital halo, hairline theme-token
 * strokes, layered card surfaces, and signature four-point star sparkles.
 */

export const WELCOME_GREETING_ARTWORK_IDS = [
  'hi-bubble',
  'yuri-peek',
  'soft-wave',
  'morning-tea',
  'dawn-horizon',
  'letter-open',
  'paper-plane',
] as const;

export type WelcomeGreetingArtworkId = (typeof WELCOME_GREETING_ARTWORK_IDS)[number];

export type WelcomeGreetingArtworkPalette = Readonly<{
  dark: boolean;
  foreground: string;
  mutedForeground: string;
  card: string;
}>;

export const WELCOME_GREETING_ARTWORK_SIZE = Object.freeze({
  width: 160,
  height: 116,
});

export type WelcomeGreetingMotionKeyframe = Readonly<{
  translateX?: number;
  translateY?: number;
  rotate?: number;
  scale?: number;
  opacity?: number;
}>;

export type WelcomeGreetingMotionProfile = Readonly<{
  duration: number;
  keyframes: readonly WelcomeGreetingMotionKeyframe[];
  /** Primary sparkle coordinate in the 160x116 viewBox for subtle breathing twinkle overlay. */
  twinkle: Readonly<{ cx: number; cy: number; r: number }>;
}>;

/**
 * Tailored whisper-light ambient motion profiles per greeting illustration.
 * Uses GPU-composited transforms only (2-3pt float / 1-2 deg tilt, 4.4-5.4s cycles).
 */
export const WELCOME_GREETING_MOTION_PROFILES: Readonly<
  Record<WelcomeGreetingArtworkId, WelcomeGreetingMotionProfile>
> = Object.freeze({
  'hi-bubble': {
    duration: 4800,
    keyframes: [
      { translateY: 0, rotate: 0 },
      { translateY: -2.5, rotate: 0.7 },
      { translateY: 0.5, rotate: -0.5 },
      { translateY: 0, rotate: 0 },
    ],
    twinkle: { cx: 34, cy: 34, r: 4.4 },
  },
  'yuri-peek': {
    duration: 4400,
    keyframes: [
      { translateY: 0, scale: 1 },
      { translateY: -2.2, scale: 1.015 },
      { translateY: 0, scale: 1 },
    ],
    twinkle: { cx: 40, cy: 36, r: 4.4 },
  },
  'soft-wave': {
    duration: 4600,
    keyframes: [
      { translateY: 0, rotate: 0 },
      { translateY: -1.8, rotate: -2.4 },
      { translateY: -1.2, rotate: 1.8 },
      { translateY: -1.8, rotate: -1.2 },
      { translateY: 0, rotate: 0 },
    ],
    twinkle: { cx: 125, cy: 32, r: 4.2 },
  },
  'morning-tea': {
    duration: 5200,
    keyframes: [
      { translateY: 0, rotate: 0 },
      { translateY: -2.2, rotate: 0.5 },
      { translateY: 0, rotate: 0 },
    ],
    twinkle: { cx: 80, cy: 20, r: 4.0 },
  },
  'dawn-horizon': {
    duration: 5400,
    keyframes: [
      { translateY: 0, scale: 1 },
      { translateY: -2.0, scale: 1.018 },
      { translateY: 0, scale: 1 },
    ],
    twinkle: { cx: 120, cy: 32, r: 4.0 },
  },
  'letter-open': {
    duration: 5000,
    keyframes: [
      { translateY: 0, rotate: 0 },
      { translateY: -2.4, rotate: -0.9 },
      { translateY: 0.4, rotate: 0.6 },
      { translateY: 0, rotate: 0 },
    ],
    twinkle: { cx: 34, cy: 34, r: 4.4 },
  },
  'paper-plane': {
    duration: 5000,
    keyframes: [
      { translateX: 0, translateY: 0, rotate: 0 },
      { translateX: 2.2, translateY: -2.8, rotate: -1.6 },
      { translateX: -0.8, translateY: -0.6, rotate: 0.8 },
      { translateX: 0, translateY: 0, rotate: 0 },
    ],
    twinkle: { cx: 128, cy: 28, r: 4.6 },
  },
});

/** Small four-point star SVG data URI used for the subtle twinkling overlay. */
export function buildWelcomeGreetingSparkleUri(color: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none">` +
    sparkle(8, 8, 6.5, color, '0.85') +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

let lastRandomIndex = -1;

/** Deterministic non-negative hash for seeding a stable greeting per empty session. */
export function welcomeGreetingSeedFromKey(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Picks one of the 7 greeting artworks.
 * - When `seed` is provided, selects deterministically.
 * - Otherwise picks randomly while avoiding back-to-back duplicates.
 */
export function pickWelcomeGreetingArtworkId(seed?: number): WelcomeGreetingArtworkId {
  const count = WELCOME_GREETING_ARTWORK_IDS.length;
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    const idx = ((Math.floor(seed) % count) + count) % count;
    return WELCOME_GREETING_ARTWORK_IDS[idx]!;
  }
  let idx = Math.floor(Math.random() * count);
  if (count > 1 && idx === lastRandomIndex) {
    idx = (idx + 1 + Math.floor(Math.random() * (count - 1))) % count;
  }
  lastRandomIndex = idx;
  return WELCOME_GREETING_ARTWORK_IDS[idx]!;
}

function sparkle(cx: number, cy: number, r: number, fill: string, opacity: string): string {
  return `<path d="M${cx} ${cy - r} Q${cx} ${cy} ${cx - r} ${cy} Q${cx} ${cy} ${cx} ${cy + r} Q${cx} ${cy} ${cx + r} ${cy} Q${cx} ${cy} ${cx} ${cy - r} Z" fill="${fill}" fill-opacity="${opacity}"/>`;
}

/**
 * Builds the raw 160x116 SVG markup for a welcome greeting illustration,
 * dynamically projected onto the active light/dark theme palette.
 */
export function buildWelcomeGreetingArtworkSvg(
  id: WelcomeGreetingArtworkId | 'source-offline',
  palette: WelcomeGreetingArtworkPalette,
): string {
  const { foreground: fg, mutedForeground: mutedFg, card } = palette;
  const k = palette.dark ? 1 : 1.18;
  const op = (n: number) => Math.min(0.92, n * k).toFixed(2);
  const frameOp = op(0.36);
  const softFrameOp = op(0.24);

  let body = '';

  switch (id) {
    case 'hi-bubble': {
      body =
        `<circle cx="80" cy="58" r="39" fill="${mutedFg}" fill-opacity="${op(0.06)}"/>` +
        `<circle cx="80" cy="58" r="49" stroke="${mutedFg}" stroke-opacity="${op(0.11)}" stroke-width="1" stroke-dasharray="3 5"/>` +
        `<rect x="64" y="25" width="52" height="36" rx="14" transform="rotate(5 90 43)" fill="${card}" fill-opacity="0.54" stroke="${mutedFg}" stroke-opacity="${softFrameOp}" stroke-width="1.25"/>` +
        `<g transform="rotate(-3 78 60)">` +
        `<path d="M58 38 h44 a14 14 0 0 1 14 14 v16 a14 14 0 0 1 -14 14 h-54 a4 4 0 0 1 -4 -4 v-26 a14 14 0 0 1 14 -14 Z" fill="${card}" stroke="${mutedFg}" stroke-opacity="${frameOp}" stroke-width="1.5" stroke-linejoin="round"/>` +
        `<path d="M58 43 h44 a9 9 0 0 1 9 9 v16 a9 9 0 0 1 -9 9 h-50 a2 2 0 0 1 -2 -2 v-23 a9 9 0 0 1 8 -9 Z" stroke="${mutedFg}" stroke-opacity="${op(0.14)}" stroke-width="1" stroke-dasharray="3 4"/>` +
        `<path d="M66 51 v18" stroke="${fg}" stroke-opacity="${op(0.76)}" stroke-width="2.1" stroke-linecap="round"/>` +
        `<path d="M66 60 c0-4.4 3.1-6.2 6.0-6.2 s5.5 1.9 5.5 6.2 v9" stroke="${fg}" stroke-opacity="${op(0.76)}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>` +
        `<circle cx="86" cy="52" r="1.45" fill="${fg}" fill-opacity="${op(0.84)}"/>` +
        `<path d="M86 57.5 v11.5" stroke="${fg}" stroke-opacity="${op(0.76)}" stroke-width="2.1" stroke-linecap="round"/>` +
        `<circle cx="93.5" cy="67.5" r="1.55" fill="${fg}" fill-opacity="${op(0.72)}"/>` +
        `</g>` +
        `<path d="M121 36 a8 8 0 0 1 5 7" stroke="${fg}" stroke-opacity="${op(0.45)}" stroke-width="1.35" stroke-linecap="round"/>` +
        `<path d="M125 31 a14 14 0 0 1 8 11" stroke="${mutedFg}" stroke-opacity="${op(0.24)}" stroke-width="1.2" stroke-linecap="round"/>` +
        sparkle(34, 34, 4.0, fg, op(0.54)) +
        sparkle(126, 76, 3.0, mutedFg, op(0.42)) +
        `<circle cx="30" cy="74" r="1.8" fill="${mutedFg}" fill-opacity="${op(0.30)}"/>` +
        `<circle cx="114" cy="22" r="1.5" fill="${mutedFg}" fill-opacity="${op(0.26)}"/>`;
      break;
    }

    case 'yuri-peek': {
      body =
        `<circle cx="80" cy="60" r="39" fill="${mutedFg}" fill-opacity="${op(0.06)}"/>` +
        `<circle cx="80" cy="60" r="49" stroke="${mutedFg}" stroke-opacity="${op(0.10)}" stroke-width="1" stroke-dasharray="3 5"/>` +
        `<line x1="34" y1="84" x2="126" y2="84" stroke="${mutedFg}" stroke-opacity="${op(0.32)}" stroke-width="1.45" stroke-linecap="round"/>` +
        `<line x1="52" y1="90" x2="108" y2="90" stroke="${mutedFg}" stroke-opacity="${op(0.14)}" stroke-width="1.2" stroke-linecap="round"/>` +
        `<path d="M53 84 V66 C53 49 64 41 80 41 C96 41 107 49 107 66 V84 Z" fill="${card}" stroke="${mutedFg}" stroke-opacity="${frameOp}" stroke-width="1.55" stroke-linejoin="round"/>` +
        `<path d="M62 52 C67 46 74 44.5 82 44.5" stroke="${mutedFg}" stroke-opacity="${op(0.18)}" stroke-width="1.2" stroke-linecap="round"/>` +
        `<path d="M67 64 Q71 59.5 75 64" stroke="${fg}" stroke-opacity="${op(0.74)}" stroke-width="1.85" stroke-linecap="round"/>` +
        `<path d="M85 64 Q89 59.5 93 64" stroke="${fg}" stroke-opacity="${op(0.74)}" stroke-width="1.85" stroke-linecap="round"/>` +
        `<circle cx="64.5" cy="69" r="2.2" fill="${mutedFg}" fill-opacity="${op(0.16)}"/>` +
        `<circle cx="95.5" cy="69" r="2.2" fill="${mutedFg}" fill-opacity="${op(0.16)}"/>` +
        `<path d="M61 84 a4.5 3.4 0 0 1 9 0" fill="${card}" stroke="${mutedFg}" stroke-opacity="${op(0.50)}" stroke-width="1.35"/>` +
        `<path d="M90 84 a4.5 3.4 0 0 1 9 0" fill="${card}" stroke="${mutedFg}" stroke-opacity="${op(0.50)}" stroke-width="1.35"/>` +
        `<path d="M106 23 h16 a7.5 7.5 0 0 1 0 15 h-17 a2.5 2.5 0 0 1 -2.5 -2.5 v-5 a7.5 7.5 0 0 1 3.5 -7.5 Z" fill="${card}" stroke="${mutedFg}" stroke-opacity="${frameOp}" stroke-width="1.3" stroke-linejoin="round"/>` +
        `<circle cx="109.5" cy="30.5" r="1.3" fill="${fg}" fill-opacity="${op(0.74)}"/>` +
        `<circle cx="114.5" cy="30.5" r="1.3" fill="${fg}" fill-opacity="${op(0.50)}"/>` +
        `<circle cx="119.5" cy="30.5" r="1.3" fill="${fg}" fill-opacity="${op(0.30)}"/>` +
        sparkle(40, 36, 4.0, fg, op(0.54)) +
        sparkle(125, 60, 3.0, mutedFg, op(0.42)) +
        `<circle cx="32" cy="69" r="1.8" fill="${mutedFg}" fill-opacity="${op(0.30)}"/>` +
        `<circle cx="129" cy="76" r="1.6" fill="${mutedFg}" fill-opacity="${op(0.24)}"/>`;
      break;
    }

    case 'soft-wave': {
      body =
        `<circle cx="80" cy="58" r="39" fill="${mutedFg}" fill-opacity="${op(0.06)}"/>` +
        `<circle cx="80" cy="58" r="49" stroke="${mutedFg}" stroke-opacity="${op(0.11)}" stroke-width="1" stroke-dasharray="3 5"/>` +
        `<circle cx="80" cy="58" r="31" fill="${card}" fill-opacity="0.72" stroke="${mutedFg}" stroke-opacity="${softFrameOp}" stroke-width="1.35"/>` +
        `<g transform="translate(55 34) rotate(-8 25 25) scale(2.05)" stroke="${fg}" stroke-opacity="${op(0.70)}" stroke-width="0.82" stroke-linecap="round" stroke-linejoin="round">` +
        `<path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2" fill="${card}"/>` +
        `<path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2" fill="${card}"/>` +
        `<path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8" fill="${card}"/>` +
        `<path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" fill="${card}"/>` +
        `</g>` +
        `<path d="M44 49 A28 28 0 0 1 53 33" stroke="${fg}" stroke-opacity="${op(0.55)}" stroke-width="1.45" stroke-linecap="round"/>` +
        `<path d="M38 46 A35 35 0 0 1 46 29" stroke="${mutedFg}" stroke-opacity="${op(0.28)}" stroke-width="1.25" stroke-linecap="round"/>` +
        `<path d="M108 35 A26 26 0 0 1 116 49" stroke="${fg}" stroke-opacity="${op(0.42)}" stroke-width="1.35" stroke-linecap="round"/>` +
        sparkle(34, 29, 3.8, mutedFg, op(0.46)) +
        sparkle(125, 32, 3.8, fg, op(0.56)) +
        `<circle cx="30" cy="74" r="1.8" fill="${mutedFg}" fill-opacity="${op(0.28)}"/>` +
        `<circle cx="127" cy="72" r="1.9" fill="${mutedFg}" fill-opacity="${op(0.26)}"/>`;
      break;
    }

    case 'morning-tea': {
      body =
        `<circle cx="80" cy="60" r="39" fill="${mutedFg}" fill-opacity="${op(0.06)}"/>` +
        `<circle cx="80" cy="60" r="49" stroke="${mutedFg}" stroke-opacity="${op(0.10)}" stroke-width="1" stroke-dasharray="3 5"/>` +
        `<line x1="36" y1="89" x2="124" y2="89" stroke="${mutedFg}" stroke-opacity="${op(0.28)}" stroke-width="1.4" stroke-linecap="round"/>` +
        `<path d="M52 86 Q80 91 108 86" stroke="${mutedFg}" stroke-opacity="${op(0.40)}" stroke-width="1.35" stroke-linecap="round"/>` +
        `<path d="M99 59 h5.5 a7 7 0 0 1 0 14 H98" stroke="${fg}" stroke-opacity="${op(0.52)}" stroke-width="1.5" stroke-linecap="round"/>` +
        `<path d="M58 55 h42 v15 a16 16 0 0 1 -16 16 h-10 a16 16 0 0 1 -16 -16 Z" fill="${card}" stroke="${fg}" stroke-opacity="${op(0.58)}" stroke-width="1.5" stroke-linejoin="round"/>` +
        `<path d="M65 64 h26" stroke="${mutedFg}" stroke-opacity="${op(0.20)}" stroke-width="1.25" stroke-linecap="round"/>` +
        `<path d="M69 48 C66 42 73 39 70 33" stroke="${mutedFg}" stroke-opacity="${op(0.36)}" stroke-width="1.35" stroke-linecap="round"/>` +
        `<path d="M79 47 C76 40 83 36 80 28" stroke="${fg}" stroke-opacity="${op(0.58)}" stroke-width="1.45" stroke-linecap="round"/>` +
        `<path d="M89 48 C86 43 92 40 90 34" stroke="${mutedFg}" stroke-opacity="${op(0.28)}" stroke-width="1.25" stroke-dasharray="2.5 3.5" stroke-linecap="round"/>` +
        sparkle(80, 20, 3.6, fg, op(0.56)) +
        sparkle(38, 38, 3.8, mutedFg, op(0.44)) +
        `<circle cx="122" cy="40" r="1.8" fill="${mutedFg}" fill-opacity="${op(0.28)}"/>` +
        `<circle cx="34" cy="74" r="1.8" fill="${mutedFg}" fill-opacity="${op(0.28)}"/>` +
        `<circle cx="126" cy="74" r="1.6" fill="${mutedFg}" fill-opacity="${op(0.24)}"/>`;
      break;
    }

    case 'dawn-horizon': {
      body =
        `<circle cx="80" cy="60" r="39" fill="${mutedFg}" fill-opacity="${op(0.06)}"/>` +
        `<path d="M32 76 A48 48 0 0 1 128 76" stroke="${mutedFg}" stroke-opacity="${op(0.11)}" stroke-width="1" stroke-dasharray="3 5"/>` +
        `<path d="M80 48 V40 M66 52 L62 45 M94 52 L98 45 M56 62 L49 58 M104 62 L111 58" stroke="${fg}" stroke-opacity="${op(0.50)}" stroke-width="1.4" stroke-linecap="round"/>` +
        `<path d="M59 76 A21 21 0 0 1 101 76 Z" fill="${card}" stroke="${fg}" stroke-opacity="${op(0.58)}" stroke-width="1.5" stroke-linejoin="round"/>` +
        `<path d="M64 76 A16 16 0 0 1 96 76 Z" fill="${mutedFg}" fill-opacity="${op(0.14)}"/>` +
        `<path d="M32 76 H128" stroke="${mutedFg}" stroke-opacity="${op(0.36)}" stroke-width="1.45" stroke-linecap="round"/>` +
        `<path d="M46 84 H114" stroke="${mutedFg}" stroke-opacity="${op(0.20)}" stroke-width="1.3" stroke-linecap="round"/>` +
        `<path d="M62 91 H98" stroke="${mutedFg}" stroke-opacity="${op(0.13)}" stroke-width="1.2" stroke-linecap="round"/>` +
        `<path d="M103 69 h16 a4 4 0 0 0 0-8 a5.5 5.5 0 0 0-10-1 a3.5 3.5 0 0 0-6 9 Z" fill="${card}" stroke="${mutedFg}" stroke-opacity="${frameOp}" stroke-width="1.25"/>` +
        sparkle(42, 34, 4.0, mutedFg, op(0.46)) +
        sparkle(120, 32, 3.4, fg, op(0.54)) +
        `<circle cx="32" cy="61" r="1.7" fill="${mutedFg}" fill-opacity="${op(0.28)}"/>` +
        `<circle cx="128" cy="51" r="1.6" fill="${mutedFg}" fill-opacity="${op(0.24)}"/>`;
      break;
    }

    case 'letter-open': {
      body =
        `<circle cx="80" cy="58" r="39" fill="${mutedFg}" fill-opacity="${op(0.06)}"/>` +
        `<circle cx="80" cy="58" r="49" stroke="${mutedFg}" stroke-opacity="${op(0.11)}" stroke-width="1" stroke-dasharray="3 5"/>` +
        `<g transform="rotate(-3 80 60)">` +
        `<path d="M46 53 L76 31 Q80 28 84 31 L114 53 Z" fill="${card}" fill-opacity="0.65" stroke="${mutedFg}" stroke-opacity="${softFrameOp}" stroke-width="1.35" stroke-linejoin="round"/>` +
        `<rect x="54" y="34" width="52" height="44" rx="8" fill="${card}" stroke="${mutedFg}" stroke-opacity="${frameOp}" stroke-width="1.4"/>` +
        sparkle(67, 46, 4.2, fg, op(0.68)) +
        `<path d="M77 44 h19 M77 50 h13" stroke="${mutedFg}" stroke-opacity="${op(0.36)}" stroke-width="1.5" stroke-linecap="round"/>` +
        `<path d="M46 53 L80 72 L114 53 V80 a8 8 0 0 1 -8 8 H54 a8 8 0 0 1 -8 -8 Z" fill="${card}" stroke="${fg}" stroke-opacity="${op(0.56)}" stroke-width="1.45" stroke-linejoin="round"/>` +
        `<path d="M49 85 L68 68 M111 85 L92 68" stroke="${mutedFg}" stroke-opacity="${op(0.22)}" stroke-width="1.15" stroke-linecap="round"/>` +
        `</g>` +
        sparkle(34, 34, 4.0, fg, op(0.54)) +
        sparkle(126, 30, 3.0, mutedFg, op(0.42)) +
        `<circle cx="28" cy="72" r="1.8" fill="${mutedFg}" fill-opacity="${op(0.30)}"/>` +
        `<circle cx="128" cy="70" r="1.8" fill="${mutedFg}" fill-opacity="${op(0.26)}"/>`;
      break;
    }

    case 'source-offline':
    case 'paper-plane': {
      body =
        `<circle cx="80" cy="58" r="39" fill="${mutedFg}" fill-opacity="${op(0.06)}"/>` +
        `<circle cx="80" cy="58" r="49" stroke="${mutedFg}" stroke-opacity="${op(0.10)}" stroke-width="1" stroke-dasharray="3 5"/>` +
        (id === 'source-offline' ?
          `<g stroke-linecap="round" stroke-linejoin="round">` +
          `<path d="M24 79 C39 90 49 81 60 72 M102 43 Q112 34 120 37" stroke="${mutedFg}" stroke-opacity="${op(0.42)}" stroke-width="1.5"/>` +
          `<path d="M29 87 Q40 92 52 84" stroke="${mutedFg}" stroke-opacity="${op(0.3)}" stroke-width="1.3" stroke-dasharray="3 5"/>` +
          `<g transform="rotate(-35 81 58)" stroke="${fg}" stroke-opacity="${op(0.60)}" stroke-width="1.5" fill="${card}">` +
          `<path d="M70 47 H64 A11 11 0 0 0 64 69 H70 Z M92 47 H98 A11 11 0 0 1 98 69 H92 Z"/>` +
          `<path d="M70 53 H77 M70 63 H77 M49 58 H53 M109 58 H113"/>` +
          `<path d="M66 48 V68 M96 48 V68" stroke="${mutedFg}" stroke-opacity="${op(0.42)}" stroke-width="1.2"/>` +
          `</g>` +
          `<path d="M71 41 L68 36 M77 40 L78 34 M86 76 L85 82 M92 74 L96 79" stroke="${mutedFg}" stroke-opacity="${op(0.54)}" stroke-width="1.4"/>` +
          `</g>` :
        `<path d="M32 86 C46 92 54 76 68 72" stroke="${mutedFg}" stroke-opacity="${op(0.36)}" stroke-width="1.45" stroke-dasharray="3.5 4.5" stroke-linecap="round"/>` +
        `<path d="M24 80 C30 83 35 84 40 81" stroke="${mutedFg}" stroke-opacity="${op(0.18)}" stroke-width="1.15" stroke-linecap="round"/>` +
        `<path d="M118 35 L56 58 L76 65 Z" fill="${card}" stroke="${fg}" stroke-opacity="${op(0.62)}" stroke-width="1.45" stroke-linejoin="round"/>` +
        `<path d="M118 35 L76 65 L86 79 Z" fill="${mutedFg}" fill-opacity="${op(0.12)}" stroke="${fg}" stroke-opacity="${op(0.56)}" stroke-width="1.45" stroke-linejoin="round"/>` +
        `<path d="M76 65 L79 76 L86 79 Z" fill="${mutedFg}" fill-opacity="${op(0.22)}" stroke="${mutedFg}" stroke-opacity="${op(0.44)}" stroke-width="1.15" stroke-linejoin="round"/>` +
        `<path d="M114 38 L79 64" stroke="${fg}" stroke-opacity="${op(0.48)}" stroke-width="1.15" stroke-linecap="round"/>`) +
        `<path d="M98 87 h18 a4.5 4.5 0 0 0 0-9 a6.5 6.5 0 0 0-12-1.5 a4 4 0 0 0-6 10.5 Z" fill="${card}" fill-opacity="0.78" stroke="${mutedFg}" stroke-opacity="${frameOp}" stroke-width="1.25"/>` +
        `<path d="M38 44 h13" stroke="${mutedFg}" stroke-opacity="${op(0.24)}" stroke-width="1.3" stroke-linecap="round"/>` +
        sparkle(128, 28, 4.2, fg, op(0.58)) +
        sparkle(42, 34, 3.0, mutedFg, op(0.42)) +
        `<circle cx="126" cy="63" r="1.8" fill="${mutedFg}" fill-opacity="${op(0.28)}"/>` +
        `<circle cx="52" cy="92" r="1.5" fill="${mutedFg}" fill-opacity="${op(0.24)}"/>`;
      break;
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WELCOME_GREETING_ARTWORK_SIZE.width}" height="${WELCOME_GREETING_ARTWORK_SIZE.height}" viewBox="0 0 ${WELCOME_GREETING_ARTWORK_SIZE.width} ${WELCOME_GREETING_ARTWORK_SIZE.height}" fill="none">${body}</svg>`;
}

/** Encodes a welcome greeting SVG as an NSH/Web-compatible data URI. */
export function buildWelcomeGreetingArtworkUri(
  id: WelcomeGreetingArtworkId | 'source-offline',
  palette: WelcomeGreetingArtworkPalette,
): string {
  return 'data:image/svg+xml,' + encodeURIComponent(buildWelcomeGreetingArtworkSvg(id, palette));
}
