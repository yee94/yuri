/**
 * Pure platform-neutral procedural SVG & full-viewport choreography engine for
 * Yuri's default ambient chat backdrop.
 *
 * Six curated editorial / exhibition scenes with genuinely varied subjects,
 * unmistakable Perler-bead (拼豆) silhouettes, varied spatial footprints,
 * strict lighting restraint (zero harsh edges, no gratuitous glow), and
 * parent-child rigged GPU animations so articulated parts never detach:
 *
 * 1. `whale-deep` — Large-scale underwater humpback whale (🐳) cruising across
 *    the lower-right with seamless rigged crescent fluke & backward-sweeping
 *    pectoral flipper, ultra-soft zero-edge feathered top sunlight + delicate
 *    shining caustic glints, and an ascending Perler bubble column on the left.
 * 2. `mist-peaks` — Zero glow: wide panoramic Eastern mountain range along the
 *    bottom horizon with crisp snow-lit mineral ridges, floating valley clouds,
 *    and a tranquil upper-left cloud & warm sun.
 * 3. `bamboo-grove` — Zero glow: tall vertical left-margin bamboo scroll with
 *    two separated, out-of-phase root-pivoted swaying jointed stalks and solitary
 *    Perler bamboo leaves drifting along slow S-curves across the right margin.
 * 4. `desk-figurine` — Zero glow: tabletop brass observatory refractor telescope
 *    on a three-leg tripod in the lower-right scanning slowly upward toward a
 *    tilted ringed planet (Saturn) in the upper-left, balanced by a quiet
 *    crescent moon & compass star in the lower-left (retains persisted ID
 *    `desk-figurine` for session-binding compatibility).
 * 5. `arcane-magic` — Restrained storybook magic (no giant glow blobs): pointed
 *    star-band wizard hat & levitating star wand in the lower-right, corked magic
 *    potion flask in the upper-left, and four tiny pinpoint starlight glints.
 * 6. `wind-chime` — Zero glow: top-edge hanging glass furin wind chime on the
 *    upper-left with cascading pendulum sway on its washi paper strip (短册),
 *    paired with a drifting origami paper boat in the lower-right.
 */

import { resolveModelBrand } from './modelBrand';

export const CHAT_AMBIENT_BACKDROP_IDS = [
  'whale-deep',
  'mist-peaks',
  'bamboo-grove',
  'desk-figurine',
  'arcane-magic',
  'wind-chime',
] as const;

export type ChatAmbientBackdropId = (typeof CHAT_AMBIENT_BACKDROP_IDS)[number];

const CHAT_AMBIENT_BACKDROP_ID_SET: ReadonlySet<string> = new Set(CHAT_AMBIENT_BACKDROP_IDS);

export function isChatAmbientBackdropId(value: unknown): value is ChatAmbientBackdropId {
  return typeof value === 'string' && CHAT_AMBIENT_BACKDROP_ID_SET.has(value);
}

export type ChatAmbientAnchor =
  | 'fill'
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'top-center'
  | 'bottom-center';

export type ChatAmbientElementRole = 'light' | 'glint' | 'hero' | 'secondary';

export type ChatAmbientMotionKeyframe = Readonly<{
  translateX?: number;
  translateY?: number;
  rotate?: number;
  scale?: number;
  scaleX?: number;
  scaleY?: number;
  opacity?: number;
}>;

export type ChatAmbientMotionTrack = Readonly<{
  duration: number;
  delay?: number;
  /** Defaults to `'easeInOut'`; continuous orbital rings use `'linear'`. */
  easing?: 'easeInOut' | 'linear';
  keyframes: readonly ChatAmbientMotionKeyframe[];
}>;

export type ChatAmbientRigMotion = Readonly<{
  transformOrigin?: string;
  idle: ChatAmbientMotionTrack;
  loading: ChatAmbientMotionTrack;
}>;

export type ChatAmbientPalette = Readonly<{
  /** Primary deep mineral tone ('1') */
  primary: string;
  /** Secondary mid editorial tone ('2') */
  secondary: string;
  /** Soft pale transition bead ('3') */
  soft: string;
  /** Pearl / ivory highlight bead ('4') */
  highlight: string;
  /** Curated refined accent bead ('5') */
  accent: string;
  /** Crisp bead specular highlight arc */
  shine: string;
  /** Optional soft light / pinpoint glint hues (only used where lighting belongs) */
  glowPrimary: string;
  glowSecondary: string;
}>;

export type ChatAmbientScenePart = Readonly<{
  id: string;
  /** Key into the SVG builder (`bead:...`, `light:...`, or `glint:...`). */
  artworkKey: string;
  /** Optional local transform pivot in element-box percentages. */
  transformOrigin?: string;
  /** Optional local articulated motion relative to parent `rigMotion`. */
  idle?: ChatAmbientMotionTrack;
  loading?: ChatAmbientMotionTrack;
}>;

export type ChatAmbientResponsiveSize = Readonly<{
  /** Fraction of viewport width (0..1) for smooth resize scaling. */
  widthRatio: number;
  minWidth: number;
  maxWidth: number;
  /** Intrinsic width / height aspect ratio of the element's SVG viewBox. */
  aspectRatio: number;
  /** Optional cap as a fraction of viewport height (default 0.56). */
  maxHeightRatio?: number;
}>;

export type ChatAmbientSceneElement = Readonly<{
  id: string;
  role: ChatAmbientElementRole;
  anchor: ChatAmbientAnchor;
  /** Offset from anchor edge in viewport percent (unused for `anchor: 'fill'`). */
  x: `${number}%`;
  y: `${number}%`;
  /** Responsive sizing descriptor; omit only when `anchor === 'fill'`. */
  size?: ChatAmbientResponsiveSize;
  /** `cover` for full-bleed soft atmospheric washes, `contain` for crisp Perler bead art. */
  fit: 'contain' | 'cover' | 'fill';
  /** Whether to retain on compact mobile screens. */
  mobileVisible: boolean;
  /** Parent rig motion shared by all `parts` so articulated limbs never detach. */
  rigMotion?: ChatAmbientRigMotion;
  /** Stacked SVG layers rendered inside the element's coordinate space. */
  parts: readonly ChatAmbientScenePart[];
}>;

export type ChatAmbientSceneProfile = Readonly<{
  id: ChatAmbientBackdropId;
  palette: Readonly<{ dark: ChatAmbientPalette; light: ChatAmbientPalette }>;
  elements: readonly ChatAmbientSceneElement[];
}>;

type BeadGridSpec = Readonly<{
  viewWidth: number;
  viewHeight: number;
  ox: number;
  oy: number;
  pitch: number;
  rows: readonly string[];
}>;

/**
 * Hand-crafted Perler-bead matrices with crisp, tactile bead sizing and 0.1s
 * recognizable silhouettes. All multi-part articulated figures align sub-part
 * `ox`/`oy` to exact integer multiples of `pitch` with zero double-stacked clumps.
 */
