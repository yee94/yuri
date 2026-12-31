import {
  Canvas,
  cleanup,
  computed,
  effect,
  PanResponder,
  platform,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type CanvasRenderingContext2D,
  type GestureResponderEvent,
  type MouseEvent,
  type PanResponderGestureState,
  type TextStyle,
  type ViewStyle,
  type WheelEvent,
} from 'nsh';
import { Button } from 'nsh/base';
import { colorScheme } from './appearance-colors';
import { DESKTOP_BTN_TRANSITION, DesktopSpinner } from './desktop-motion';
import {
  desktopGlassCardStyle,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassPopoverStyle,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore } from './kit';
import type { Entry, GraphEdge, GraphTerm } from './usage-memory-core';
import {
  buildVizModel,
  clamp,
  computeFitCamera,
  hashStr,
  layoutWordCloud,
  projectSpherePoint,
  rgba,
  stepForceGraph,
  toneColor,
  toneRgb,
  warmStartForceGraph,
  type CloudBox,
  type MemoryVizMode,
  type ProjectedHub,
  type ProjectedNode,
  type VizHoverInfo,
  type VizHub,
  type VizModel,
  type VizNode,
} from './usage-memory-viz-core';

const isAndroid = platform.os === 'android';
const VIZ_MODES: readonly MemoryVizMode[] = ['graph', 'planet', 'cloud'];
const ROW: ViewStyle = { flexDirection: 'row', alignItems: 'center' };
const ROW_BETWEEN: ViewStyle = { ...ROW, justifyContent: 'space-between' };
const CENTER: ViewStyle = { alignItems: 'center', justifyContent: 'center' };
const TABULAR: TextStyle = { fontVariant: ['tabular-nums'] };
const ONE_LINE: TextStyle = { numberOfLines: 1, textOverflow: 'ellipsis' };
const TWO_LINES: TextStyle = { numberOfLines: 2, textOverflow: 'ellipsis' };

const BG_STARS = Array.from({ length: 64 }, (_, i) => ({
  x: hashStr(`star-x:${(i + 1) * 7919}:${i * 31}`),
  y: hashStr(`star-y:${(i + 1) * 104729}:${i * 97}`),
  r: 0.55 + hashStr(`star-r:${(i + 1) * 15485863}`) * 1.05,
  a: 0.08 + hashStr(`star-a:${(i + 1) * 32452843}`) * 0.22,
  phase: hashStr(`star-p:${(i + 1) * 49979687}`) * Math.PI * 2,
}));

const VIZ_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';

const txt = (size: number, color: string, extra?: TextStyle): TextStyle => ({
  fontSize: isAndroid ? Math.max(10, Math.round(size * 0.9 * 2) / 2) : size,
  color,
  ...extra,
});

function vizTheme(dark: boolean) {
  if (dark) {
    return {
      dark: true,
      card: '#1c1c1e',
      cardBd: 'rgba(255, 255, 255, 0.085)',
      l1: '#eef0f6',
      l2: 'rgba(238, 240, 246, 0.62)',
      l3: 'rgba(238, 240, 246, 0.38)',
      sep: 'rgba(255, 255, 255, 0.08)',
      fill: 'rgba(255, 255, 255, 0.06)',
      fill2: 'rgba(255, 255, 255, 0.10)',
      segThumb: 'rgba(255, 255, 255, 0.14)',
      segThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.24)',
      accent: '#3b9eff',
      accentText: '#68b5ff',
      accentBg: 'rgba(59, 158, 255, 0.16)',
      accentRing: 'rgba(59, 158, 255, 0.45)',
      stageBgTop: 'rgba(13, 18, 28, 0.88)',
      stageBgBottom: 'rgba(9, 13, 21, 0.94)',
      reticle: 'rgba(255, 255, 255, 0.036)',
      starRgb: [216, 232, 255] as const,
      hubDisc: 'rgba(18, 22, 30, 0.88)',
      hubDiscDim: 'rgba(18, 22, 30, 0.46)',
      pillBg: 'rgba(16, 20, 28, 0.86)',
      pillBgDim: 'rgba(16, 20, 28, 0.44)',
      pillText: 'rgba(242, 246, 255, 0.94)',
      pillTextDim: 'rgba(200, 210, 224, 0.36)',
      tagBg: 'rgba(16, 20, 28, 0.90)',
      tagText: 'rgba(238, 244, 255, 0.92)',
      sessionRgb: [96, 217, 255] as const,
      specular: 'rgba(255, 255, 255, 0.90)',
      planetCorona0: 'rgba(96, 178, 255, 0.10)',
      planetCorona1: 'rgba(130, 110, 255, 0.045)',
      planetBody0: 'rgba(42, 54, 76, 0.56)',
      planetBody1: 'rgba(18, 23, 33, 0.78)',
      planetBody2: 'rgba(11, 15, 23, 0.90)',
      planetBodyRim: 'rgba(107, 232, 255, 0.24)',
      planetRimStroke: 'rgba(165, 215, 255, 0.18)',
      latFrontEq: 'rgba(160, 215, 255, 0.16)',
      latFront: 'rgba(255, 255, 255, 0.065)',
      latBack: 'rgba(255, 255, 255, 0.018)',
      orbitFront: 'rgba(120, 210, 255, 0.16)',
      orbitBack: 'rgba(120, 210, 255, 0.035)',
      cloudHoverBg: 'rgba(255, 255, 255, 0.08)',
    };
  }
  return {
    dark: false,
    card: '#ffffff',
    cardBd: 'rgba(15, 23, 42, 0.085)',
    l1: '#16181f',
    l2: 'rgba(22, 24, 31, 0.62)',
    l3: 'rgba(22, 24, 31, 0.42)',
    sep: 'rgba(15, 23, 42, 0.075)',
    fill: 'rgba(15, 23, 42, 0.045)',
    fill2: 'rgba(15, 23, 42, 0.08)',
    segThumb: '#ffffff',
    segThumbShadow: '0 1px 3px rgba(0, 0, 0, 0.11)',
    accent: '#1677e5',
    accentText: '#0f63c4',
    accentBg: 'rgba(22, 119, 229, 0.11)',
    accentRing: 'rgba(22, 119, 229, 0.42)',
    stageBgTop: 'rgba(244, 248, 255, 0.90)',
    stageBgBottom: 'rgba(235, 242, 252, 0.96)',
    reticle: 'rgba(15, 23, 42, 0.055)',
    starRgb: [56, 98, 168] as const,
    hubDisc: 'rgba(255, 255, 255, 0.94)',
    hubDiscDim: 'rgba(255, 255, 255, 0.56)',
    pillBg: 'rgba(255, 255, 255, 0.92)',
    pillBgDim: 'rgba(255, 255, 255, 0.54)',
    pillText: 'rgba(20, 26, 38, 0.92)',
    pillTextDim: 'rgba(20, 26, 38, 0.34)',
    tagBg: 'rgba(255, 255, 255, 0.94)',
    tagText: 'rgba(20, 26, 38, 0.92)',
    sessionRgb: [2, 132, 199] as const,
    specular: 'rgba(255, 255, 255, 0.95)',
    planetCorona0: 'rgba(22, 119, 229, 0.08)',
    planetCorona1: 'rgba(124, 58, 237, 0.035)',
    planetBody0: 'rgba(255, 255, 255, 0.92)',
    planetBody1: 'rgba(229, 239, 252, 0.88)',
    planetBody2: 'rgba(206, 223, 247, 0.86)',
    planetBodyRim: 'rgba(22, 119, 229, 0.24)',
    planetRimStroke: 'rgba(22, 119, 229, 0.26)',
    latFrontEq: 'rgba(22, 119, 229, 0.22)',
    latFront: 'rgba(15, 23, 42, 0.095)',
    latBack: 'rgba(15, 23, 42, 0.028)',
    orbitFront: 'rgba(22, 119, 229, 0.22)',
    orbitBack: 'rgba(22, 119, 229, 0.055)',
    cloudHoverBg: 'rgba(15, 23, 42, 0.055)',
  };
}