const BEAD_ARTWORKS: Readonly<Record<string, BeadGridSpec>> = Object.freeze({
  // ==================== 1. WHALE DEEP (Iconic Sculptural Whale 🐳) ====================
  // Shared exact grid (14, 18), pitch 10.0 — big crisp Perler beads!
  // Steep broad domed whale forehead on left, gentle whale spout mist above blowhole,
  // clean white curved belly pleats, arching peduncle leading smoothly into broad twin fluke.
  'whale-body': {
    viewWidth: 380,
    viewHeight: 224,
    ox: 14,
    oy: 18,
    pitch: 10.0,
    rows: [
      '......4...4........................',
      '.....4.4.4.4.......................',
      '........4..........................',
      '...................................',
      '.....22222222......................',
      '...221111111122....................',
      '..211111111111122..................',
      '.211111111111111122................',
      '.11111111111111111122..............',
      '.1111411111111111111122............',
      '.111151111111111111111122..........',
      '.1111111111111111111111112.........',
      '.2444444444444322211111112.........',
      '..43434343434343322222222..........',
      '....4444444444433322...............',
    ],
  },
  // Broad iconic upturned whale fluke on exact grid (col 25, row 5 -> ox=264, oy=68)
  // Meets peduncle cleanly right at hinge (col 26, row 11.5 -> 73.4% 61.6%)
  'whale-tail': {
    viewWidth: 380,
    viewHeight: 224,
    ox: 264,
    oy: 68,
    pitch: 10.0,
    rows: [
      '.......44.',
      '.....4322.',
      '....32112.',
      '...21112..',
      '..21112...',
      '.21112....',
      '2111222...',
      '.2211112..',
      '...221112.',
      '.....3223.',
      '.......44.',
    ],
  },
  // Graceful backward-sweeping pectoral flipper rooted at exact grid (col 11, row 13 -> ox=124, oy=148)
  'whale-fin': {
    viewWidth: 380,
    viewHeight: 224,
    ox: 124,
    oy: 148,
    pitch: 10.0,
    rows: [
      '.22.......',
      '..212.....',
      '...212....',
      '....322...',
      '.....433..',
    ],
  },
  'whale-bubbles': {
    viewWidth: 112,
    viewHeight: 244,
    ox: 12,
    oy: 12,
    pitch: 9.6,
    rows: [
      '.....4...',
      '.........',
      '..44.....',
      '.4..4....',
      '..44.....',
      '.........',
      '......3..',
      '.........',
      '...3.....',
      '.........',
      '....33...',
      '...3..3..',
      '....33...',
      '.........',
      '.3.......',
      '.........',
      '.....4...',
      '.........',
      '..4......',
    ],
  },

  // ==================== 2. MIST PEAKS (Crisp Editorial Layered Mountain Range ⛰️) ====================
  // One 84-column landscape. Break the distant ridgeline above the drifting cloud banks.
  'peaks-far': {
    viewWidth: 560,
    viewHeight: 176,
    ox: 107.2,
    oy: 8,
    pitch: 6.4,
    rows: [
      '..............44',
      '.............4334',
      '............43..33',
      '..........443....333',
      '.........33........33.....................44',
      '........33..........33.................444334',
      '.......33............333..............33....33',
      '.....333...............333....33.....33......333',
      '....33...................33333..33333..........33',
      '..333...........................................33',
      '33...............................................333',
    ],
  },
  // Soft undulating ivory cloud-mist ribbons floating cleanly between far and near ridges
  'peaks-mist': {
    viewWidth: 560,
    viewHeight: 176,
    ox: 152,
    oy: 84.8,
    pitch: 6.4,
    rows: [
      '.......4444',
      '....44433334..444............444',
      '44443333333344333444......44433344',
      '.....................4444433333333444',
    ],
  },
  // Sculptural near mountain peaks framing left & right, with sunlit crest ('4'), mineral ridge ('1'/'2'),
  // and graceful stippled mist fade along the lower foothills (no hard flat brick edge)
  'peaks-near': {
    viewWidth: 560,
    viewHeight: 176,
    ox: 11.2,
    oy: 65.6,
    pitch: 6.4,
    rows: [
      '..........................................................................44',
      '.........................................................................4224',
      '........44..............................................................421122',
      '.......4224...........................................................42211..22',
      '......221122.........................................................22111....222',
      '....22211..22.......................................................21111.......22',
      '...22111....222...................................................22211..........22',
      '..21111.......222...............................................222111.............2',
      '22111...........222..........................................2221111',
      '111...............2222.....................................221111',
      '1....................22222.............222..............222111',
      '.......................112222.......2221112222.......222111',
      '..........................1122222222111......22222222111',
      '.............................111111.............11111',
    ],
  },
  'sky-cloud': {
    viewWidth: 166,
    viewHeight: 68,
    ox: 12,
    oy: 10,
    pitch: 9.6,
    rows: [
      '.....444.......',
      '...44333444....',
      '.443333333344..',
      '44333333333344.',
    ],
  },
  'peak-sun': {
    viewWidth: 78,
    viewHeight: 78,
    ox: 10,
    oy: 10,
    pitch: 9.6,
    rows: [
      '.5555.',
      '544445',
      '544445',
      '544445',
      '544445',
      '.5555.',
    ],
  },

  // ==================== 3. BAMBOO GROVE (Calligraphic Jointed Twin Bamboo 🎋) ====================
  // Cleanly separated primary & secondary jointed stalks with crisp ivory node rings ('4') & 个-leaf sprays
  'bamboo-stalk-main': {
    viewWidth: 268,
    viewHeight: 420,
    ox: 14,
    oy: 14,
    pitch: 8.4,
    rows: [
      '........3.....................',
      '.......23...4.................',
      '......21...32.................',
      '....4.21..21..................',
      '...32.44.21..43...............',
      '..21..2121..322...............',
      '......21...21.................',
      '......21......................',
      '......21......................',
      '......21......................',
      '.....444......................',
      '......21..34..................',
      '....4.21.21...................',
      '...32.2121...43...............',
      '..21..21....322...............',
      '.32...21...21.................',
      '......21......................',
      '.....444......................',
      '......21......................',
      '......21...4..................',
      '...43.21..32..................',
      '..322.21.21..43...............',
      '.21...2121..322...............',
      '......21......................',
      '.....444......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '....444.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '....444.......................',
      '....21........................',
      '....21........................',
      '....21........................',
      '....21........................',
      '....21........................',
      '...444........................',
      '....21........................',
      '....21........................',
      '....21........................',
      '....21........................',
    ],
  },
  'bamboo-stalk-side': {
    viewWidth: 268,
    viewHeight: 420,
    ox: 14,
    oy: 98,
    pitch: 8.4,
    rows: [
      '....................4.........',
      '...................32...4.....',
      '..................21...32.....',
      '................4.21..21......',
      '...............32.44.21.......',
      '..............21..3221........',
      '..................32..........',
      '..................32..........',
      '..................32..........',
      '.................444..........',
      '..................32...43.....',
      '...............4..32..322.....',
      '..............32..32.21.......',
      '.............21...3221........',
      '..................32..........',
      '..................32..........',
      '.................444..........',
      '..................32..........',
      '..................32..........',
      '..................32..........',
      '..................32..........',
      '..................32..........',
      '.................444..........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '................444...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '................444...........',
      '.................32...........',
      '.................32...........',
    ],
  },
  'bamboo-leaf-a': {
    viewWidth: 96,
    viewHeight: 68,
    ox: 10,
    oy: 10,
    pitch: 8.6,
    rows: [
      '......43.',
      '....4322.',
      '..32112..',
      '.32123...',
      '432......',
    ],
  },
  'bamboo-leaf-b': {
    viewWidth: 84,
    viewHeight: 60,
    ox: 10,
    oy: 10,
    pitch: 8.4,
    rows: [
      '.43.....',
      '..3223..',
      '...2112.',
      '....3234',
    ],
  },

  // ==================== 4. OBSERVATORY TELESCOPE (Tabletop Brass Refractor & Saturn 🔭🪐) ====================
  // Exact shared grid (14, 14), pitch 9.2 — brass refractor barrel aimed diagonally up-left
  // toward the ringed planet, articulated cleanly at the tripod mount axle with zero overlap.
  'telescope-stand': {
    viewWidth: 286,
    viewHeight: 249,
    ox: 14,
    oy: 14,
    pitch: 9.2,
    rows: [
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '.............252............',
      '.............212............',
      '............22522...........',
      '...........21.2.12..........',
      '..........21..2..12.........',
      '.........21...2...12........',
      '.........23113531132........',
      '........21....2....12.......',
      '.......21.....2.....12......',
      '......21......3......12.....',
      '.....21...............12....',
      '.....55...............55....',
    ],
  },
  'telescope-tube': {
    viewWidth: 286,
    viewHeight: 249,
    ox: 14,
    oy: 14,
    pitch: 9.2,
    rows: [
      '............................',
      '...44.......................',
      '..44331.....................',
      '.44311153...................',
      '.4311153333.................',
      '..21151111333....433........',
      '...221111111333..2113.......',
      '.....221111111333..2........',
      '.......221111111333.........',
      '.........22111111153........',
      '...........2211115133.......',
      '.............221511133......',
      '................2111533.....',
      '..................225112....',
      '....................22524...',
      '......................2244..',
      '.......................2.4..',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
      '............................',
    ],
  },
  // Upper-left tilted ringed planet (Saturn) in the telescope's line of sight with crisp air gaps
  'ringed-planet': {
    viewWidth: 258,
    viewHeight: 152,
    ox: 14,
    oy: 14,
    pitch: 8.8,
    rows: [
      '..........................',
      '..........44444...........',
      '........443331122...4433..',
      '.......43311111222.43..34.',
      '......4311111112222....44.',
      '......3111111222222..443..',
      '......3111122222255443....',
      '...43..1112222555422......',
      '..43...122255542222.......',
      '.43...55554222222.........',
      '.44..454..22222...........',
      '..4444....................',
      '.....................4....',
      '..........................',
    ],
  },
  // Lower-left quiet crescent moon & four-point compass star balancing the desktop margin
  'crescent-moon': {
    viewWidth: 166,
    viewHeight: 138,
    ox: 12,
    oy: 12,
    pitch: 8.8,
    rows: [
      '................',
      '......4311......',
      '....43111.......',
      '...4311.....5...',
      '..4311.....545..',
      '..431.......5...',
      '..431...........',
      '..431...........',
      '..4311..........',
      '...4311.....2...',
      '....43111.......',
      '......4311......',
      '................',
    ],
  },

  // ==================== 5. ARCANE MAGIC (Pointed Wizard Hat + Star Wand + Potion Flask 🧙✨) ====================
  // Instantly unmistakable storybook magic centerpiece: curved-tip pointed wizard hat with
  // antique-gold hatband & buckle + floating golden star wand beside it!
  'wizard-hat': {
    viewWidth: 274,
    viewHeight: 226,
    ox: 14,
    oy: 14,
    pitch: 9.2,
    rows: [
      '.............222.............',
      '...........221112............',
      '..........2111112............',
      '.........2111122.............',
      '........2111112..............',
      '........2115112..............',
      '.......211111112.............',
      '.......211111112.............',
      '......21111411112............',
      '......21111111112............',
      '.....2111111111112...........',
      '.....5555545455555...........',
      '.....5555544455555...........',
      '...22211111111111222.........',
      '.221111111111111111122.......',
      '22222222222222222222222......',
      '..3333333333333333333........',
    ],
  },
  // Floating star wand hovering beside the hat brim, swaying gently on its own wand pivot
  'magic-wand': {
    viewWidth: 274,
    viewHeight: 226,
    ox: 198,
    oy: 23.2,
    pitch: 9.2,
    rows: [
      '....5...',
      '...545..',
      '.5544455',
      '..54445.',
      '...545..',
      '..5.2.5.',
      '...2....',
      '..2.....',
      '.2......',
      '2.......',
      '2.......',
    ],
  },
  // Upper-left classic corked round-bottom magic potion bottle with bubbling elixir
  'magic-potion': {
    viewWidth: 148,
    viewHeight: 190,
    ox: 16,
    oy: 14,
    pitch: 9.2,
    rows: [
      '....5....4..',
      '......4.....',
      '....5555....',
      '....5555....',
      '...444444...',
      '....4..4....',
      '....4..4....',
      '...43..34...',
      '..43....34..',
      '.43.2222.34.',
      '.4.211412.4.',
      '.4.215112.4.',
      '.4.211152.4.',
      '..4211124...',
      '...42224....',
      '....444.....',
    ],
  },

  // ==================== 6. WIND CHIME (Curved Glass Furin Dome & Washi Tanzaku 🎐) ====================
  // Exact shared grid (14, 2), pitch 8.6 — longer top cord hangs bell clear below titlebar fade!
  'chime-bell': {
    viewWidth: 174,
    viewHeight: 378,
    ox: 14,
    oy: 2,
    pitch: 8.6,
    rows: [
      '........3........',
      '........3........',
      '........3........',
      '........3........',
      '........3........',
      '........3........',
      '.......444.......',
      '.....4433344.....',
      '...44322.22344...',
      '..4322.....2234..',
      '..322.......223..',
      '.322....5....223.',
      '.322...545...223.',
      '.3252...3...2523.',
      '.433222232222334.',
      '........3........',
      '........3........',
    ],
  },
  // Slender hanging washi paper strip (短册) starting flush at cord row 16 (oy = 2 + 16 * 8.6 = 139.6)
  'chime-tanzaku': {
    viewWidth: 174,
    viewHeight: 378,
    ox: 14,
    oy: 139.6,
    pitch: 8.6,
    rows: [
      '........3........',
      '........3........',
      '......44444......',
      '......4...4......',
      '......4.3.4......',
      '......4.5.4......',
      '......4.3.4......',
      '......4...4......',
      '......4.2.4......',
      '......4.3.4......',
      '......4...4......',
      '......4.5.4......',
      '......4...4......',
      '......44444......',
      '........5........',
      '........5........',
    ],
  },
  // Quiet origami paper boat floating in the lower-right open space
  'paper-boat': {
    viewWidth: 184,
    viewHeight: 118,
    ox: 14,
    oy: 14,
    pitch: 8.8,
    rows: [
      '.........4.........',
      '........434........',
      '.......43234.......',
      '......4321234......',
      '.....432111234.....',
      '.44443211511234444.',
      '..333322111223333..',
      '...2222222222222...',
      '.....111111111.....',
      '...................',
      '..333...333...333..',
    ],
  },
  // Three sparse drifting breeze petals echoing the gentle summer wind
  'breeze-petals': {
    viewWidth: 170,
    viewHeight: 130,
    ox: 14,
    oy: 14,
    pitch: 9.0,
    rows: [
      '............54...',
      '...........54....',
      '.................',
      '.................',
      '..43.............',
      '...43............',
      '.................',
      '.................',
      '.........43......',
      '........43.......',
    ],
  },
});

/**
 * Render authentic matte hollow Perler beads (拼豆) — crisp `fill="none"` rings
 * with delicate upper-left specular highlight arcs, matching Yuri's signature
 * craft language with zero muddy inner fill.
 */
function renderPerlerBeads(spec: BeadGridSpec, palette: ChatAmbientPalette): string {
  const toneMap: Record<string, string> = {
    '1': palette.primary,
    '2': palette.secondary,
    '3': palette.soft,
    '4': palette.highlight,
    '5': palette.accent,
  };
  const r = Number((spec.pitch * 0.325).toFixed(2));
  const strokeW = Number((spec.pitch * 0.3).toFixed(2));
  const shineR = Number((spec.pitch * 0.28).toFixed(2));
  const ringsByColor = new Map<string, string[]>();
  const shineArcs: string[] = [];

  for (let y = 0; y < spec.rows.length; y += 1) {
    const row = spec.rows[y];
    const cy = spec.oy + y * spec.pitch + spec.pitch * 0.5;
    for (let x = 0; x < row.length; x += 1) {
      const ch = row[x];
      const color = toneMap[ch];
      if (!color) continue;
      const cx = spec.ox + x * spec.pitch + spec.pitch * 0.5;
      let group = ringsByColor.get(color);
      if (!group) {
        group = [];
        ringsByColor.set(color, group);
      }
      group.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}"/>`);
      shineArcs.push(
        `M${(cx - spec.pitch * 0.22).toFixed(1)} ${(cy - spec.pitch * 0.16).toFixed(1)}A${shineR} ${shineR} 0 0 1 ${(cx + spec.pitch * 0.12).toFixed(1)} ${(cy - spec.pitch * 0.24).toFixed(1)}`,
      );
    }
  }

  let out = '';
  for (const [color, circles] of ringsByColor) {
    out += `<g stroke="${color}" stroke-width="${strokeW}">${circles.join('')}</g>`;
  }
  if (shineArcs.length > 0) {
    const shineW = (spec.pitch * 0.088).toFixed(2);
    out += `<path d="${shineArcs.join('')}" stroke="${palette.shine}" stroke-opacity="0.5" stroke-width="${shineW}" stroke-linecap="round"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${spec.viewWidth}" height="${spec.viewHeight}" viewBox="0 0 ${spec.viewWidth} ${spec.viewHeight}" fill="none">${out}</svg>`;
}

/**
 * Ultra-soft feathered elliptical underwater surface light — strictly centered
 * `cx="50%" cy="50%" r="50%"` radial gradients with a 6-stop cosine/Gaussian
 * falloff to `0.000` inside every ellipse. Zero polygons, zero hard edges,
 * zero box-boundary clipping.
 */
function renderSoftLightSvg(kind: string, palette: ChatAmbientPalette, dark: boolean): string {
  const c1 = palette.glowPrimary;
  const c2 = palette.glowSecondary;

  const gaussianStops = (peak: number) =>
    `<stop offset="0%" stop-color="${c1}" stop-opacity="${peak.toFixed(4)}"/>` +
    `<stop offset="22%" stop-color="${c1}" stop-opacity="${(peak * 0.68).toFixed(4)}"/>` +
    `<stop offset="44%" stop-color="${c2}" stop-opacity="${(peak * 0.34).toFixed(4)}"/>` +
    `<stop offset="66%" stop-color="${c2}" stop-opacity="${(peak * 0.13).toFixed(4)}"/>` +
    `<stop offset="84%" stop-color="${c2}" stop-opacity="${(peak * 0.032).toFixed(4)}"/>` +
    `<stop offset="100%" stop-color="${c2}" stop-opacity="0"/>`;

  if (kind === 'underwater-shimmer-a') {
    const surfPeak = dark ? 0.095 : 0.085;
    const beamPeak = dark ? 0.085 : 0.075;
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800" preserveAspectRatio="xMidYMin slice">` +
      `<defs>` +
      `<radialGradient id="ws-s" cx="50%" cy="50%" r="50%">${gaussianStops(surfPeak)}</radialGradient>` +
      `<radialGradient id="ws-a" cx="50%" cy="50%" r="50%">${gaussianStops(beamPeak)}</radialGradient>` +
      `</defs>` +
      `<ellipse cx="560" cy="-30" rx="580" ry="300" fill="url(#ws-s)"/>` +
      `<g transform="translate(440 40) rotate(-17)">` +
      `<ellipse cx="0" cy="0" rx="200" ry="410" fill="url(#ws-a)"/>` +
      `</g>` +
      `<g transform="translate(770 20) rotate(-13)">` +
      `<ellipse cx="0" cy="0" rx="165" ry="350" fill="url(#ws-a)" opacity="0.72"/>` +
      `</g>` +
      `</svg>`
    );
  }

  // 'underwater-shimmer-b': phase-offset secondary gentle drift veil
  const beamPeak = dark ? 0.078 : 0.068;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800" preserveAspectRatio="xMidYMin slice">` +
    `<defs>` +
    `<radialGradient id="ws-b" cx="50%" cy="50%" r="50%">${gaussianStops(beamPeak)}</radialGradient>` +
    `</defs>` +
    `<g transform="translate(610 55) rotate(-15)">` +
    `<ellipse cx="0" cy="0" rx="220" ry="430" fill="url(#ws-b)"/>` +
    `</g>` +
    `<g transform="translate(275 10) rotate(-19)">` +
    `<ellipse cx="0" cy="0" rx="145" ry="310" fill="url(#ws-b)" opacity="0.68"/>` +
    `</g>` +
    `</svg>`
  );
}

/**
 * Delicate pinpoint 4-point `shining` glints (tiny luminous stars + micro soft
 * halo) — used sparingly in `whale-deep` upper water and `arcane-magic` wand/potion.
 */