export function MemoryVizStage(props: {
  desktop: boolean;
  items: () => Entry[];
  edges: () => GraphEdge[];
  terms: () => GraphTerm[];
  loading: () => boolean;
  selectedEntryId: () => string;
  focusScope: () => string;
  selectedTopic: () => string;
  filteredCount: () => number;
  scopeLabel: (scopeId: string) => string;
  onSelectMemory: (entry: Entry) => void;
  onSelectScope: (scopeId: string) => void;
  onSelectTopic: (topic: string) => void;
}) {
  const dark = computed(() => (props.desktop ? desktopPalette().dark : colorScheme() === 'dark'));
  const th = computed(() => vizTheme(dark()));

  const [state, setState] = createStore({
    mode: 'graph' as MemoryVizMode,
    expanded: false,
    spinning: true,
    hoverScope: '',
    tooltip: null as VizHoverInfo | null,
  });

  const frame = signal(0);
  let frameSeq = 0;

  // Build spatial model whenever graph data changes
  const model = computed<VizModel>(() => {
    const built = buildVizModel(props.items(), props.edges(), props.terms(), props.scopeLabel);
    warmStartForceGraph(built, 58);
    return built;
  });

  // Mutable animation & camera state (non-reactive for zero-overhead 60fps canvas draws)
  let stageW = 680;
  let stageH = 336;
  let time = 0;
  let lastFrame = 0;
  let rafId = 0;
  let destroyed = false;

  // Graph camera & physics
  let camX = 0;
  let camY = 0;
  let camZoom = 1;
  let targetCamX = 0;
  let targetCamY = 0;
  let targetCamZoom = 1;
  let simAlpha = 0.24;

  // Planet 3D rotation
  let rotY = 0.34;
  let rotX = 0.16;
  let velY = 0;
  let velX = 0;
  let targetRotY: number | null = null;
  let targetRotX: number | null = null;
  let planetZoom = 1;
  let targetPlanetZoom = 1;
  let projectedNodes: ProjectedNode[] = [];
  let projectedHubs: ProjectedHub[] = [];

  // Word cloud cache
  let cloudBoxes: CloudBox[] = [];
  let cloudKey = '';

  // Pointer & drag state
  let hover: VizHoverInfo | null = null;
  let dragKind: 'pan' | 'node' | 'hub' | 'planet' | null = null;
  let dragNode: VizNode | null = null;
  let dragHub: VizHub | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let prevDx = 0;
  let prevDy = 0;
  let movedDist = 0;
  let dragCamOriginX = 0;
  let dragCamOriginY = 0;
  let dragNodeOriginX = 0;
  let dragNodeOriginY = 0;

  const worldToScreen = (wx: number, wy: number): [number, number] => [
    (wx - camX) * camZoom + stageW / 2,
    (wy - camY) * camZoom + stageH / 2 + 4,
  ];

  const fitGraphCamera = (instant = false) => {
    const cam = computeFitCamera(untracked(model), stageW, stageH);
    targetCamX = cam.x;
    targetCamY = cam.y;
    targetCamZoom = cam.zoom;
    if (instant) {
      camX = cam.x;
      camY = cam.y;
      camZoom = cam.zoom;
    }
  };

  const bumpFrame = () => {
    frame.set(++frameSeq);
  };

  const scheduleAnim = () => {
    if (destroyed || rafId || typeof requestAnimationFrame !== 'function') {
      bumpFrame();
      return;
    }
    lastFrame = 0;
    rafId = requestAnimationFrame(tick);
  };

  const cancelAnim = () => {
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
  };

  function tick(now: number) {
    rafId = 0;
    if (destroyed) return;
    const dt = Math.min(0.05, (now - (lastFrame || now)) / 1000);
    lastFrame = now;
    time += dt;

    const currentMode = untracked(state.mode);
    const currentModel = untracked(model);
    let needMore = false;

    if (currentMode === 'graph') {
      if (simAlpha > 0.004) {
        const pinned =
          dragKind === 'node' && dragNode
            ? ({ kind: 'node', node: dragNode } as const)
            : dragKind === 'hub' && dragHub
              ? ({ kind: 'hub', hub: dragHub } as const)
              : null;
        stepForceGraph(currentModel, simAlpha, pinned);
        simAlpha *= dragKind === 'node' || dragKind === 'hub' ? 0.985 : 0.94;
        needMore = true;
      }
      if (
        Math.abs(camX - targetCamX) > 0.25 ||
        Math.abs(camY - targetCamY) > 0.25 ||
        Math.abs(camZoom - targetCamZoom) > 0.002
      ) {
        camX += (targetCamX - camX) * 0.16;
        camY += (targetCamY - camY) * 0.16;
        camZoom += (targetCamZoom - camZoom) * 0.16;
        needMore = true;
      }
    } else if (currentMode === 'planet') {
      if (targetRotY !== null) {
        let diffY = targetRotY - rotY;
        while (diffY > Math.PI) diffY -= Math.PI * 2;
        while (diffY < -Math.PI) diffY += Math.PI * 2;
        rotY += diffY * 0.12;
        if (Math.abs(diffY) < 0.005) targetRotY = null;
        needMore = true;
      } else if (dragKind !== 'planet') {
        if (Math.abs(velY) > 0.0004 || Math.abs(velX) > 0.0004) {
          rotY += velY;
          rotX = clamp(rotX + velX, -1.22, 1.22);
          velY *= 0.92;
          velX *= 0.92;
          needMore = true;
        } else if (untracked(state.spinning) && currentModel.nodes.length > 0) {
          rotY += dt * 0.17;
          needMore = true;
        }
      }
      if (targetRotX !== null) {
        const diffX = targetRotX - rotX;
        rotX += diffX * 0.12;
        if (Math.abs(diffX) < 0.005) targetRotX = null;
        needMore = true;
      }
      if (Math.abs(planetZoom - targetPlanetZoom) > 0.002) {
        planetZoom += (targetPlanetZoom - planetZoom) * 0.15;
        needMore = true;
      }
    }

    bumpFrame();
    if (needMore && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
  }

  function focusCameraOnScope(scopeId: string) {
    const currentMode = untracked(state.mode);
    const currentModel = untracked(model);
    if (!scopeId) {
      resetView();
      return;
    }
    const hub = currentModel.hubByScope.get(scopeId);
    if (!hub) return;
    if (currentMode === 'graph') {
      targetCamX = hub.x;
      targetCamY = hub.y;
      const spread = 82 + Math.sqrt(hub.count) * 18;
      targetCamZoom = clamp(Math.min(stageW, stageH) / (spread * 2.5), 0.9, 2.2);
    } else if (currentMode === 'planet') {
      targetRotY = -Math.atan2(hub.sx, hub.sz);
      targetRotX = Math.asin(clamp(hub.sy, -0.92, 0.92));
      targetPlanetZoom = 1.14;
      velX = 0;
      velY = 0;
    }
    scheduleAnim();
  }

  function resetView() {
    const currentMode = untracked(state.mode);
    if (currentMode === 'graph') {
      fitGraphCamera(false);
    } else if (currentMode === 'planet') {
      targetRotX = 0.16;
      targetRotY = null;
      targetPlanetZoom = 1;
      velX = 0;
      velY = 0;
    }
    scheduleAnim();
  }

  // Re-fit when data changes
  effect(() => {
    const m = model();
    untracked(() => {
      cloudKey = '';
      simAlpha = m.nodes.length > 0 ? 0.22 : 0;
      fitGraphCamera(true);
      scheduleAnim();
    });
  });

  // React to mode changes
  effect(() => {
    const mode = state.mode();
    untracked(() => {
      hover = null;
      setState('tooltip', null);
      if (mode === 'graph') {
        simAlpha = Math.max(simAlpha, 0.12);
        fitGraphCamera(false);
      }
      scheduleAnim();
    });
  });

  // React to external scope / topic / selected entry / spinning / expanded changes
  effect(() => {
    const scope = props.focusScope();
    untracked(() => {
      if (scope) focusCameraOnScope(scope);
      else resetView();
    });
  });

  effect(() => {
    void props.selectedTopic();
    void props.selectedEntryId();
    void state.hoverScope();
    void state.expanded();
    untracked(() => {
      cloudKey = '';
      scheduleAnim();
    });
  });

  effect(() => {
    const spin = state.spinning();
    untracked(() => {
      if (spin && state.mode() === 'planet') scheduleAnim();
      else bumpFrame();
    });
  });

  cleanup(() => {
    destroyed = true;
    cancelAnim();
  });

  function hitTest(sx: number, sy: number): VizHoverInfo | null {
    const currentMode = untracked(state.mode);
    const currentModel = untracked(model);
    if (currentMode === 'graph') {
      let bestNode: VizHoverInfo | null = null;
      let bestDist = props.desktop ? 15 : 22;
      for (const n of currentModel.nodes) {
        const [nx, ny] = worldToScreen(n.x, n.y);
        const r = n.radius * clamp(Math.pow(camZoom, 0.62), 0.72, 1.85);
        const d = Math.hypot(sx - nx, sy - ny);
        const hitR = Math.max(props.desktop ? 11 : 18, r + 6);
        if (d <= hitR && d < bestDist) {
          bestDist = d;
          bestNode = { kind: 'node', node: n, x: nx, y: ny };
        }
      }
      if (bestNode) return bestNode;
      for (const h of currentModel.hubs) {
        const [hx, hy] = worldToScreen(h.x, h.y);
        const hr = clamp(h.radius * Math.pow(camZoom, 0.45), 7, 19);
        if (Math.hypot(sx - hx, sy - hy) <= hr + (props.desktop ? 10 : 14)) {
          return { kind: 'hub', hub: h, x: hx, y: hy };
        }
      }
      return null;
    }

    if (currentMode === 'planet') {
      let best: VizHoverInfo | null = null;
      let bestScore = Infinity;
      const limit = props.desktop ? 15 : 22;
      for (const p of projectedNodes) {
        if (p.z < -0.18) continue;
        const d = Math.hypot(sx - p.x, sy - p.y);
        if (d <= limit) {
          const score = d - p.z * 4;
          if (score < bestScore) {
            bestScore = score;
            best = { kind: 'node', node: p.node, x: p.x, y: p.y };
          }
        }
      }
      if (best) return best;
      for (const p of projectedHubs) {
        if (p.z < 0.08) continue;
        if (Math.abs(sx - p.x) <= 56 && Math.abs(sy - p.y) <= 16) {
          return { kind: 'hub', hub: p.hub, x: p.x, y: p.y };
        }
      }
      return null;
    }

    if (currentMode === 'cloud') {
      for (const b of cloudBoxes) {
        if (sx >= b.x0 + 2 && sx <= b.x1 - 2 && sy >= b.y0 + 1 && sy <= b.y1 - 1) {
          return { kind: 'word', word: b.term, box: b, x: b.x, y: b.y - b.th / 2 };
        }
      }
      return null;
    }
    return null;
  }

  function updateHover(next: VizHoverInfo | null) {
    const prev = hover;
    const same =
      prev?.kind === next?.kind &&
      ((!prev && !next) ||
        (prev?.kind === 'node' && next?.kind === 'node' && prev.node.id === next.node.id) ||
        (prev?.kind === 'hub' && next?.kind === 'hub' && prev.hub.scopeId === next.hub.scopeId) ||
        (prev?.kind === 'word' && next?.kind === 'word' && prev.word.text === next.word.text));
    hover = next;
    if (!same) {
      setState('tooltip', next);
      bumpFrame();
    }
  }

  function handleMouseMove(e: MouseEvent) {
    if (dragKind) return;
    const sx = e.position.x;
    const sy = e.position.y;
    updateHover(hitTest(sx, sy));
  }

  function handleMouseLeave() {
    if (dragKind) return;
    updateHover(null);
  }

  function handleWheel(e: WheelEvent) {
    const currentMode = untracked(state.mode);
    if (currentMode === 'cloud') return;
    const rawDelta = e.deltaMode === 'lines' ? e.delta.y * 28 : e.delta.y;
    const factor = Math.exp(-rawDelta * 0.0014);
    if (currentMode === 'graph') {
      const mx = e.position.x;
      const my = e.position.y;
      const wx = (mx - stageW / 2) / camZoom + camX;
      const wy = (my - stageH / 2 - 4) / camZoom + camY;
      targetCamZoom = clamp(targetCamZoom * factor, 0.38, 3.6);
      camZoom = targetCamZoom;
      targetCamX = wx - (mx - stageW / 2) / camZoom;
      targetCamY = wy - (my - stageH / 2 - 4) / camZoom;
      camX = targetCamX;
      camY = targetCamY;
      scheduleAnim();
    } else if (currentMode === 'planet') {
      targetPlanetZoom = clamp(targetPlanetZoom * factor, 0.72, 1.78);
      scheduleAnim();
    }
  }

  function handleTap(sx: number, sy: number) {
    const hit = hitTest(sx, sy);
    if (!hit) return;
    if (hit.kind === 'node') {
      props.onSelectMemory(hit.node.entry);
      bumpFrame();
    } else if (hit.kind === 'hub') {
      props.onSelectScope(hit.hub.scopeId);
    } else if (hit.kind === 'word') {
      props.onSelectTopic(hit.word.text);
      bumpFrame();
    }
  }

  const panResponder = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, g) => Math.hypot(g.dx, g.dy) > 3,
    onPanResponderTerminationRequest: () => untracked(state.mode) === 'cloud',
    onPanResponderGrant: (e: GestureResponderEvent) => {
      dragStartX = clamp(e.locationX, 0, stageW);
      dragStartY = clamp(e.locationY, 0, stageH);
      prevDx = 0;
      prevDy = 0;
      movedDist = 0;
      dragNode = null;
      dragHub = null;

      const currentMode = untracked(state.mode);
      if (currentMode === 'graph') {
        const hit = hitTest(dragStartX, dragStartY);
        if (hit?.kind === 'node') {
          dragKind = 'node';
          dragNode = hit.node;
          dragNodeOriginX = hit.node.x;
          dragNodeOriginY = hit.node.y;
          simAlpha = Math.max(simAlpha, 0.32);
        } else if (hit?.kind === 'hub') {
          dragKind = 'hub';
          dragHub = hit.hub;
          dragNodeOriginX = hit.hub.x;
          dragNodeOriginY = hit.hub.y;
          simAlpha = Math.max(simAlpha, 0.32);
        } else {
          dragKind = 'pan';
          dragCamOriginX = camX;
          dragCamOriginY = camY;
        }
        scheduleAnim();
      } else if (currentMode === 'planet') {
        dragKind = 'planet';
        targetRotX = null;
        targetRotY = null;
        velX = 0;
        velY = 0;
        scheduleAnim();
      } else {
        dragKind = null;
      }
    },
    onPanResponderMove: (_e: GestureResponderEvent, g: PanResponderGestureState) => {
      const stepX = g.dx - prevDx;
      const stepY = g.dy - prevDy;
      prevDx = g.dx;
      prevDy = g.dy;
      movedDist += Math.hypot(stepX, stepY);

      if (dragKind === 'pan') {
        camX = dragCamOriginX - g.dx / camZoom;
        camY = dragCamOriginY - g.dy / camZoom;
        targetCamX = camX;
        targetCamY = camY;
        bumpFrame();
      } else if (dragKind === 'node' && dragNode) {
        dragNode.x = dragNodeOriginX + g.dx / camZoom;
        dragNode.y = dragNodeOriginY + g.dy / camZoom;
        dragNode.vx = 0;
        dragNode.vy = 0;
        simAlpha = Math.max(simAlpha, 0.2);
        scheduleAnim();
      } else if (dragKind === 'hub' && dragHub) {
        dragHub.x = dragNodeOriginX + g.dx / camZoom;
        dragHub.y = dragNodeOriginY + g.dy / camZoom;
        dragHub.anchorX = dragHub.x;
        dragHub.anchorY = dragHub.y;
        simAlpha = Math.max(simAlpha, 0.22);
        scheduleAnim();
      } else if (dragKind === 'planet') {
        const dyRot = stepX * 0.0082;
        const dxRot = stepY * 0.0082;
        rotY += dyRot;
        rotX = clamp(rotX + dxRot, -1.22, 1.22);
        velY = dyRot * 0.52;
        velX = dxRot * 0.52;
        scheduleAnim();
      }
    },
    onPanResponderRelease: (_e: GestureResponderEvent, g: PanResponderGestureState) => {
      const wasTap = movedDist < 7;
      const tapX = clamp(dragStartX + g.dx, 0, stageW);
      const tapY = clamp(dragStartY + g.dy, 0, stageH);
      dragKind = null;
      dragNode = null;
      dragHub = null;
      if (wasTap) {
        handleTap(tapX, tapY);
      } else if (untracked(state.mode) === 'planet') {
        scheduleAnim();
      }
    },
    onPanResponderTerminate: () => {
      dragKind = null;
      dragNode = null;
      dragHub = null;
    },
  });

  // =========================================================================
  // CANVAS 2D RENDERER (Graph / 3D Planet / Word Cloud)
  // =========================================================================
  function getTopicNodeSet(currentModel: VizModel, topic: string): Set<number> | null {
    if (!topic) return null;
    const found = currentModel.terms.find(term => term.text === topic);
    if (found) return found.nodeSet;
    const lower = topic.toLowerCase();
    const set = new Set<number>();
    for (const n of currentModel.nodes) {
      if (n.summaryText.toLowerCase().includes(lower) || n.shortTitle.toLowerCase().includes(lower)) {
        set.add(n.idx);
      }
    }
    return set;
  }

  function drawStageBackground(cx: CanvasRenderingContext2D, w: number, h: number, palette: ReturnType<typeof vizTheme>) {
    const bg = cx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, palette.stageBgTop);
    bg.addColorStop(1, palette.stageBgBottom);
    cx.fillStyle = bg;
    cx.fillRect(0, 0, w, h);

    // Ambient celestial dust
    for (let i = 0; i < BG_STARS.length; i++) {
      const s = BG_STARS[i]!;
      const twinkle = 0.72 + 0.28 * Math.sin(time * 0.9 + s.phase);
      const starAlpha = palette.dark ? s.a * twinkle : s.a * 0.45 * twinkle;
      cx.fillStyle = rgba(palette.starRgb, starAlpha);
      cx.beginPath();
      cx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
      cx.fill();
    }
  }

  function drawGraph(
    cx: CanvasRenderingContext2D,
    w: number,
    h: number,
    currentModel: VizModel,
    palette: ReturnType<typeof vizTheme>,
    activeScope: string,
    selectedTopic: string,
    selectedId: string,
  ) {
    const { nodes, hubs, hubByScope, edges } = currentModel;

    // Subtle celestial reticle
    cx.save();
    const [ox, oy] = worldToScreen(0, 0);
    cx.strokeStyle = palette.reticle;
    cx.lineWidth = 1;
    for (const r of [120, 245, 390]) {
      cx.beginPath();
      cx.arc(ox, oy, r * camZoom, 0, Math.PI * 2);
      cx.stroke();
    }
    cx.beginPath();
    cx.moveTo(ox - 460 * camZoom, oy);
    cx.lineTo(ox + 460 * camZoom, oy);
    cx.moveTo(ox, oy - 460 * camZoom);
    cx.lineTo(ox, oy + 460 * camZoom);
    cx.stroke();
    cx.restore();

    if (!nodes.length) return;

    const topicSet = getTopicNodeSet(currentModel, selectedTopic);
    const hoveredNode = hover?.kind === 'node' ? hover.node : null;
    const selectedNode = selectedId ? nodes.find(n => n.id === selectedId) ?? null : null;
    const focusNode = hoveredNode ?? selectedNode;
    const hoveredHub = hover?.kind === 'hub' ? hover.hub : null;
    const effectiveScope = hoveredHub?.scopeId || activeScope;
    const hasFocus = Boolean(focusNode || effectiveScope || topicSet);

    const isNodeLit = (n: VizNode) => {
      if (hoveredNode) return n.idx === hoveredNode.idx || hoveredNode.neighbors.has(n.idx);
      if (effectiveScope) return n.scopeId === effectiveScope;
      if (topicSet) return topicSet.has(n.idx);
      if (selectedNode) return n.idx === selectedNode.idx || selectedNode.neighbors.has(n.idx);
      return true;
    };

    // 1. Cluster nebulae
    for (const hub of hubs) {
      if (hub.count < 2) continue;
      const [hx, hy] = worldToScreen(hub.x, hub.y);
      const nr = (44 + Math.sqrt(hub.count) * 14) * camZoom;
      if (hx + nr < 0 || hx - nr > w || hy + nr < 0 || hy - nr > h) continue;
      const lit = !hasFocus || effectiveScope === hub.scopeId || (focusNode && focusNode.scopeId === hub.scopeId);
      const rgb = toneRgb(hub.tone, palette.dark);
      const grad = cx.createRadialGradient(hx, hy, 2, hx, hy, nr);
      grad.addColorStop(0, rgba(rgb, lit ? (palette.dark ? 0.1 : 0.08) : 0.02));
      grad.addColorStop(0.55, rgba(rgb, lit ? 0.03 : 0.006));
      grad.addColorStop(1, rgba(rgb, 0));
      cx.fillStyle = grad;
      cx.beginPath();
      cx.arc(hx, hy, nr, 0, Math.PI * 2);
      cx.fill();
    }

    // 2. Hub-to-memory delicate filaments
    cx.lineWidth = 0.85;
    for (const n of nodes) {
      const hub = hubByScope.get(n.scopeId);
      if (!hub) continue;
      const lit = isNodeLit(n) && (!hoveredNode || n.idx === hoveredNode.idx);
      if (hasFocus && !lit) continue;
      const [hx, hy] = worldToScreen(hub.x, hub.y);
      const [nx, ny] = worldToScreen(n.x, n.y);
      const rgb = toneRgb(n.tone, palette.dark);
      cx.strokeStyle = rgba(
        rgb,
        focusNode?.idx === n.idx ? 0.42 : effectiveScope ? 0.2 : palette.dark ? 0.085 : 0.12,
      );
      cx.beginPath();
      cx.moveTo(hx, hy);
      cx.lineTo(nx, ny);
      cx.stroke();
    }

    // Shared non-overlapping rect registry for edge tags, hubs, and memory titles
    const labelRects: Array<[number, number, number, number]> = [];
    const canPlaceRect = (x0: number, y0: number, x1: number, y1: number) => {
      for (let i = 0; i < labelRects.length; i++) {
        const b = labelRects[i]!;
        if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false;
      }
      labelRects.push([x0, y0, x1, y1]);
      return true;
    };

    // 3. Semantic & same-session curved cross-edges
    const pendingEdgeTags: Array<{ lx: number; ly: number; tag: string; rgb: readonly [number, number, number] }> = [];
    for (const e of edges) {
      const a = nodes[e.a]!;
      const b = nodes[e.b]!;
      const focusedEdge = focusNode
        ? e.a === focusNode.idx || e.b === focusNode.idx
        : effectiveScope
          ? a.scopeId === effectiveScope || b.scopeId === effectiveScope
          : topicSet
            ? topicSet.has(e.a) && topicSet.has(e.b)
            : false;
      if (hasFocus && !focusedEdge) continue;

      const [ax, ay] = worldToScreen(a.x, a.y);
      const [bx, by] = worldToScreen(b.x, b.y);
      const mx = (ax + bx) / 2;
      const my = (ay + by) / 2;
      const dx = bx - ax;
      const dy = by - ay;
      const curve = a.scopeId === b.scopeId ? 0.12 : 0.18;
      const cpx = mx - dy * curve;
      const cpy = my + dx * curve;

      const rgb = e.kind === 'session' ? palette.sessionRgb : toneRgb(a.tone, palette.dark);
      cx.lineWidth = focusedEdge ? (e.kind === 'session' ? 1.6 : 1.3) : a.scopeId === b.scopeId ? 0.75 : 0.95;
      cx.strokeStyle = rgba(
        rgb,
        focusedEdge ? 0.72 : a.scopeId === b.scopeId ? (palette.dark ? 0.13 : 0.18) : palette.dark ? 0.2 : 0.24,
      );
      cx.beginPath();
      cx.moveTo(ax, ay);
      cx.quadraticCurveTo(cpx, cpy, bx, by);
      cx.stroke();

      // Defer shared concept pills until after hub labels claim placement priority
      if (focusNode && focusedEdge) {
        const tag = e.kind === 'session' ? t('insights.memory.viz.sessionLink') : e.terms[0];
        if (tag) {
          pendingEdgeTags.push({
            lx: 0.25 * ax + 0.5 * cpx + 0.25 * bx,
            ly: 0.25 * ay + 0.5 * cpy + 0.25 * by,
            tag,
            rgb,
          });
        }
      }
    }

    // 4. Memory star nodes
    for (const n of nodes) {
      const [sx, sy] = worldToScreen(n.x, n.y);
      const r = n.radius * clamp(Math.pow(camZoom, 0.62), 0.72, 1.85);
      if (sx + r * 3 < 0 || sx - r * 3 > w || sy + r * 3 < 0 || sy - r * 3 > h) continue;
      const lit = isNodeLit(n);
      const isSelf = hoveredNode?.idx === n.idx || selectedNode?.idx === n.idx;
      const rgb = toneRgb(n.tone, palette.dark);
      const alpha = isSelf ? 1 : lit ? 0.58 + n.heat * 0.42 : palette.dark ? 0.14 : 0.18;

      if ((lit && n.heat >= 0.48) || isSelf) {
        const glowR = r * (isSelf ? 3.8 : 2.5 + n.heat * 0.7);
        const grad = cx.createRadialGradient(sx, sy, r * 0.2, sx, sy, glowR);
        grad.addColorStop(0, rgba(rgb, isSelf ? 0.42 : 0.2 * n.heat));
        grad.addColorStop(1, rgba(rgb, 0));
        cx.fillStyle = grad;
        cx.beginPath();
        cx.arc(sx, sy, glowR, 0, Math.PI * 2);
        cx.fill();
      }

      cx.fillStyle = rgba(rgb, alpha);
      cx.beginPath();
      cx.arc(sx, sy, isSelf ? r * 1.24 : r, 0, Math.PI * 2);
      cx.fill();

      if (lit && (n.heat > 0.36 || isSelf)) {
        cx.fillStyle = palette.specular;
        cx.beginPath();
        cx.arc(sx, sy, Math.max(1.2, r * 0.34), 0, Math.PI * 2);
        cx.fill();
      }

      if (isSelf || (lit && n.degree >= 2)) {
        cx.strokeStyle = rgba(rgb, isSelf ? 0.88 : 0.36);
        cx.lineWidth = isSelf ? 1.5 : 0.9;
        cx.beginPath();
        cx.arc(sx, sy, (isSelf ? r * 1.24 : r) + 3.2, 0, Math.PI * 2);
        cx.stroke();
      }
    }

    // 5. Scope Hub anchors & non-overlapping labels
    for (const hub of hubs) {
      const [hx, hy] = worldToScreen(hub.x, hub.y);
      if (hx < -80 || hx > w + 80 || hy < -60 || hy > h + 60) continue;
      const lit = !hasFocus || effectiveScope === hub.scopeId || (focusNode && focusNode.scopeId === hub.scopeId);
      const hr = clamp(hub.radius * Math.pow(camZoom, 0.45), 7, 18);
      const rgb = toneRgb(hub.tone, palette.dark);

      cx.strokeStyle = rgba(rgb, lit ? 0.45 : 0.14);
      cx.lineWidth = hoveredHub?.scopeId === hub.scopeId || effectiveScope === hub.scopeId ? 1.8 : 1.1;
      cx.beginPath();
      cx.arc(hx, hy, hr + 3.5, 0, Math.PI * 2);
      cx.stroke();

      cx.fillStyle = lit ? palette.hubDisc : palette.hubDiscDim;
      cx.beginPath();
      cx.arc(hx, hy, hr, 0, Math.PI * 2);
      cx.fill();
      cx.strokeStyle = rgba(rgb, lit ? 0.78 : 0.2);
      cx.lineWidth = 1.25;
      cx.stroke();

      cx.fillStyle = rgba(rgb, lit ? 0.96 : 0.3);
      cx.beginPath();
      cx.arc(hx, hy, Math.max(2.4, hr * 0.28), 0, Math.PI * 2);
      cx.fill();

      if (lit || hub.count >= 2 || camZoom > 1.05) {
        const text = `${hub.label} · ${hub.count}`;
        cx.font = `600 11px ${VIZ_FONT_FAMILY}`;
        const tw = cx.measureText(text).width + 14;
        const th = 20;
        const lx = hx - tw / 2;
        const ly = hy - hr - th - 6;
        if (canPlaceRect(lx - 2, ly - 2, lx + tw + 2, ly + th + 2) || hoveredHub?.scopeId === hub.scopeId) {
          cx.fillStyle = lit ? palette.pillBg : palette.pillBgDim;
          cx.strokeStyle = rgba(rgb, lit ? 0.38 : 0.14);
          cx.lineWidth = 0.9;
          cx.beginPath();
          cx.roundRect(lx, ly, tw, th, 10);
          cx.fill();
          cx.stroke();
          cx.fillStyle = lit ? palette.pillText : palette.pillTextDim;
          cx.textAlign = 'center';
          cx.textBaseline = 'middle';
          cx.fillText(text, hx, ly + th / 2 + 0.5);
        }
      }
    }

    // 5.5 Deferred shared concept pills on focused node's direct links
    if (pendingEdgeTags.length > 0) {
      cx.font = `500 10px ${VIZ_FONT_FAMILY}`;
      cx.textAlign = 'center';
      cx.textBaseline = 'middle';
      for (const item of pendingEdgeTags) {
        const tw = cx.measureText(item.tag).width + 10;
        if (!canPlaceRect(item.lx - tw / 2 - 2, item.ly - 10, item.lx + tw / 2 + 2, item.ly + 10)) continue;
        cx.fillStyle = palette.tagBg;
        cx.strokeStyle = rgba(item.rgb, 0.45);
        cx.lineWidth = 0.85;
        cx.beginPath();
        cx.roundRect(item.lx - tw / 2, item.ly - 8.5, tw, 17, 8.5);
        cx.fill();
        cx.stroke();
        cx.fillStyle = palette.tagText;
        cx.fillText(item.tag, item.lx, item.ly + 0.5);
      }
    }

    // 6. Progressive memory short labels
    const labelCandidates = [...nodes]
      .filter(
        n =>
          isNodeLit(n) &&
          (focusNode
            ? n.idx === focusNode.idx || focusNode.neighbors.has(n.idx)
            : camZoom > 1.22 || nodes.length <= 18),
      )
      .sort(
        (a, b) =>
          (b.idx === focusNode?.idx ? 999 : 0) - (a.idx === focusNode?.idx ? 999 : 0) ||
          b.degree - a.degree ||
          b.heat - a.heat,
      )
      .slice(0, camZoom > 1.22 ? 28 : 10);

    cx.font = `500 10.5px ${VIZ_FONT_FAMILY}`;
    cx.textAlign = 'left';
    cx.textBaseline = 'middle';
    for (const n of labelCandidates) {
      const [sx, sy] = worldToScreen(n.x, n.y);
      if (sx < 10 || sx > w - 48 || sy < 20 || sy > h - 20) continue;
      const r = n.radius * clamp(Math.pow(camZoom, 0.62), 0.72, 1.85);
      const label = n.shortTitle;
      const tw = cx.measureText(label).width;
      const x0 = sx + r + 7;
      const y0 = sy - 9;
      if (x0 + tw + 10 > w - 8) continue;
      if (!canPlaceRect(x0 - 4, y0 - 2, x0 + tw + 10, y0 + 20)) continue;
      cx.fillStyle = palette.pillBg;
      cx.strokeStyle = rgba(toneRgb(n.tone, palette.dark), focusNode?.idx === n.idx ? 0.45 : 0.16);
      cx.lineWidth = 0.75;
      cx.beginPath();
      cx.roundRect(x0 - 5, y0, tw + 10, 18, 6);
      cx.fill();
      cx.stroke();
      cx.fillStyle = palette.pillText;
      cx.fillText(label, x0, sy + 0.5);
    }
  }

  function drawPlanet(
    cx: CanvasRenderingContext2D,
    w: number,
    h: number,
    currentModel: VizModel,
    palette: ReturnType<typeof vizTheme>,
    activeScope: string,
    selectedTopic: string,
    selectedId: string,
  ) {
    const { nodes, hubs, edges } = currentModel;
    const centerX = w / 2;
    const centerY = h / 2 + 2;
    const R = Math.min(w, h) * 0.36 * planetZoom;

    const project = (x: number, y: number, z: number, alt = 1) =>
      projectSpherePoint(x, y, z, alt, centerX, centerY, R, rotX, rotY);

    // 1. Atmospheric corona
    const corona = cx.createRadialGradient(centerX, centerY, R * 0.76, centerX, centerY, R * 1.34);
    corona.addColorStop(0, palette.planetCorona0);
    corona.addColorStop(0.55, palette.planetCorona1);
    corona.addColorStop(1, 'rgba(0,0,0,0)');
    cx.fillStyle = corona;
    cx.beginPath();
    cx.arc(centerX, centerY, R * 1.34, 0, Math.PI * 2);
    cx.fill();

    // 2. Sphere body
    const sphereGrad = cx.createRadialGradient(centerX - R * 0.34, centerY - R * 0.34, R * 0.08, centerX, centerY, R);
    sphereGrad.addColorStop(0, palette.planetBody0);
    sphereGrad.addColorStop(0.58, palette.planetBody1);
    sphereGrad.addColorStop(0.92, palette.planetBody2);
    sphereGrad.addColorStop(1, palette.planetBodyRim);
    cx.fillStyle = sphereGrad;
    cx.beginPath();
    cx.arc(centerX, centerY, R, 0, Math.PI * 2);
    cx.fill();

    cx.strokeStyle = palette.planetRimStroke;
    cx.lineWidth = 1.2;
    cx.beginPath();
    cx.arc(centerX, centerY, R, 0, Math.PI * 2);
    cx.stroke();

    // 3. Graticule clipped to sphere
    const drawCurve3D = (
      pts: Array<{ x: number; y: number; z: number }>,
      strokeFront: string,
      strokeBack: string,
      lw = 0.7,
    ) => {
      cx.lineWidth = lw;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        cx.strokeStyle = (a.z + b.z) * 0.5 >= 0 ? strokeFront : strokeBack;
        cx.beginPath();
        cx.moveTo(a.x, a.y);
        cx.lineTo(b.x, b.y);
        cx.stroke();
      }
    };

    cx.save();
    cx.beginPath();
    cx.arc(centerX, centerY, R, 0, Math.PI * 2);
    cx.clip();

    for (const latDeg of [-60, -30, 0, 30, 60]) {
      const lat = (latDeg * Math.PI) / 180;
      const cosL = Math.cos(lat);
      const sinL = Math.sin(lat);
      const pts = [];
      for (let s = 0; s <= 44; s++) {
        const lon = (s / 44) * Math.PI * 2;
        pts.push(project(Math.cos(lon) * cosL, sinL, Math.sin(lon) * cosL, 1));
      }
      const isEq = latDeg === 0;
      drawCurve3D(pts, isEq ? palette.latFrontEq : palette.latFront, palette.latBack, isEq ? 1 : 0.65);
    }
    for (let mIdx = 0; mIdx < 8; mIdx++) {
      const lon = (mIdx / 8) * Math.PI;
      const pts = [];
      for (let s = 0; s <= 32; s++) {
        const lat = (s / 32) * Math.PI * 2;
        pts.push(project(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon), 1));
      }
      drawCurve3D(pts, palette.latFront, palette.latBack, 0.65);
    }
    cx.restore();

    // Tilted celestial orbital ring
    const ringPts = [];
    for (let s = 0; s <= 56; s++) {
      const a = (s / 56) * Math.PI * 2;
      ringPts.push(project(Math.cos(a) * 1.24, Math.sin(a) * 0.32, Math.sin(a) * 1.24, 1));
    }
    drawCurve3D(ringPts, palette.orbitFront, palette.orbitBack, 0.9);

    if (!nodes.length) {
      projectedNodes = [];
      projectedHubs = [];
      return;
    }

    const topicSet = getTopicNodeSet(currentModel, selectedTopic);
    const hoveredNode = hover?.kind === 'node' ? hover.node : null;
    const selectedNode = selectedId ? nodes.find(n => n.id === selectedId) ?? null : null;
    const focusNode = hoveredNode ?? selectedNode;
    const hoveredHub = hover?.kind === 'hub' ? hover.hub : null;
    const effectiveScope = hoveredHub?.scopeId || activeScope;
    const hasFocus = Boolean(focusNode || effectiveScope || topicSet);

    const isNodeLit = (n: VizNode) => {
      if (hoveredNode) return n.idx === hoveredNode.idx || hoveredNode.neighbors.has(n.idx);
      if (effectiveScope) return n.scopeId === effectiveScope;
      if (topicSet) return topicSet.has(n.idx);
      if (selectedNode) return n.idx === selectedNode.idx || selectedNode.neighbors.has(n.idx);
      return true;
    };

    projectedNodes = nodes.map(n => {
      const base = project(n.sx, n.sy, n.sz, 1.0);
      const tip = project(n.sx, n.sy, n.sz, n.alt);
      return { node: n, base, tip, x: tip.x, y: tip.y, z: tip.z };
    });

    projectedHubs = hubs.map(hub => {
      const p = project(hub.sx, hub.sy, hub.sz, 1.05);
      return { hub, ...p };
    });

    // 4. Great-circle elevated 3D arcs
    for (const e of edges) {
      const pa = projectedNodes[e.a]!;
      const pb = projectedNodes[e.b]!;
      const focusedEdge = focusNode
        ? e.a === focusNode.idx || e.b === focusNode.idx
        : effectiveScope
          ? pa.node.scopeId === effectiveScope || pb.node.scopeId === effectiveScope
          : topicSet
            ? topicSet.has(e.a) && topicSet.has(e.b)
            : false;
      if (hasFocus && !focusedEdge) continue;
      if (!focusedEdge && pa.z < -0.15 && pb.z < -0.15) continue;

      const mx = (pa.node.sx + pb.node.sx) * 0.5;
      const my = (pa.node.sy + pb.node.sy) * 0.5;
      const mz = (pa.node.sz + pb.node.sz) * 0.5;
      const mLen = Math.hypot(mx, my, mz) || 1;
      const arcAlt = 1.15 + (1 - clamp(mLen, 0, 1)) * 0.24;
      const mid = project(mx / mLen, my / mLen, mz / mLen, arcAlt);

      const depthAlpha = clamp((Math.max(pa.z, pb.z) + 0.5) / 1.5, 0.1, 1);
      const rgb = e.kind === 'session' ? palette.sessionRgb : toneRgb(pa.node.tone, palette.dark);
      cx.strokeStyle = rgba(rgb, focusedEdge ? 0.78 * depthAlpha : 0.24 * depthAlpha);
      cx.lineWidth = focusedEdge ? 1.55 : 0.9;
      cx.beginPath();
      cx.moveTo(pa.x, pa.y);
      cx.quadraticCurveTo(mid.x, mid.y, pb.x, pb.y);
      cx.stroke();
    }

    // 5. Back-to-front star beacons
    const sorted = [...projectedNodes].sort((a, b) => a.z - b.z);
    for (const p of sorted) {
      const n = p.node;
      const lit = isNodeLit(n);
      const isSelf = hoveredNode?.idx === n.idx || selectedNode?.idx === n.idx;
      const frontFactor = clamp((p.z + 0.65) / 1.65, 0.16, 1);
      const r = clamp(n.radius * 0.8 * p.tip.scale * (0.65 + 0.45 * frontFactor), 2, 10.5);
      const rgb = toneRgb(n.tone, palette.dark);
      const alpha = isSelf ? 1 : lit ? 0.2 + frontFactor * (0.44 + n.heat * 0.36) : 0.08 * frontFactor;

      if (p.z > -0.05 && n.alt > 1.03 && (lit || isSelf)) {
        cx.strokeStyle = rgba(rgb, isSelf ? 0.85 : 0.4 * frontFactor);
        cx.lineWidth = isSelf ? 1.5 : 0.95;
        cx.beginPath();
        cx.moveTo(p.base.x, p.base.y);
        cx.lineTo(p.x, p.y);
        cx.stroke();
      }

      if ((p.z > 0 && lit && n.heat >= 0.45) || isSelf) {
        const gr = r * (isSelf ? 4.0 : 2.6);
        const g = cx.createRadialGradient(p.x, p.y, r * 0.2, p.x, p.y, gr);
        g.addColorStop(0, rgba(rgb, isSelf ? 0.48 : 0.26 * frontFactor * n.heat));
        g.addColorStop(1, rgba(rgb, 0));
        cx.fillStyle = g;
        cx.beginPath();
        cx.arc(p.x, p.y, gr, 0, Math.PI * 2);
        cx.fill();
      }

      cx.fillStyle = rgba(rgb, alpha);
      cx.beginPath();
      cx.arc(p.x, p.y, isSelf ? r * 1.28 : r, 0, Math.PI * 2);
      cx.fill();

      if (p.z > 0.12 && lit && (n.heat > 0.36 || isSelf)) {
        cx.fillStyle = palette.specular;
        cx.beginPath();
        cx.arc(p.x, p.y, Math.max(1.1, r * 0.35), 0, Math.PI * 2);
        cx.fill();
      }
    }

    // 6. Front-hemisphere continent pills
    const labelRects: Array<[number, number, number, number]> = [];
    const canPlace = (x0: number, y0: number, x1: number, y1: number) => {
      for (const b of labelRects) {
        if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false;
      }
      labelRects.push([x0, y0, x1, y1]);
      return true;
    };

    const frontHubs = [...projectedHubs].filter(p => p.z > 0.06).sort((a, b) => b.z - a.z);
    cx.font = `600 11px ${VIZ_FONT_FAMILY}`;
    cx.textAlign = 'center';
    cx.textBaseline = 'middle';
    for (const p of frontHubs) {
      const hub = p.hub;
      const lit = !hasFocus || effectiveScope === hub.scopeId;
      const fade = clamp((p.z - 0.06) / 0.52, 0.24, 1) * (lit ? 1 : 0.34);
      const text = `${hub.label} · ${hub.count}`;
      const tw = cx.measureText(text).width + 14;
      const th = 20;
      const lx = p.x - tw / 2;
      const ly = p.y - th / 2;
      if (!canPlace(lx - 2, ly - 2, lx + tw + 2, ly + th + 2) && effectiveScope !== hub.scopeId) continue;
      const rgb = toneRgb(hub.tone, palette.dark);
      cx.save();
      cx.globalAlpha = fade;
      cx.fillStyle = palette.pillBg;
      cx.strokeStyle = rgba(rgb, 0.45);
      cx.lineWidth = 0.9;
      cx.beginPath();
      cx.roundRect(lx, ly, tw, th, 10);
      cx.fill();
      cx.stroke();
      cx.fillStyle = palette.pillText;
      cx.fillText(text, p.x, p.y + 0.5);
      cx.restore();
    }
  }

  function drawCloud(
    cx: CanvasRenderingContext2D,
    w: number,
    h: number,
    currentModel: VizModel,
    palette: ReturnType<typeof vizTheme>,
    selectedTopic: string,
  ) {
    const key = `${Math.round(w)}x${Math.round(h)}:${currentModel.terms.length}:${currentModel.terms[0]?.text ?? ''}`;
    if (cloudKey !== key) {
      cloudKey = key;
      cloudBoxes = layoutWordCloud(currentModel.terms, w, h, (text, fontSize, weight) => {
        cx.font = `${weight} ${fontSize}px ${VIZ_FONT_FAMILY}`;
        return cx.measureText(text).width;
      });
    }
    if (!cloudBoxes.length) return;

    const hoveredWord = hover?.kind === 'word' ? hover.word : null;
    const activeTerm = hoveredWord?.text || selectedTopic || '';
    const focusBox = activeTerm ? cloudBoxes.find(b => b.term.text === activeTerm) ?? null : null;

    // Co-occurrence filaments between overlapping concepts
    if (focusBox) {
      const focusSet = focusBox.term.nodeSet;
      const focusRgb = toneRgb(focusBox.term.tone, palette.dark);
      for (const b of cloudBoxes) {
        if (b === focusBox) continue;
        let overlap = 0;
        for (const idx of b.term.nodeSet) if (focusSet.has(idx)) overlap++;
        if (overlap < 1) continue;
        cx.strokeStyle = rgba(focusRgb, clamp(0.16 + overlap * 0.09, 0.16, 0.5));
        cx.lineWidth = clamp(0.85 + overlap * 0.28, 0.85, 2.2);
        cx.beginPath();
        cx.moveTo(focusBox.x, focusBox.y);
        cx.quadraticCurveTo((focusBox.x + b.x) / 2, (focusBox.y + b.y) / 2 - 14, b.x, b.y);
        cx.stroke();
      }
    }

    for (const b of cloudBoxes) {
      const term = b.term;
      const isHovered = hoveredWord?.text === term.text;
      const isSelected = selectedTopic === term.text;
      let isRelated = false;
      if (focusBox && b !== focusBox) {
        for (const idx of term.nodeSet) {
          if (focusBox.term.nodeSet.has(idx)) {
            isRelated = true;
            break;
          }
        }
      }
      const dimmed = Boolean(focusBox && !isHovered && !isSelected && !isRelated);
      const rgb = toneRgb(term.tone, palette.dark);

      if (isHovered || isSelected) {
        const px = 10;
        const py = 4;
        cx.fillStyle = isSelected ? rgba(rgb, palette.dark ? 0.18 : 0.13) : palette.cloudHoverBg;
        cx.strokeStyle = rgba(rgb, isSelected ? 0.65 : 0.42);
        cx.lineWidth = 1.1;
        cx.beginPath();
        cx.roundRect(b.x - b.tw / 2 - px, b.y - b.th / 2 - py, b.tw + px * 2, b.th + py * 2, (b.th + py * 2) / 2);
        cx.fill();
        cx.stroke();
      }

      if (!dimmed && (b.norm > 0.58 || isHovered || isSelected)) {
        const gr = Math.max(b.tw * 0.52, b.fontSize * 1.3);
        const grad = cx.createRadialGradient(b.x, b.y, 2, b.x, b.y, gr);
        grad.addColorStop(0, rgba(rgb, isHovered || isSelected ? 0.2 : palette.dark ? 0.09 : 0.06));
        grad.addColorStop(1, rgba(rgb, 0));
        cx.fillStyle = grad;
        cx.beginPath();
        cx.arc(b.x, b.y, gr, 0, Math.PI * 2);
        cx.fill();
      }

      cx.save();
      cx.translate(b.x, b.y);
      if (isHovered) cx.scale(1.06, 1.06);
      cx.font = `${b.weight} ${b.fontSize}px ${VIZ_FONT_FAMILY}`;
      cx.textAlign = 'center';
      cx.textBaseline = 'middle';
      const alpha = isHovered || isSelected ? 1 : dimmed ? 0.24 : 0.64 + b.norm * 0.36;
      cx.fillStyle = rgba(rgb, alpha);
      cx.fillText(term.text, 0, 1);
      cx.restore();
    }
  }

  const canvasHeight = computed(() =>
    props.desktop ? (state.expanded() ? 512 : 328) : state.expanded() ? 396 : 260,
  );

  const stageSurface = (): ViewStyle =>
    props.desktop
      ? { ...desktopGlassCardStyle(22), overflow: 'hidden' }
      : {
          backgroundColor: th().card,
          borderWidth: 0.5,
          borderColor: th().cardBd,
          borderRadius: 22,
          overflow: 'hidden',
          ...(isAndroid ? {} : { borderCurve: 'continuous' as const }),
        };

  const modeLabel = (mode: MemoryVizMode) =>
    mode === 'graph'
      ? t('insights.memory.viz.graph')
      : mode === 'planet'
        ? t('insights.memory.viz.planet')
        : t('insights.memory.viz.cloud');

  const modeIcon = (mode: MemoryVizMode): Parameters<typeof Icon>[0]['name'] =>
    mode === 'graph' ? 'node-tree' : mode === 'planet' ? 'earth' : 'cloud';

  const topHubs = computed(() => model().hubs.slice(0, 12));
  const topTerms = computed(() => model().terms.slice(0, 14));
  const emptyCanvas = computed(() => {
    const m = model();
    if (props.loading() && !m.nodes.length) return false;
    return state.mode() === 'cloud' ? m.terms.length === 0 : m.nodes.length === 0;
  });

  return (
    <View testID="memory-viz-stage" style={stageSurface()}>
      {/* Top HUD Bar */}
      <View
        style={{
          ...ROW_BETWEEN,
          gap: 8,
          paddingHorizontal: props.desktop ? 14 : 12,
          paddingVertical: props.desktop ? 10 : 9,
          borderBottomWidth: 0.5,
          borderBottomColor: props.desktop ? desktopGlassDividerColor() : th().sep,
        }}
      >
        {/* Mode Switcher: Knowledge Graph / 3D Planet / Word Cloud */}
        <View
          role="tablist"
          accessibilityLabel={t('insights.memory.viz.graph')}
          style={
            props.desktop
              ? { ...desktopGlassSegmentTrackStyle(999), padding: 2.5, gap: 2 }
              : {
                  ...ROW,
                  padding: 2.5,
                  borderRadius: 11,
                  backgroundColor: th().fill2,
                  gap: 1,
                }
          }
        >
          <Each of={VIZ_MODES} key={mode => mode}>
            {mode => {
              const active = computed(() => state.mode() === mode());
              return (
                <Button
                  testID={`memory-viz-mode-${mode()}`}
                  role="tab"
                  accessibilityState={{ selected: active() }}
                  style={
                    props.desktop
                      ? {
                          height: 25,
                          paddingHorizontal: 10,
                          borderRadius: 999,
                          ...(active()
                            ? desktopGlassSegmentThumbStyle(999)
                            : { backgroundColor: 'transparent', borderWidth: 0.5, borderColor: 'transparent' }),
                          ...ROW,
                          gap: 5,
                          ...CENTER,
                          ...DESKTOP_BTN_TRANSITION,
                        }
                      : {
                          height: 27,
                          paddingHorizontal: 9,
                          borderRadius: 8.5,
                          backgroundColor: active() ? th().segThumb : 'transparent',
                          ...(isAndroid || !active() ? {} : { boxShadow: th().segThumbShadow }),
                          ...ROW,
                          gap: 4,
                          ...CENTER,
                        }
                  }
                  hoverStyle={props.desktop && !active() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
                  onPress={() => setState('mode', mode())}
                >
                  <Icon name={modeIcon(mode())} size={12} color={active() ? th().l1 : th().l2} />
                  <Text style={txt(props.desktop ? 11.5 : 11.5, active() ? th().l1 : th().l2, { fontWeight: active() ? '600' : '500' })}>
                    {modeLabel(mode())}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        {/* Right Telemetry + Tools */}
        <View style={{ ...ROW, gap: 6 }}>
          <If when={props.desktop}>
            <Text style={txt(11.5, th().l3, { ...TABULAR, marginRight: 4 })}>
              {`${t('insights.memory.viz.nodes', { count: model().nodes.length })} · ${
                state.mode() === 'cloud'
                  ? t('insights.memory.viz.terms', { count: model().terms.length })
                  : t('insights.memory.viz.links', { count: model().edges.length })
              }`}
            </Text>
          </If>

          <If when={state.mode() === 'planet'}>
            <Button
              testID="memory-viz-spin"
              accessibilityLabel={t(state.spinning() ? 'insights.memory.viz.pauseSpin' : 'insights.memory.viz.resumeSpin')}
              style={
                props.desktop
                  ? desktopIconButtonStyle('ghost', 'sm')
                  : { width: 28, height: 28, borderRadius: 9, backgroundColor: th().fill, ...CENTER }
              }
              hoverStyle={props.desktop ? desktopIconButtonHoverStyle('ghost') : undefined}
              onPress={() => setState('spinning', prev => !prev)}
            >
              <Icon name={state.spinning() ? 'pause' : 'play'} size={13} color={th().l2} />
            </Button>
          </If>

          <If when={state.mode() !== 'cloud'}>
            <Button
              testID="memory-viz-reset"
              accessibilityLabel={t('insights.memory.viz.resetView')}
              style={
                props.desktop
                  ? desktopIconButtonStyle('ghost', 'sm')
                  : { width: 28, height: 28, borderRadius: 9, backgroundColor: th().fill, ...CENTER }
              }
              hoverStyle={props.desktop ? desktopIconButtonHoverStyle('ghost') : undefined}
              onPress={() => {
                if (props.focusScope()) props.onSelectScope('');
                resetView();
              }}
            >
              <Icon name="restart" size={13} color={th().l2} />
            </Button>
          </If>

          <Button
            testID="memory-viz-expand"
            accessibilityLabel={t(state.expanded() ? 'insights.memory.viz.collapse' : 'insights.memory.viz.expand')}
            style={
              props.desktop
                ? desktopIconButtonStyle('ghost', 'sm')
                : { width: 28, height: 28, borderRadius: 9, backgroundColor: th().fill, ...CENTER }
            }
            hoverStyle={props.desktop ? desktopIconButtonHoverStyle('ghost') : undefined}
            onPress={() => setState('expanded', prev => !prev)}
          >
            <Icon name={state.expanded() ? 'collapse-diagonal' : 'expand-diagonal'} size={13} color={th().l2} />
          </Button>
        </View>
      </View>

      {/* Interactive Canvas Viewport */}
      <View
        testID="memory-viz-canvas-wrap"
        style={{
          height: canvasHeight(),
          position: 'relative',
          overflow: 'hidden',
        }}
        onLayout={e => {
          const w = e.bounds.size.width;
          const h = e.bounds.size.height;
          if (w > 0 && h > 0 && (Math.abs(w - stageW) > 1 || Math.abs(h - stageH) > 1)) {
            stageW = w;
            stageH = h;
            cloudKey = '';
            if (untracked(state.mode) === 'graph') fitGraphCamera(true);
            bumpFrame();
          }
        }}
        onMouseMove={props.desktop ? handleMouseMove : undefined}
        onMouseLeave={props.desktop ? handleMouseLeave : undefined}
        onWheel={props.desktop ? handleWheel : undefined}
        {...panResponder.panHandlers}
      >
        <Canvas
          testID="memory-viz-canvas"
          style={{ width: '100%', height: '100%' }}
          draw={(cx, size) => {
            if (destroyed) return;
            void frame();
            const currentModel = model();
            const currentMode = state.mode();
            const palette = th();
            const activeScope = state.hoverScope() || props.focusScope();
            const selectedTopic = props.selectedTopic();
            const selectedId = props.selectedEntryId();

            const w = size.width;
            const h = size.height;
            if (w <= 0 || h <= 0) return;
            if (Math.abs(w - stageW) > 1 || Math.abs(h - stageH) > 1) {
              stageW = w;
              stageH = h;
              cloudKey = '';
              if (currentMode === 'graph') {
                const cam = computeFitCamera(currentModel, w, h);
                camX = cam.x;
                camY = cam.y;
                camZoom = cam.zoom;
                targetCamX = cam.x;
                targetCamY = cam.y;
                targetCamZoom = cam.zoom;
              }
            }

            cx.clearRect(0, 0, w, h);
            drawStageBackground(cx, w, h, palette);

            if (currentMode === 'graph') {
              drawGraph(cx, w, h, currentModel, palette, activeScope, selectedTopic, selectedId);
            } else if (currentMode === 'planet') {
              drawPlanet(cx, w, h, currentModel, palette, activeScope, selectedTopic, selectedId);
            } else {
              drawCloud(cx, w, h, currentModel, palette, selectedTopic);
            }
          }}
        />

        {/* Loading Overlay */}
        <If when={props.loading() && !model().nodes.length}>
          <View
            style={{
              position: 'absolute',
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              ...CENTER,
              pointerEvents: 'none',
            }}
          >
            <DesktopSpinner name="loader-4" size={18} color={th().l3} />
          </View>
        </If>

        {/* Empty State Overlay */}
        <If when={emptyCanvas()}>
          <View
            style={{
              position: 'absolute',
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              ...CENTER,
              paddingHorizontal: 24,
              pointerEvents: 'none',
            }}
          >
            <Text style={txt(13, th().l3, { textAlign: 'center' })}>{t('insights.memory.empty')}</Text>
          </View>
        </If>

        {/* Active Concept Topic Pill */}
        <If when={Boolean(props.selectedTopic())}>
          <View
            testID="memory-viz-active-topic"
            style={{
              position: 'absolute',
              top: 10,
              left: 12,
              ...ROW,
              gap: 6,
              paddingLeft: 11,
              paddingRight: 7,
              height: 28,
              borderRadius: 999,
              backgroundColor: th().pillBg,
              borderWidth: 0.5,
              borderColor: th().accentRing,
            }}
          >
            <Text style={txt(11.5, th().accentText, { fontWeight: '600' })}>
              {t('insights.memory.viz.focusTopic', { topic: props.selectedTopic() })}
            </Text>
            <Text style={txt(11, th().l2, { ...TABULAR })}>{String(props.filteredCount())}</Text>
            <Button
              testID="memory-viz-topic-clear"
              accessibilityLabel={t('usageInsights.filters.reset')}
              style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: th().fill, ...CENTER }}
              onPress={() => props.onSelectTopic('')}
            >
              <Icon name="close" size={11} color={th().l2} />
            </Button>
          </View>
        </If>

        {/* Desktop Floating Hover Tooltip */}
        <If when={props.desktop && state.tooltip() !== null}>
          {() => {
            const tip = state.tooltip()!;
            const tipW = 248;
            const left = clamp(tip.x + 14, 10, Math.max(10, stageW - tipW - 10));
            const top = clamp(tip.y - 12, 10, Math.max(10, stageH - 110));
            return (
              <View
                style={{
                  position: 'absolute',
                  left,
                  top,
                  width: tipW,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  ...desktopGlassPopoverStyle(13),
                  gap: 5,
                  pointerEvents: 'none',
                }}
              >
                <If when={tip.kind === 'node'}>
                  {() => {
                    const node = (tip as Extract<VizHoverInfo, { kind: 'node' }>).node;
                    const c = toneColor(node.tone, dark());
                    return (
                      <>
                        <View style={{ ...ROW_BETWEEN, gap: 6 }}>
                          <View style={{ ...ROW, gap: 5, flex: 1, minWidth: 0 }}>
                            <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: c }} />
                            <Text style={txt(11, c, { fontWeight: '600', ...ONE_LINE })}>{node.scopeLabel}</Text>
                          </View>
                          <If when={node.degree > 0}>
                            <Text style={txt(10.5, th().l3, { ...TABULAR })}>
                              {t('insights.memory.viz.links', { count: node.degree })}
                            </Text>
                          </If>
                        </View>
                        <Text style={txt(12, th().l1, { lineHeight: 17, fontWeight: '500', ...TWO_LINES })}>
                          {node.summaryText || node.shortTitle}
                        </Text>
                        <Text style={txt(10.5, th().accentText, { fontWeight: '500' })}>
                          {t('insights.memory.viz.openDetail')}
                        </Text>
                      </>
                    );
                  }}
                </If>
                <If when={tip.kind === 'hub'}>
                  {() => {
                    const hub = (tip as Extract<VizHoverInfo, { kind: 'hub' }>).hub;
                    const c = toneColor(hub.tone, dark());
                    return (
                      <>
                        <View style={{ ...ROW_BETWEEN, gap: 6 }}>
                          <View style={{ ...ROW, gap: 5, flex: 1, minWidth: 0 }}>
                            <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: c }} />
                            <Text style={txt(12, th().l1, { fontWeight: '600', ...ONE_LINE })}>{hub.label}</Text>
                          </View>
                          <Text style={txt(11, th().l2, { ...TABULAR })}>
                            {t('insights.memory.viz.nodes', { count: hub.count })}
                          </Text>
                        </View>
                        <Text style={txt(10.5, th().accentText, { fontWeight: '500' })}>
                          {t('insights.memory.viz.focusScope')}
                        </Text>
                      </>
                    );
                  }}
                </If>
                <If when={tip.kind === 'word'}>
                  {() => {
                    const word = (tip as Extract<VizHoverInfo, { kind: 'word' }>).word;
                    const c = toneColor(word.tone, dark());
                    return (
                      <>
                        <View style={{ ...ROW_BETWEEN, gap: 6 }}>
                          <Text style={txt(12.5, c, { fontWeight: '700', flex: 1, ...ONE_LINE })}>{word.text}</Text>
                          <Text style={txt(11, th().l2, { ...TABULAR })}>
                            {t('insights.memory.viz.nodes', { count: word.count })}
                          </Text>
                        </View>
                        <If when={word.topScopes.length > 0}>
                          <Text style={txt(11, th().l3, { ...ONE_LINE })}>{word.topScopes.join(' · ')}</Text>
                        </If>
                        <Text style={txt(10.5, th().accentText, { fontWeight: '500' })}>
                          {t('insights.memory.viz.filterTopic')}
                        </Text>
                      </>
                    );
                  }}
                </If>
              </View>
            );
          }}
        </If>
      </View>

      {/* Bottom Focus Rail: Scope clusters for Graph/Planet, Top concepts for Word Cloud */}
      <If when={model().nodes.length > 0}>
        <View
          style={{
            ...ROW_BETWEEN,
            gap: 8,
            paddingHorizontal: props.desktop ? 14 : 12,
            paddingVertical: props.desktop ? 9 : 8,
            borderTopWidth: 0.5,
            borderTopColor: props.desktop ? desktopGlassDividerColor() : th().sep,
          }}
        >
          <If
            when={state.mode() === 'cloud' && topTerms().length > 0}
            else={
              <Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false} style={{ flex: 1 }}>
                <View style={{ ...ROW, gap: 6 }}>
                  <Button
                    testID="memory-viz-scope-all"
                    accessibilityState={{ selected: !props.focusScope() }}
                    style={{
                      height: props.desktop ? 25 : 27,
                      paddingHorizontal: 10,
                      borderRadius: 999,
                      borderWidth: 0.5,
                      borderColor: !props.focusScope() ? th().accentRing : th().sep,
                      backgroundColor: !props.focusScope() ? th().accentBg : th().fill,
                      ...ROW,
                      gap: 5,
                      ...CENTER,
                      ...(props.desktop ? DESKTOP_BTN_TRANSITION : {}),
                    }}
                    onMouseEnter={props.desktop ? () => setState('hoverScope', '') : undefined}
                    onPress={() => {
                      props.onSelectScope('');
                      resetView();
                    }}
                  >
                    <Text
                      style={txt(11.5, !props.focusScope() ? th().accentText : th().l2, {
                        fontWeight: !props.focusScope() ? '600' : '500',
                      })}
                    >
                      {t('insights.memory.all')}
                    </Text>
                    <Text style={txt(11, !props.focusScope() ? th().accentText : th().l3, { ...TABULAR })}>
                      {String(model().nodes.length)}
                    </Text>
                  </Button>

                  <Each of={topHubs()} key={hub => hub.scopeId}>
                    {hub => {
                      const selected = computed(() => props.focusScope() === hub().scopeId);
                      const dotColor = computed(() => toneColor(hub().tone, dark()));
                      return (
                        <Button
                          testID={`memory-viz-scope-${hub().scopeId}`}
                          accessibilityState={{ selected: selected() }}
                          style={{
                            height: props.desktop ? 25 : 27,
                            paddingHorizontal: 10,
                            borderRadius: 999,
                            borderWidth: 0.5,
                            borderColor: selected() ? th().accentRing : th().sep,
                            backgroundColor: selected() ? th().accentBg : th().fill,
                            ...ROW,
                            gap: 5,
                            ...CENTER,
                            ...(props.desktop ? DESKTOP_BTN_TRANSITION : {}),
                          }}
                          onMouseEnter={props.desktop ? () => setState('hoverScope', hub().scopeId) : undefined}
                          onMouseLeave={props.desktop ? () => setState('hoverScope', '') : undefined}
                          onPress={() => props.onSelectScope(hub().scopeId)}
                        >
                          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor() }} />
                          <Text
                            style={txt(11.5, selected() ? th().accentText : th().l1, {
                              fontWeight: selected() ? '600' : '500',
                              maxWidth: 132,
                              ...ONE_LINE,
                            })}
                          >
                            {hub().label}
                          </Text>
                          <Text style={txt(11, selected() ? th().accentText : th().l3, { ...TABULAR })}>
                            {String(hub().count)}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </Scroll>
            }
          >
            <Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false} style={{ flex: 1 }}>
              <View style={{ ...ROW, gap: 6 }}>
                <Button
                  testID="memory-viz-term-all"
                  accessibilityState={{ selected: !props.selectedTopic() }}
                  style={{
                    height: props.desktop ? 25 : 27,
                    paddingHorizontal: 10,
                    borderRadius: 999,
                    borderWidth: 0.5,
                    borderColor: !props.selectedTopic() ? th().accentRing : th().sep,
                    backgroundColor: !props.selectedTopic() ? th().accentBg : th().fill,
                    ...ROW,
                    gap: 5,
                    ...CENTER,
                    ...(props.desktop ? DESKTOP_BTN_TRANSITION : {}),
                  }}
                  onPress={() => props.onSelectTopic('')}
                >
                  <Text
                    style={txt(11.5, !props.selectedTopic() ? th().accentText : th().l2, {
                      fontWeight: !props.selectedTopic() ? '600' : '500',
                    })}
                  >
                    {t('insights.memory.all')}
                  </Text>
                  <Text style={txt(11, !props.selectedTopic() ? th().accentText : th().l3, { ...TABULAR })}>
                    {String(model().terms.length)}
                  </Text>
                </Button>

                <Each of={topTerms()} key={term => term.text}>
                  {(term, index) => {
                    const selected = computed(() => props.selectedTopic() === term().text);
                    const dotColor = computed(() => toneColor(term().tone, dark()));
                    return (
                      <Button
                        testID={`memory-viz-term-${index()}`}
                        accessibilityState={{ selected: selected() }}
                        style={{
                          height: props.desktop ? 25 : 27,
                          paddingHorizontal: 10,
                          borderRadius: 999,
                          borderWidth: 0.5,
                          borderColor: selected() ? th().accentRing : th().sep,
                          backgroundColor: selected() ? th().accentBg : th().fill,
                          ...ROW,
                          gap: 5,
                          ...CENTER,
                          ...(props.desktop ? DESKTOP_BTN_TRANSITION : {}),
                        }}
                        onPress={() => props.onSelectTopic(term().text)}
                      >
                        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor() }} />
                        <Text
                          style={txt(11.5, selected() ? th().accentText : th().l1, {
                            fontWeight: selected() ? '600' : '500',
                            maxWidth: 132,
                            ...ONE_LINE,
                          })}
                        >
                          {term().text}
                        </Text>
                        <Text style={txt(11, selected() ? th().accentText : th().l3, { ...TABULAR })}>
                          {String(term().count)}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </If>

          <If when={!props.desktop}>
            <Text style={txt(11, th().l3, { ...TABULAR, flexShrink: 0 })}>
              {state.mode() === 'cloud'
                ? t('insights.memory.viz.terms', { count: model().terms.length })
                : t('insights.memory.viz.links', { count: model().edges.length })}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}