function renderGlintSvg(kind: string, palette: ChatAmbientPalette, dark: boolean): string {
  const star = palette.glowPrimary;
  const halo = palette.glowSecondary;
  const haloOp = dark ? 0.34 : 0.24;
  const starOp = dark ? 0.8 : 0.64;

  const sparkle = (cx: number, cy: number, r: number, op = 1) =>
    `<circle cx="${cx}" cy="${cy}" r="${(r * 2.6).toFixed(1)}" fill="url(#gl)" opacity="${(op * haloOp).toFixed(3)}"/>` +
    `<path fill="${star}" opacity="${(op * starOp).toFixed(3)}" d="M${cx} ${(cy - r).toFixed(1)}Q${(cx + r * 0.16).toFixed(1)} ${(cy - r * 0.16).toFixed(1)} ${(cx + r).toFixed(1)} ${cy}Q${(cx + r * 0.16).toFixed(1)} ${(cy + r * 0.16).toFixed(1)} ${cx} ${(cy + r).toFixed(1)}Q${(cx - r * 0.16).toFixed(1)} ${(cy + r * 0.16).toFixed(1)} ${(cx - r).toFixed(1)} ${cy}Q${(cx - r * 0.16).toFixed(1)} ${(cy - r * 0.16).toFixed(1)} ${cx} ${(cy - r).toFixed(1)}Z"/>`;

  const defs =
    `<defs><radialGradient id="gl" cx="50%" cy="50%" r="50%">` +
    `<stop offset="0%" stop-color="${star}" stop-opacity="1"/>` +
    `<stop offset="42%" stop-color="${halo}" stop-opacity="0.32"/>` +
    `<stop offset="100%" stop-color="${halo}" stop-opacity="0"/>` +
    `</radialGradient></defs>`;

  if (kind === 'water-glints-a') {
    const body =
      sparkle(295, 118, 7.2, 0.94) +
      sparkle(492, 86, 5.2, 0.78) +
      sparkle(676, 152, 8.0, 1.0) +
      sparkle(566, 232, 4.8, 0.68) +
      sparkle(388, 198, 4.4, 0.62);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="500" viewBox="0 0 1000 500" preserveAspectRatio="xMidYMin meet">${defs}${body}</svg>`;
  }

  if (kind === 'water-glints-b') {
    const body =
      sparkle(372, 102, 5.0, 0.8) +
      sparkle(604, 112, 6.8, 0.92) +
      sparkle(452, 206, 5.8, 0.82) +
      sparkle(738, 210, 4.6, 0.7) +
      sparkle(248, 184, 4.0, 0.58);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="500" viewBox="0 0 1000 500" preserveAspectRatio="xMidYMin meet">${defs}${body}</svg>`;
  }

  // 'magic-sparks': 4 delicate golden pinpoint stars twinkling near the star wand tip
  const body =
    sparkle(210, 32, 6.8, 0.96) +
    sparkle(258, 76, 4.8, 0.82) +
    sparkle(178, 66, 4.4, 0.76) +
    sparkle(44, 52, 5.2, 0.84);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="274" height="226" viewBox="0 0 274 226">${defs}${body}</svg>`;
}

/**
 * Six distinct curated exhibition scenes — varied subjects (oceanic whale,
 * Eastern mountain range, bamboo grove, brass observatory telescope, storybook
 * wizard hat & potion magic, hanging glass wind chime), varied footprints, strict
 * lighting restraint, and seamless parent-child rigged GPU animations.
 */
export const CHAT_AMBIENT_BACKDROP_PROFILES: Readonly<
  Record<ChatAmbientBackdropId, ChatAmbientSceneProfile>
> = Object.freeze({
  // 1. WHALE DEEP — Large-scale underwater whale 🐳 + ultra-soft feathered top light & shining glints
  'whale-deep': {
    id: 'whale-deep',
    palette: {
      dark: {
        primary: '#66A6CC',
        secondary: '#93C7E0',
        soft: '#C3E1EE',
        highlight: '#EFF6F9',
        accent: '#E2EFF5',
        shine: '#FFFFFF',
        glowPrimary: '#DBF1FA',
        glowSecondary: '#73B0CF',
      },
      light: {
        primary: '#3C6E8F',
        secondary: '#5F8FA9',
        soft: '#8EB3C6',
        highlight: '#BFD4DF',
        accent: '#2D5873',
        shine: '#FFFDF8',
        glowPrimary: '#72A7C4',
        glowSecondary: '#9EC2D6',
      },
    },
    elements: [
      {
        id: 'surface-shimmer',
        role: 'light',
        anchor: 'fill',
        x: '0%',
        y: '0%',
        fit: 'cover',
        mobileVisible: true,
        parts: [
          {
            id: 'shafts-a',
            artworkKey: 'light:underwater-shimmer-a',
            idle: {
              duration: 24800,
              keyframes: [
                { translateX: -12, opacity: 0.56 },
                { translateX: 12, opacity: 1 },
                { translateX: -12, opacity: 0.56 },
              ],
            },
            loading: {
              duration: 14400,
              keyframes: [
                { translateX: -18, opacity: 0.5 },
                { translateX: 18, opacity: 1 },
                { translateX: -18, opacity: 0.5 },
              ],
            },
          },
          {
            id: 'shafts-b',
            artworkKey: 'light:underwater-shimmer-b',
            idle: {
              duration: 29600,
              keyframes: [
                { translateX: 14, opacity: 0.94 },
                { translateX: -14, opacity: 0.48 },
                { translateX: 14, opacity: 0.94 },
              ],
            },
            loading: {
              duration: 17200,
              keyframes: [
                { translateX: 22, opacity: 1 },
                { translateX: -22, opacity: 0.42 },
                { translateX: 22, opacity: 1 },
              ],
            },
          },
        ],
      },
      {
        id: 'caustic-glints',
        role: 'glint',
        anchor: 'fill',
        x: '0%',
        y: '0%',
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'glints-a',
            artworkKey: 'glint:water-glints-a',
            idle: {
              duration: 11400,
              keyframes: [
                { translateY: 4, opacity: 0.22 },
                { translateY: -4, opacity: 1 },
                { translateY: 4, opacity: 0.22 },
              ],
            },
            loading: {
              duration: 6600,
              keyframes: [
                { translateY: 6, opacity: 0.18 },
                { translateY: -6, opacity: 1 },
                { translateY: 6, opacity: 0.18 },
              ],
            },
          },
          {
            id: 'glints-b',
            artworkKey: 'glint:water-glints-b',
            idle: {
              duration: 14600,
              keyframes: [
                { translateY: -3, opacity: 0.92 },
                { translateY: 5, opacity: 0.18 },
                { translateY: -3, opacity: 0.92 },
              ],
            },
            loading: {
              duration: 8400,
              keyframes: [
                { translateY: -5, opacity: 1 },
                { translateY: 7, opacity: 0.16 },
                { translateY: -5, opacity: 1 },
              ],
            },
          },
        ],
      },
      {
        id: 'whale-hero',
        role: 'hero',
        anchor: 'bottom-right',
        x: '3%',
        y: '14%',
        size: { widthRatio: 0.36, minWidth: 236, maxWidth: 420, aspectRatio: 380 / 224 },
        fit: 'contain',
        mobileVisible: true,
        // Parent rig carries the whole whale smoothly so tail & fin NEVER split apart.
        rigMotion: {
          transformOrigin: '48% 52%',
          idle: {
            duration: 26800,
            keyframes: [
              { translateX: 12, translateY: 6, rotate: -1.3 },
              { translateX: -16, translateY: -9, rotate: 1.3 },
              { translateX: 12, translateY: 6, rotate: -1.3 },
            ],
          },
          loading: {
            duration: 15800,
            keyframes: [
              { translateX: 18, translateY: 9, rotate: -2.2 },
              { translateX: -24, translateY: -13, rotate: 2.2 },
              { translateX: 18, translateY: 9, rotate: -2.2 },
            ],
          },
        },
        parts: [
          {
            id: 'tail',
            artworkKey: 'bead:whale-tail',
            // Exact peduncle hinge inside the 380x224 whale rig (col 25.5, row 11.5)
            transformOrigin: '70.8% 59.4%',
            idle: {
              duration: 11200,
              keyframes: [
                { rotate: -2.6 },
                { rotate: 3.0 },
                { rotate: -2.6 },
              ],
            },
            loading: {
              duration: 6600,
              keyframes: [
                { rotate: -4.6 },
                { rotate: 5.2 },
                { rotate: -4.6 },
              ],
            },
          },
          {
            id: 'body',
            artworkKey: 'bead:whale-body',
          },
          {
            id: 'fin',
            artworkKey: 'bead:whale-fin',
            // Exact pectoral shoulder hinge inside the 380x224 whale rig (col 12.5, row 13.5)
            transformOrigin: '36.6% 68.3%',
            idle: {
              duration: 13400,
              keyframes: [
                { rotate: -2.5 },
                { rotate: 2.9 },
                { rotate: -2.5 },
              ],
            },
            loading: {
              duration: 7800,
              keyframes: [
                { rotate: -4.4 },
                { rotate: 5.0 },
                { rotate: -4.4 },
              ],
            },
          },
        ],
      },
      {
        id: 'whale-bubbles',
        role: 'secondary',
        anchor: 'bottom-left',
        x: '5%',
        y: '17%',
        size: { widthRatio: 0.09, minWidth: 62, maxWidth: 108, aspectRatio: 112 / 244 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'stream',
            artworkKey: 'bead:whale-bubbles',
            idle: {
              duration: 21400,
              keyframes: [
                { translateY: 22, opacity: 0.22 },
                { translateY: 0, opacity: 1 },
                { translateY: -26, opacity: 0.16 },
                { translateY: 22, opacity: 0.22 },
              ],
            },
            loading: {
              duration: 12400,
              keyframes: [
                { translateY: 30, opacity: 0.18 },
                { translateY: 0, opacity: 1 },
                { translateY: -34, opacity: 0.14 },
                { translateY: 30, opacity: 0.18 },
              ],
            },
          },
        ],
      },
    ],
  },

  // 2. MIST PEAKS — Zero glow: wide panoramic bottom mountain range + drifting valley mist + sky cloud & sun
  'mist-peaks': {
    id: 'mist-peaks',
    palette: {
      dark: {
        primary: '#629AA6',
        secondary: '#8FBBC2',
        soft: '#C0D7DB',
        highlight: '#EEF0EB',
        accent: '#E2A478',
        shine: '#FFFFFF',
        glowPrimary: '#E3D4BC',
        glowSecondary: '#9AB8BE',
      },
      light: {
        primary: '#3C6A76',
        secondary: '#618C96',
        soft: '#95B2B8',
        highlight: '#C7D1CE',
        accent: '#C47746',
        shine: '#FFFDF8',
        glowPrimary: '#C9B191',
        glowSecondary: '#7B9DA5',
      },
    },
    elements: [
      {
        id: 'mountain-range',
        role: 'hero',
        anchor: 'bottom-center',
        x: '0%',
        y: '9%',
        size: { widthRatio: 0.72, minWidth: 300, maxWidth: 740, aspectRatio: 560 / 176, maxHeightRatio: 0.34 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'far-peaks',
            artworkKey: 'bead:peaks-far',
            idle: {
              duration: 30000,
              keyframes: [
                { opacity: 0.52 },
                { opacity: 0.64 },
                { opacity: 0.52 },
              ],
            },
            loading: {
              duration: 17400,
              keyframes: [
                { opacity: 0.56 },
                { opacity: 0.7 },
                { opacity: 0.56 },
              ],
            },
          },
          {
            id: 'valley-mist',
            artworkKey: 'bead:peaks-mist',
            idle: {
              duration: 23600,
              keyframes: [
                { translateX: 7, opacity: 0.84 },
                { translateX: -7, opacity: 0.96 },
                { translateX: 7, opacity: 0.84 },
              ],
            },
            loading: {
              duration: 13800,
              keyframes: [
                { translateX: 10, opacity: 0.86 },
                { translateX: -10, opacity: 1 },
                { translateX: 10, opacity: 0.86 },
              ],
            },
          },
          {
            id: 'near-peaks',
            artworkKey: 'bead:peaks-near',
          },
        ],
      },
      {
        id: 'peak-sun',
        role: 'secondary',
        anchor: 'top-left',
        x: '14%',
        y: '11%',
        size: { widthRatio: 0.056, minWidth: 42, maxWidth: 66, aspectRatio: 1 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'disc',
            artworkKey: 'bead:peak-sun',
            idle: {
              duration: 21000,
              keyframes: [
                { scale: 0.97, opacity: 0.78 },
                { scale: 1.03, opacity: 1 },
                { scale: 0.97, opacity: 0.78 },
              ],
            },
            loading: {
              duration: 12000,
              keyframes: [
                { scale: 0.94, opacity: 0.72 },
                { scale: 1.06, opacity: 1 },
                { scale: 0.94, opacity: 0.72 },
              ],
            },
          },
        ],
      },
      {
        id: 'sky-cloud',
        role: 'secondary',
        anchor: 'top-left',
        x: '5%',
        y: '15%',
        size: { widthRatio: 0.145, minWidth: 102, maxWidth: 170, aspectRatio: 166 / 68 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'cloud',
            artworkKey: 'bead:sky-cloud',
            idle: {
              duration: 27600,
              keyframes: [
                { translateX: -12, opacity: 0.65 },
                { translateX: 16, opacity: 1 },
                { translateX: -12, opacity: 0.65 },
              ],
            },
            loading: {
              duration: 16000,
              keyframes: [
                { translateX: -18, opacity: 0.58 },
                { translateX: 24, opacity: 1 },
                { translateX: -18, opacity: 0.58 },
              ],
            },
          },
        ],
      },
    ],
  },

  // 3. BAMBOO GROVE — Zero glow: tall vertical left-edge twin bamboo stalks + S-curve drifting leaves
  'bamboo-grove': {
    id: 'bamboo-grove',
    palette: {
      dark: {
        primary: '#66A684',
        secondary: '#91C4A5',
        soft: '#C0DEC9',
        highlight: '#ECECDA',
        accent: '#D6C68C',
        shine: '#FFFFFF',
        glowPrimary: '#BDD6C7',
        glowSecondary: '#98B8A6',
      },
      light: {
        primary: '#3E7358',
        secondary: '#62967A',
        soft: '#92B8A1',
        highlight: '#C6D2C4',
        accent: '#988648',
        shine: '#FFFDF8',
        glowPrimary: '#8FB29D',
        glowSecondary: '#AEC8B8',
      },
    },
    elements: [
      {
        id: 'bamboo-grove-left',
        role: 'hero',
        anchor: 'bottom-left',
        x: '1%',
        y: '7%',
        size: { widthRatio: 0.22, minWidth: 146, maxWidth: 268, aspectRatio: 268 / 420, maxHeightRatio: 0.62 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'stalk-side',
            artworkKey: 'bead:bamboo-stalk-side',
            transformOrigin: '60.1% 100%',
            idle: {
              duration: 21800,
              keyframes: [
                { rotate: 1.4, opacity: 0.72 },
                { rotate: -1.8, opacity: 0.84 },
                { rotate: 1.4, opacity: 0.72 },
              ],
            },
            loading: {
              duration: 12600,
              keyframes: [
                { rotate: 2.4, opacity: 0.68 },
                { rotate: -3.0, opacity: 0.88 },
                { rotate: 2.4, opacity: 0.68 },
              ],
            },
          },
          {
            id: 'stalk-main',
            artworkKey: 'bead:bamboo-stalk-main',
            transformOrigin: '19.3% 100%',
            idle: {
              duration: 18400,
              keyframes: [
                { rotate: -1.6 },
                { rotate: 2.2 },
                { rotate: -1.6 },
              ],
            },
            loading: {
              duration: 10600,
              keyframes: [
                { rotate: -3.0 },
                { rotate: 3.6 },
                { rotate: -3.0 },
              ],
            },
          },
        ],
      },
      {
        id: 'leaf-drift-1',
        role: 'secondary',
        anchor: 'bottom-right',
        x: '6%',
        y: '24%',
        size: { widthRatio: 0.08, minWidth: 56, maxWidth: 94, aspectRatio: 96 / 68 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'leaf-a',
            artworkKey: 'bead:bamboo-leaf-a',
            transformOrigin: '50% 50%',
            idle: {
              duration: 21400,
              keyframes: [
                { translateX: -14, translateY: -24, rotate: -10, opacity: 0.25 },
                { translateX: 10, translateY: 0, rotate: 8, opacity: 1 },
                { translateX: -8, translateY: 24, rotate: -6, opacity: 0.22 },
                { translateX: -14, translateY: -24, rotate: -10, opacity: 0.25 },
              ],
            },
            loading: {
              duration: 12400,
              keyframes: [
                { translateX: -20, translateY: -32, rotate: -16, opacity: 0.2 },
                { translateX: 14, translateY: 0, rotate: 12, opacity: 1 },
                { translateX: -12, translateY: 32, rotate: -10, opacity: 0.18 },
                { translateX: -20, translateY: -32, rotate: -16, opacity: 0.2 },
              ],
            },
          },
        ],
      },
      {
        id: 'leaf-drift-2',
        role: 'secondary',
        anchor: 'top-right',
        x: '9%',
        y: '42%',
        size: { widthRatio: 0.068, minWidth: 48, maxWidth: 80, aspectRatio: 84 / 60 },
        fit: 'contain',
        mobileVisible: false,
        parts: [
          {
            id: 'leaf-b',
            artworkKey: 'bead:bamboo-leaf-b',
            transformOrigin: '50% 50%',
            idle: {
              duration: 24800,
              keyframes: [
                { translateX: 10, translateY: -20, rotate: 8, opacity: 0.22 },
                { translateX: -10, translateY: 4, rotate: -9, opacity: 0.92 },
                { translateX: 8, translateY: 22, rotate: 6, opacity: 0.2 },
                { translateX: 10, translateY: -20, rotate: 8, opacity: 0.22 },
              ],
            },
            loading: {
              duration: 14400,
              keyframes: [
                { translateX: 16, translateY: -28, rotate: 14, opacity: 0.18 },
                { translateX: -14, translateY: 6, rotate: -14, opacity: 1 },
                { translateX: 12, translateY: 30, rotate: 10, opacity: 0.16 },
                { translateX: 16, translateY: -28, rotate: 14, opacity: 0.18 },
              ],
            },
          },
        ],
      },
    ],
  },

  // 4. OBSERVATORY TELESCOPE (persisted slot ID `desk-figurine`) — Zero glow:
  //    tabletop brass refractor telescope scanning toward a ringed planet + crescent moon
  'desk-figurine': {
    id: 'desk-figurine',
    palette: {
      dark: {
        primary: '#C89B62',
        secondary: '#7F9BB5',
        soft: '#D9CBB6',
        highlight: '#F5F0E6',
        accent: '#E08360',
        shine: '#FFFFFF',
        glowPrimary: '#EAD5B3',
        glowSecondary: '#9AB3C9',
      },
      light: {
        primary: '#8F6432',
        secondary: '#4C6B8A',
        soft: '#A4927B',
        highlight: '#C2B8A8',
        accent: '#BE5A38',
        shine: '#FFFDF8',
        glowPrimary: '#C4A476',
        glowSecondary: '#738FA8',
      },
    },
    elements: [
      {
        id: 'observatory-telescope',
        role: 'hero',
        anchor: 'bottom-right',
        x: '4%',
        y: '12%',
        size: { widthRatio: 0.205, minWidth: 144, maxWidth: 244, aspectRatio: 286 / 249 },
        fit: 'contain',
        mobileVisible: true,
        rigMotion: {
          transformOrigin: '50% 96%',
          idle: {
            duration: 22400,
            keyframes: [
              { scaleY: 1.0 },
              { scaleY: 1.008 },
              { scaleY: 1.0 },
            ],
          },
          loading: {
            duration: 12800,
            keyframes: [
              { scaleY: 1.0 },
              { scaleY: 1.015 },
              { scaleY: 1.0 },
            ],
          },
        },
        parts: [
          {
            id: 'stand',
            artworkKey: 'bead:telescope-stand',
          },
          {
            id: 'tube',
            artworkKey: 'bead:telescope-tube',
            // Exact tripod mount axle center inside 286x249 (col 14, row 12 -> 147.4, 129.0)
            transformOrigin: '51.5% 51.8%',
            idle: {
              duration: 17600,
              keyframes: [
                { rotate: -2.6 },
                { rotate: 3.0 },
                { rotate: 0 },
                { rotate: -2.6 },
              ],
            },
            loading: {
              duration: 10000,
              keyframes: [
                { rotate: -4.6 },
                { rotate: 5.0 },
                { rotate: 0 },
                { rotate: -4.6 },
              ],
            },
          },
        ],
      },
      {
        id: 'ringed-planet',
        role: 'secondary',
        anchor: 'top-left',
        x: '5%',
        y: '13%',
        size: { widthRatio: 0.16, minWidth: 112, maxWidth: 192, aspectRatio: 258 / 152 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'planet',
            artworkKey: 'bead:ringed-planet',
            transformOrigin: '50% 50%',
            idle: {
              duration: 21600,
              keyframes: [
                { translateY: 5, rotate: -1.8, opacity: 0.8 },
                { translateY: -6, rotate: 1.8, opacity: 1 },
                { translateY: 5, rotate: -1.8, opacity: 0.8 },
              ],
            },
            loading: {
              duration: 12400,
              keyframes: [
                { translateY: 8, rotate: -3.2, opacity: 0.72 },
                { translateY: -10, rotate: 3.2, opacity: 1 },
                { translateY: 8, rotate: -3.2, opacity: 0.72 },
              ],
            },
          },
        ],
      },
      {
        id: 'crescent-moon',
        role: 'secondary',
        anchor: 'bottom-left',
        x: '6%',
        y: '18%',
        size: { widthRatio: 0.1, minWidth: 76, maxWidth: 122, aspectRatio: 166 / 138 },
        fit: 'contain',
        mobileVisible: false,
        parts: [
          {
            id: 'moon',
            artworkKey: 'bead:crescent-moon',
            transformOrigin: '50% 50%',
            idle: {
              duration: 24200,
              keyframes: [
                { translateY: 4, rotate: -1.6, opacity: 0.74 },
                { translateY: -5, rotate: 1.6, opacity: 1 },
                { translateY: 4, rotate: -1.6, opacity: 0.74 },
              ],
            },
            loading: {
              duration: 13800,
              keyframes: [
                { translateY: 7, rotate: -2.8, opacity: 0.66 },
                { translateY: -8, rotate: 2.8, opacity: 1 },
                { translateY: 7, rotate: -2.8, opacity: 0.66 },
              ],
            },
          },
        ],
      },
    ],
  },

  // 5. ARCANE MAGIC — Unmistakable storybook magic: pointed star-band wizard hat & levitating wand + potion flask
  'arcane-magic': {
    id: 'arcane-magic',
    palette: {
      dark: {
        primary: '#8B7EC8',
        secondary: '#B1A4DE',
        soft: '#D8D1EE',
        highlight: '#F3F0FA',
        accent: '#ECC67A',
        shine: '#FFFFFF',
        glowPrimary: '#F7E0A4',
        glowSecondary: '#B9ABE6',
      },
      light: {
        primary: '#574B94',
        secondary: '#7C70B3',
        soft: '#B1A8D0',
        highlight: '#CEC9DF',
        accent: '#B58932',
        shine: '#FFFDF8',
        glowPrimary: '#CFA752',
        glowSecondary: '#8678BF',
      },
    },
    elements: [
      {
        id: 'wizard-hat-hero',
        role: 'hero',
        anchor: 'bottom-right',
        x: '3.5%',
        y: '14%',
        size: { widthRatio: 0.23, minWidth: 162, maxWidth: 268, aspectRatio: 274 / 226 },
        fit: 'contain',
        mobileVisible: true,
        rigMotion: {
          transformOrigin: '44% 58%',
          idle: {
            duration: 21000,
            keyframes: [
              { translateY: 5, rotate: -1.4 },
              { translateY: -7, rotate: 1.4 },
              { translateY: 5, rotate: -1.4 },
            ],
          },
          loading: {
            duration: 12000,
            keyframes: [
              { translateY: 8, rotate: -2.4 },
              { translateY: -11, rotate: 2.4 },
              { translateY: 8, rotate: -2.4 },
            ],
          },
        },
        parts: [
          {
            id: 'hat',
            artworkKey: 'bead:wizard-hat',
          },
          {
            id: 'wand',
            artworkKey: 'bead:magic-wand',
            transformOrigin: '80% 34%',
            idle: {
              duration: 13200,
              keyframes: [
                { translateY: 3, rotate: -3.2 },
                { translateY: -5, rotate: 3.8 },
                { translateY: 3, rotate: -3.2 },
              ],
            },
            loading: {
              duration: 7400,
              keyframes: [
                { translateY: 5, rotate: -5.8 },
                { translateY: -8, rotate: 6.4 },
                { translateY: 5, rotate: -5.8 },
              ],
            },
          },
        ],
      },
      {
        id: 'magic-sparks',
        role: 'glint',
        anchor: 'bottom-right',
        x: '3.5%',
        y: '14%',
        size: { widthRatio: 0.23, minWidth: 162, maxWidth: 268, aspectRatio: 274 / 226 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'sparks',
            artworkKey: 'glint:magic-sparks',
            idle: {
              duration: 11800,
              keyframes: [
                { scale: 0.94, opacity: 0.28 },
                { scale: 1.06, opacity: 1 },
                { scale: 0.94, opacity: 0.28 },
              ],
            },
            loading: {
              duration: 6600,
              keyframes: [
                { scale: 0.9, opacity: 0.22 },
                { scale: 1.1, opacity: 1 },
                { scale: 0.9, opacity: 0.22 },
              ],
            },
          },
        ],
      },
      {
        id: 'magic-potion',
        role: 'secondary',
        anchor: 'top-left',
        x: '5%',
        y: '14%',
        size: { widthRatio: 0.115, minWidth: 82, maxWidth: 138, aspectRatio: 148 / 190 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'flask',
            artworkKey: 'bead:magic-potion',
            transformOrigin: '50% 62%',
            idle: {
              duration: 18400,
              keyframes: [
                { translateY: 4, rotate: -2.0 },
                { translateY: -6, rotate: 2.2 },
                { translateY: 4, rotate: -2.0 },
              ],
            },
            loading: {
              duration: 10600,
              keyframes: [
                { translateY: 7, rotate: -3.6 },
                { translateY: -9, rotate: 3.8 },
                { translateY: 7, rotate: -3.6 },
              ],
            },
          },
        ],
      },
    ],
  },

  // 6. WIND CHIME — Zero glow: top-edge hanging furin glass wind chime with cascading paper strip + paper boat
  'wind-chime': {
    id: 'wind-chime',
    palette: {
      dark: {
        primary: '#72AAC4',
        secondary: '#A5CDDE',
        soft: '#D3E4EC',
        highlight: '#F2EFE8',
        accent: '#E2847A',
        shine: '#FFFFFF',
        glowPrimary: '#EFE6D5',
        glowSecondary: '#A8C7D6',
      },
      light: {
        primary: '#437690',
        secondary: '#72A0B5',
        soft: '#A6C2CF',
        highlight: '#CBC6BC',
        accent: '#C25B50',
        shine: '#FFFDF8',
        glowPrimary: '#CBBCA1',
        glowSecondary: '#7EA6B8',
      },
    },
    elements: [
      {
        id: 'chime-pendant',
        role: 'hero',
        anchor: 'top-left',
        x: '6%',
        y: '0%',
        size: { widthRatio: 0.125, minWidth: 88, maxWidth: 150, aspectRatio: 174 / 378 },
        fit: 'contain',
        mobileVisible: true,
        rigMotion: {
          transformOrigin: '50.1% 0%',
          idle: {
            duration: 16400,
            keyframes: [
              { rotate: -2.2 },
              { rotate: 2.6 },
              { rotate: -2.2 },
            ],
          },
          loading: {
            duration: 9400,
            keyframes: [
              { rotate: -4.0 },
              { rotate: 4.5 },
              { rotate: -4.0 },
            ],
          },
        },
        parts: [
          {
            id: 'bell',
            artworkKey: 'bead:chime-bell',
          },
          {
            id: 'tanzaku',
            artworkKey: 'bead:chime-tanzaku',
            transformOrigin: '50.1% 38.1%',
            idle: {
              duration: 13800,
              keyframes: [
                { rotate: 2.8 },
                { rotate: -3.2 },
                { rotate: 2.8 },
              ],
            },
            loading: {
              duration: 8000,
              keyframes: [
                { rotate: 5.0 },
                { rotate: -5.4 },
                { rotate: 5.0 },
              ],
            },
          },
        ],
      },
      {
        id: 'paper-boat',
        role: 'secondary',
        anchor: 'bottom-right',
        x: '5%',
        y: '15%',
        size: { widthRatio: 0.145, minWidth: 102, maxWidth: 168, aspectRatio: 184 / 118 },
        fit: 'contain',
        mobileVisible: true,
        parts: [
          {
            id: 'boat',
            artworkKey: 'bead:paper-boat',
            transformOrigin: '50% 68%',
            idle: {
              duration: 20400,
              keyframes: [
                { translateX: -8, translateY: 2, rotate: -1.6 },
                { translateX: 10, translateY: -3, rotate: 1.8 },
                { translateX: -8, translateY: 2, rotate: -1.6 },
              ],
            },
            loading: {
              duration: 11800,
              keyframes: [
                { translateX: -14, translateY: 4, rotate: -2.8 },
                { translateX: 16, translateY: -5, rotate: 3.0 },
                { translateX: -14, translateY: 4, rotate: -2.8 },
              ],
            },
          },
        ],
      },
      {
        id: 'breeze-petals',
        role: 'secondary',
        anchor: 'bottom-left',
        x: '5%',
        y: '20%',
        size: { widthRatio: 0.135, minWidth: 94, maxWidth: 156, aspectRatio: 170 / 130 },
        fit: 'contain',
        mobileVisible: false,
        parts: [
          {
            id: 'petals',
            artworkKey: 'bead:breeze-petals',
            idle: {
              duration: 19600,
              keyframes: [
                { translateX: -10, translateY: 8, opacity: 0.32 },
                { translateX: 14, translateY: -8, opacity: 0.94 },
                { translateX: -10, translateY: 8, opacity: 0.32 },
              ],
            },
            loading: {
              duration: 11400,
              keyframes: [
                { translateX: -16, translateY: 12, opacity: 0.26 },
                { translateX: 22, translateY: -12, opacity: 1 },
                { translateX: -16, translateY: 12, opacity: 0.26 },
              ],
            },
          },
        ],
      },
    ],
  },
});

const artworkUriCache = new Map<string, string>();

/**
 * Resolve responsive element width & height smoothly for any viewport size.
 */
export function resolveChatAmbientElementDimensions(
  size: ChatAmbientResponsiveSize,
  viewportWidth: number,
  viewportHeight: number,
  mobile: boolean,
): Readonly<{ width: number; height: number }> {
  const safeW = Math.max(320, viewportWidth);
  const safeH = Math.max(360, viewportHeight);
  const mobileScale = mobile ? 0.82 : 1;
  const minW = Math.round(size.minWidth * mobileScale);
  const maxW = Math.round(size.maxWidth * mobileScale);
  let width = Math.max(minW, Math.min(maxW, Math.round(safeW * size.widthRatio)));
  let height = Math.round(width / size.aspectRatio);
  const maxAllowedH = Math.round(safeH * (size.maxHeightRatio ?? 0.56));
  if (height > maxAllowedH) {
    height = maxAllowedH;
    width = Math.round(height * size.aspectRatio);
  }
  return { width, height };
}

function parsePercentOrigin(
  origin: string | undefined,
  width: number,
  height: number,
): readonly [number, number] {
  if (!origin) return [width / 2, height / 2];
  const parts = origin.trim().split(/\s+/);
  if (parts.length !== 2) return [width / 2, height / 2];
  const parseAxis = (raw: string, size: number): number => {
    if (!raw.endsWith('%')) return size / 2;
    const pct = Number.parseFloat(raw);
    return Number.isFinite(pct) ? (pct / 100) * size : size / 2;
  };
  return [parseAxis(parts[0]!, width), parseAxis(parts[1]!, height)];
}

function transformRectByKeyframe(
  rect: Readonly<{ minX: number; maxX: number; minY: number; maxY: number }>,
  kf: ChatAmbientMotionKeyframe,
  ox: number,
  oy: number,
): { minX: number; maxX: number; minY: number; maxY: number } {
  const rad = ((kf.rotate ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = kf.scaleX ?? kf.scale ?? 1;
  const sy = kf.scaleY ?? kf.scale ?? 1;
  const tx = kf.translateX ?? 0;
  const ty = kf.translateY ?? 0;
  const corners = [
    [rect.minX, rect.minY],
    [rect.maxX, rect.minY],
    [rect.minX, rect.maxY],
    [rect.maxX, rect.maxY],
  ] as const;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [x, y] of corners) {
    const dx = (x - ox) * sx;
    const dy = (y - oy) * sy;
    const rx = ox + dx * cos - dy * sin + tx;
    const ry = oy + dx * sin + dy * cos + ty;
    if (rx < minX) minX = rx;
    if (rx > maxX) maxX = rx;
    if (ry < minY) minY = ry;
    if (ry > maxY) maxY = ry;
  }
  return { minX, maxX, minY, maxY };
}

/**
 * Compute symmetric safe bleed padding `(x, y)` around an anchored scene
 * element's `(width, height)` artwork box so Android `ViewGroup` clipping and
 * HWUI alpha-layer bounds never crop any frame of `rigMotion` or child `part`
 * transforms (while keeping the underlying SVG rasterization size unchanged).
 */
export function resolveChatAmbientMotionPadding(
  element: ChatAmbientSceneElement,
  width: number,
  height: number,
): Readonly<{ x: number; y: number }> {
  if (element.anchor === 'fill' || width <= 0 || height <= 0) {
    return { x: 0, y: 0 };
  }
  const baseRect = { minX: 0, maxX: width, minY: 0, maxY: height };
  const rigKeyframes: readonly ChatAmbientMotionKeyframe[] = element.rigMotion
    ? [{}, ...element.rigMotion.idle.keyframes, ...element.rigMotion.loading.keyframes]
    : [{}];
  const [rigOx, rigOy] = parsePercentOrigin(element.rigMotion?.transformOrigin, width, height);

  let maxOverX = 0;
  let maxOverY = 0;

  for (const part of element.parts) {
    const partKeyframes: readonly ChatAmbientMotionKeyframe[] =
      part.idle || part.loading
        ? [{}, ...(part.idle?.keyframes ?? []), ...(part.loading?.keyframes ?? [])]
        : [{}];
    const [partOx, partOy] = parsePercentOrigin(part.transformOrigin, width, height);
    for (const pk of partKeyframes) {
      const afterPart = transformRectByKeyframe(baseRect, pk, partOx, partOy);
      for (const rk of rigKeyframes) {
        const afterRig = transformRectByKeyframe(afterPart, rk, rigOx, rigOy);
        maxOverX = Math.max(maxOverX, -afterRig.minX, afterRig.maxX - width);
        maxOverY = Math.max(maxOverY, -afterRig.minY, afterRig.maxY - height);
      }
    }
  }

  return {
    x: maxOverX > 0 ? Math.ceil(maxOverX + 2) : 0,
    y: maxOverY > 0 ? Math.ceil(maxOverY + 2) : 0,
  };
}

/**
 * Remap a percentage `transformOrigin` authored in the `(width, height)` artwork
 * box into the padded `(width + 2 * padX, height + 2 * padY)` container space so
 * articulated hinges (whale fluke/fin, telescope axle, wind-chime cord, bamboo
 * roots) stay pixel-locked.
 */
export function remapChatAmbientTransformOrigin(
  origin: string | undefined,
  width: number,
  height: number,
  padX: number,
  padY: number,
): string | undefined {
  if (!origin || (padX === 0 && padY === 0)) return origin;
  const parts = origin.trim().split(/\s+/);
  if (parts.length !== 2) return origin;
  const parsePct = (raw: string): number | null => {
    if (!raw.endsWith('%')) return null;
    const value = Number.parseFloat(raw);
    return Number.isFinite(value) ? value / 100 : null;
  };
  const px = parsePct(parts[0]!);
  const py = parsePct(parts[1]!);
  if (px === null || py === null) return origin;
  const totalW = width + padX * 2;
  const totalH = height + padY * 2;
  if (totalW <= 0 || totalH <= 0) return origin;
  const nextX = ((padX + width * px) / totalW) * 100;
  const nextY = ((padY + height * py) / totalH) * 100;
  return `${Number(nextX.toFixed(2))}% ${Number(nextY.toFixed(2))}%`;
}

/**
 * Build raw SVG string for any `bead:<name>`, `light:<name>`, or `glint:<name>` key.
 */
export function buildChatAmbientArtworkSvg(
  sceneId: ChatAmbientBackdropId,
  artworkKey: string,
  dark: boolean,
): string {
  const profile = CHAT_AMBIENT_BACKDROP_PROFILES[sceneId];
  const palette = dark ? profile.palette.dark : profile.palette.light;

  if (artworkKey.startsWith('light:')) {
    return renderSoftLightSvg(artworkKey.slice('light:'.length), palette, dark);
  }
  if (artworkKey.startsWith('glint:')) {
    return renderGlintSvg(artworkKey.slice('glint:'.length), palette, dark);
  }
  const beadName = artworkKey.startsWith('bead:') ? artworkKey.slice('bead:'.length) : artworkKey;
  const spec = BEAD_ARTWORKS[beadName];
  if (!spec) {
    throw new Error(`Unknown chat ambient artwork key: ${artworkKey}`);
  }
  return renderPerlerBeads(spec, palette);
}

/**
 * Build & cache data URI (`data:image/svg+xml,...`) for a scene artwork part.
 */
export function buildChatAmbientArtworkUri(
  sceneId: ChatAmbientBackdropId,
  artworkKey: string,
  dark: boolean,
): string {
  const cacheKey = `${sceneId}:${artworkKey}:${dark ? 'dark' : 'light'}`;
  const cached = artworkUriCache.get(cacheKey);
  if (cached) return cached;
  const uri =
    'data:image/svg+xml,' + encodeURIComponent(buildChatAmbientArtworkSvg(sceneId, artworkKey, dark));
  artworkUriCache.set(cacheKey, uri);
  return uri;
}

export type ChatAmbientModelHint = Readonly<{
  modelID?: string | null;
  providerID?: string | null;
}>;

const BASE_SCENE_WEIGHT = 1;
const RECENCY_DAMPING = 0.35;
const MAX_KEYWORD_BONUS_PER_SCENE = 8;

type SceneBonusMap = Readonly<Partial<Record<ChatAmbientBackdropId, number>>>;

/**
 * Brand-level thematic affinity bonuses (reusing canonical `resolveModelBrand`
 * IDs so aggregated routers like OpenRouter / Magpie match transparently).
 */
const BRAND_AFFINITY_SCORES: Readonly<Record<string, SceneBonusMap>> = Object.freeze({
  deepseek: { 'whale-deep': 10 },
  mistral: { 'wind-chime': 10 },
  kimi: { 'arcane-magic': 9, 'mist-peaks': 2 },
  gemini: { 'arcane-magic': 8, 'desk-figurine': 2 },
  gemma: { 'arcane-magic': 8, 'desk-figurine': 2 },
  geminicli: { 'arcane-magic': 8, 'desk-figurine': 2 },
  claude: { 'bamboo-grove': 7, 'wind-chime': 3 },
  claudecodeinternal: { 'bamboo-grove': 7, 'desk-figurine': 3 },
  glm: { 'bamboo-grove': 7, 'mist-peaks': 3 },
  seed: { 'bamboo-grove': 7, 'desk-figurine': 2 },
  hunyuan: { 'mist-peaks': 9, 'bamboo-grove': 2 },
  hy: { 'mist-peaks': 9, 'bamboo-grove': 2 },
  qwen: { 'mist-peaks': 7, 'arcane-magic': 3 },
  llama: { 'mist-peaks': 8 },
  ernie: { 'mist-peaks': 7, 'bamboo-grove': 3 },
  baichuan: { 'mist-peaks': 7, 'whale-deep': 3, 'bamboo-grove': 2 },
  yuanbao: { 'bamboo-grove': 6, 'mist-peaks': 4 },
  grok: { 'desk-figurine': 9, 'arcane-magic': 3 },
  gpt: { 'desk-figurine': 8 },
  codexinternal: { 'desk-figurine': 8 },
  cursor: { 'desk-figurine': 8 },
  composer: { 'desk-figurine': 8 },
  codebuddy: { 'desk-figurine': 8 },
  doubao: { 'desk-figurine': 7, 'wind-chime': 2 },
  mimo: { 'desk-figurine': 7, 'wind-chime': 2 },
  minimax: { 'desk-figurine': 7, 'wind-chime': 2 },
  longcat: { 'desk-figurine': 7, 'wind-chime': 3 },
});

/**
 * Token-level thematic affinity bonuses parsed solely from the model ID segment
 * (never from provider routing prefixes). Distinguishes sibling variants (e.g.
 * `claude-haiku` vs `claude-sonnet` vs `claude-opus`) and auto-matches unseen models.
 */
const KEYWORD_AFFINITY_SCORES: Readonly<Record<string, SceneBonusMap>> = Object.freeze({
  // whale-deep: ocean / abyss / marine imagery
  deep: { 'whale-deep': 6 },
  ocean: { 'whale-deep': 6 },
  whale: { 'whale-deep': 8 },
  aqua: { 'whale-deep': 6 },
  marine: { 'whale-deep': 6 },
  abyss: { 'whale-deep': 6 },
  orca: { 'whale-deep': 7 },
  dolphin: { 'whale-deep': 7 },
  sonar: { 'whale-deep': 5 },
  nemo: { 'whale-deep': 6 },
  nemotron: { 'whale-deep': 5 },
  sea: { 'whale-deep': 5 },

  // wind-chime: haiku / breeze / light & swift imagery
  haiku: { 'wind-chime': 8 },
  zephyr: { 'wind-chime': 7 },
  breeze: { 'wind-chime': 6 },
  wind: { 'wind-chime': 6 },
  chime: { 'wind-chime': 7 },
  flash: { 'wind-chime': 2 },
  lite: { 'wind-chime': 2 },
  air: { 'wind-chime': 2 },
  mini: { 'wind-chime': 2 },
  swift: { 'wind-chime': 2 },
  fast: { 'wind-chime': 2 },

  // bamboo-grove: poetic / calm / botanical / Eastern restraint
  sonnet: { 'bamboo-grove': 4 },
  zen: { 'bamboo-grove': 6 },
  jade: { 'bamboo-grove': 6 },
  bamboo: { 'bamboo-grove': 8 },
  grove: { 'bamboo-grove': 6 },
  leaf: { 'bamboo-grove': 5 },
  sage: { 'bamboo-grove': 5 },
  forest: { 'bamboo-grove': 5 },
  poem: { 'bamboo-grove': 5 },
  ink: { 'bamboo-grove': 5 },

  // arcane-magic: starlight / lunar / alchemy / grand opus
  opus: { 'arcane-magic': 7, 'mist-peaks': 3 },
  star: { 'arcane-magic': 5 },
  moon: { 'arcane-magic': 6 },
  lunar: { 'arcane-magic': 6 },
  nova: { 'arcane-magic': 5 },
  nebula: { 'arcane-magic': 6 },
  aurora: { 'arcane-magic': 5 },
  magic: { 'arcane-magic': 7 },
  wizard: { 'arcane-magic': 7 },
  spark: { 'arcane-magic': 4 },
  cosmos: { 'arcane-magic': 5 },
  prism: { 'arcane-magic': 5 },
  neon: { 'arcane-magic': 4 },
  helium: { 'arcane-magic': 4 },
  hydrogen: { 'arcane-magic': 4 },
  antigravity: { 'arcane-magic': 4, 'desk-figurine': 3 },

  // mist-peaks: mountain / cloud / horizon / grand scale
  peak: { 'mist-peaks': 6 },
  summit: { 'mist-peaks': 6 },
  alpine: { 'mist-peaks': 6 },
  mountain: { 'mist-peaks': 6 },
  mist: { 'mist-peaks': 6 },
  cloud: { 'mist-peaks': 4 },
  ridge: { 'mist-peaks': 5 },
  horizon: { 'mist-peaks': 5 },
  atlas: { 'mist-peaks': 5 },
  titan: { 'mist-peaks': 4 },
  carbon: { 'mist-peaks': 3, 'desk-figurine': 2 },
  ultra: { 'mist-peaks': 2 },
  max: { 'mist-peaks': 1 },

  // desk-figurine (brass observatory): coding / studio / orbital / precision instrument imagery
  coder: { 'desk-figurine': 4 },
  code: { 'desk-figurine': 4 },
  codex: { 'desk-figurine': 4 },
  dev: { 'desk-figurine': 3 },
  devstral: { 'desk-figurine': 5, 'wind-chime': 4 },
  astro: { 'desk-figurine': 5, 'arcane-magic': 3 },
  orbit: { 'desk-figurine': 5 },
  robot: { 'desk-figurine': 6 },
  bot: { 'desk-figurine': 4 },
  pixel: { 'desk-figurine': 6 },
  studio: { 'desk-figurine': 4 },
  mech: { 'desk-figurine': 5 },
});

function extractModelSemanticTokens(modelID: string | null | undefined): string[] {
  const raw = String(modelID ?? '').trim().toLowerCase();
  if (!raw) return [];
  const lastSlash = raw.lastIndexOf('/');
  const leaf = lastSlash >= 0 && lastSlash < raw.length - 1 ? raw.slice(lastSlash + 1) : raw;
  const parts = leaf
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return Array.from(new Set(parts));
}

/**
 * Compute gentle thematic preference weights across the 6 ambient backdrop scenes
 * for a given model/provider hint. Every scene starts at `BASE_SCENE_WEIGHT` (1),
 * preserving diversity while tilting probabilities toward thematically fitting scenes.
 */
export function scoreChatAmbientBackdrops(
  modelHint?: ChatAmbientModelHint,
): Readonly<Record<ChatAmbientBackdropId, number>> {
  const scores: Record<ChatAmbientBackdropId, number> = {
    'whale-deep': BASE_SCENE_WEIGHT,
    'mist-peaks': BASE_SCENE_WEIGHT,
    'bamboo-grove': BASE_SCENE_WEIGHT,
    'desk-figurine': BASE_SCENE_WEIGHT,
    'arcane-magic': BASE_SCENE_WEIGHT,
    'wind-chime': BASE_SCENE_WEIGHT,
  };
  if (!modelHint) return scores;
  const modelID = modelHint.modelID?.trim() || undefined;
  const providerID = modelHint.providerID?.trim() || undefined;
  if (!modelID && !providerID) return scores;

  const brand = resolveModelBrand(modelID, providerID);
  if (brand) {
    const brandBonus = BRAND_AFFINITY_SCORES[brand];
    if (brandBonus) {
      for (const id of CHAT_AMBIENT_BACKDROP_IDS) {
        const bonus = brandBonus[id];
        if (bonus) scores[id] += bonus;
      }
    }
  }

  const keywordTotals: Partial<Record<ChatAmbientBackdropId, number>> = {};
  for (const token of extractModelSemanticTokens(modelID)) {
    const tokenBonus = KEYWORD_AFFINITY_SCORES[token];
    if (!tokenBonus) continue;
    for (const id of CHAT_AMBIENT_BACKDROP_IDS) {
      const bonus = tokenBonus[id];
      if (bonus) {
        keywordTotals[id] = (keywordTotals[id] ?? 0) + bonus;
      }
    }
  }
  for (const id of CHAT_AMBIENT_BACKDROP_IDS) {
    const total = keywordTotals[id];
    if (total) {
      scores[id] += Math.min(MAX_KEYWORD_BONUS_PER_SCENE, total);
    }
  }

  return scores;
}

/**
 * Decide whether a draft surface should realign its ambient backdrop when the
 * selected model changes. Only switches when the new model has thematic affinity
 * AND the currently displayed scene has zero affinity with that model.
 */
export function shouldRealignChatAmbientBackdropForModel(
  currentScene: ChatAmbientBackdropId,
  modelHint?: ChatAmbientModelHint,
): boolean {
  if (!modelHint) return false;
  const scores = scoreChatAmbientBackdrops(modelHint);
  const hasAffinity = CHAT_AMBIENT_BACKDROP_IDS.some(id => scores[id] > BASE_SCENE_WEIGHT);
  if (!hasAffinity) return false;
  return scores[currentScene] <= BASE_SCENE_WEIGHT;
}

function mixSeedToUnit(seed: number): number {
  let h = Math.floor(seed) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

function pickWeightedBackdropIndex(weights: readonly number[], unit: number): number {
  let total = 0;
  for (let i = 0; i < weights.length; i += 1) {
    total += weights[i]!;
  }
  if (total <= 0) return 0;
  let cursor = Math.min(Math.max(unit, 0), 0.9999999999) * total;
  for (let i = 0; i < weights.length; i += 1) {
    cursor -= weights[i]!;
    if (cursor < 0) return i;
  }
  return weights.length - 1;
}

let lastRandomBackdropIndex = -1;

/**
 * Deterministic 32-bit FNV-1a hash with finalizer avalanche so sequential
 * session IDs distribute evenly across the 6 curated exhibition scenes.
 */
export function chatAmbientBackdropSeedFromKey(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * Pick one of the 6 curated exhibition scenes.
 * - With a deterministic `seed` (derived from `sessionID`), always returns the same scene
 *   (uniform when `modelHint` has no thematic affinity, softly weighted otherwise).
 * - Without a `seed` (new-session draft), picks randomly without immediate repetition when
 *   neutral, or softly weighted with recency damping when `modelHint` carries thematic affinity.
 */
export function pickChatAmbientBackdropId(
  seed?: number,
  modelHint?: ChatAmbientModelHint,
): ChatAmbientBackdropId {
  const count = CHAT_AMBIENT_BACKDROP_IDS.length;
  const scores = modelHint ? scoreChatAmbientBackdrops(modelHint) : undefined;
  const hasAffinity =
    scores !== undefined && CHAT_AMBIENT_BACKDROP_IDS.some(id => scores[id] > BASE_SCENE_WEIGHT);

  if (!hasAffinity) {
    if (typeof seed === 'number' && Number.isFinite(seed)) {
      const normalized = ((Math.floor(seed) % count) + count) % count;
      return CHAT_AMBIENT_BACKDROP_IDS[normalized];
    }
    let index = Math.floor(Math.random() * count);
    if (count > 1 && index === lastRandomBackdropIndex) {
      index = (index + 1 + Math.floor(Math.random() * (count - 1))) % count;
    }
    lastRandomBackdropIndex = index;
    return CHAT_AMBIENT_BACKDROP_IDS[index];
  }

  const weights = CHAT_AMBIENT_BACKDROP_IDS.map(id => scores[id]);
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return CHAT_AMBIENT_BACKDROP_IDS[pickWeightedBackdropIndex(weights, mixSeedToUnit(seed))];
  }

  if (lastRandomBackdropIndex >= 0 && lastRandomBackdropIndex < weights.length) {
    weights[lastRandomBackdropIndex] *= RECENCY_DAMPING;
  }
  const index = pickWeightedBackdropIndex(weights, Math.random());
  lastRandomBackdropIndex = index;
  return CHAT_AMBIENT_BACKDROP_IDS[index];
}

export type ChatAmbientBackdropPresentationInput = Readonly<{
  dark: boolean;
  loading: boolean;
  mobile: boolean;
  variant: 'chat' | 'welcome';
  reducedMotion: boolean;
}>;

export type ChatAmbientBackdropPresentation = Readonly<{
  /** Soft feathered underwater light opacity multiplier (gradient stops peak around ~0.085). */
  lightOpacity: number;
  /** Delicate pinpoint shining caustic / starlight glint opacity. */
  glintOpacity: number;
  /** Understated opacity for the primary Perler-bead sculpture. */
  heroOpacity: number;
  /** Understated opacity for secondary companions / clouds / leaves / ornaments. */
  secondaryOpacity: number;
  /** Smooth transition duration (ms) between idle and loading opacity. */
  opacityTransitionMs: number;
  /** Whether continuous GPU-composited kinetic motion should run. */
  animate: boolean;
}>;

/**
 * Calibrated ultra-refined opacities across dark/light, idle/loading, desktop/mobile,
 * and chat/welcome surfaces. Keeps default idle state whisper-quiet and gently lifts
 * presence during active loading without ever competing with conversation copy.
 */
export function resolveChatAmbientBackdropPresentation(
  input: ChatAmbientBackdropPresentationInput,
): ChatAmbientBackdropPresentation {
  const platformScale = input.mobile ? 0.84 : 1;
  const variantScale = input.variant === 'welcome' ? 0.88 : 1;
  const scale = platformScale * variantScale;

  const baseLight = input.loading ? 0.88 : 0.44;
  const baseGlint = input.loading ? 0.5 : 0.22;

  const baseHero = input.dark
    ? input.loading
      ? 0.22
      : 0.1
    : input.loading
      ? 0.24
      : 0.115;

  const baseSecondary = input.dark
    ? input.loading
      ? 0.17
      : 0.078
    : input.loading
      ? 0.19
      : 0.092;

  return {
    lightOpacity: Math.round(baseLight * scale * 1000) / 1000,
    glintOpacity: Math.round(baseGlint * scale * 1000) / 1000,
    heroOpacity: Math.round(baseHero * scale * 1000) / 1000,
    secondaryOpacity: Math.round(baseSecondary * scale * 1000) / 1000,
    opacityTransitionMs: input.reducedMotion ? 0 : 880,
    animate: !input.reducedMotion,
  };
}
