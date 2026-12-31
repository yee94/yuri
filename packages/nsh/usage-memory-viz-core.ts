import { sourceLinks, type Entry, type GraphEdge, type GraphTerm } from './usage-memory-core';

export type MemoryVizMode = 'graph' | 'planet' | 'cloud';

export type RgbTuple = readonly [number, number, number];

export type VizColorTone = {
  dark: string;
  darkRgb: RgbTuple;
  light: string;
  lightRgb: RgbTuple;
};

const GLOBAL_TONE: VizColorTone = {
  dark: '#60d9ff',
  darkRgb: [96, 217, 255],
  light: '#0284c7',
  lightRgb: [2, 132, 199],
};

const PROJECT_TONES: readonly VizColorTone[] = [
  { dark: '#4ce8c2', darkRgb: [76, 232, 194], light: '#0d9488', lightRgb: [13, 148, 136] },
  { dark: '#a78bfa', darkRgb: [167, 139, 250], light: '#7c3aed', lightRgb: [124, 58, 237] },
  { dark: '#ffb86b', darkRgb: [255, 184, 107], light: '#d97706', lightRgb: [217, 119, 6] },
  { dark: '#5aa9ff', darkRgb: [90, 169, 255], light: '#2563eb', lightRgb: [37, 99, 235] },
  { dark: '#f472b6', darkRgb: [244, 114, 182], light: '#db2777', lightRgb: [219, 39, 119] },
  { dark: '#4ade80', darkRgb: [74, 222, 128], light: '#16a34a', lightRgb: [22, 163, 74] },
];

export type VizHub = {
  id: string;
  scopeId: string;
  label: string;
  isGlobal: boolean;
  count: number;
  tone: VizColorTone;
  nodeIndices: number[];
  radius: number;
  clusterR: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  anchorX: number;
  anchorY: number;
  sx: number;
  sy: number;
  sz: number;
};

export type VizNode = {
  idx: number;
  id: string;
  entry: Entry;
  scopeId: string;
  scopeLabel: string;
  tone: VizColorTone;
  shortTitle: string;
  summaryText: string;
  heat: number;
  radius: number;
  linkCount: number;
  degree: number;
  neighbors: Set<number>;
  edgeTerms: Map<number, string[]>;
  x: number;
  y: number;
  vx: number;
  vy: number;
  sx: number;
  sy: number;
  sz: number;
  alt: number;
};

export type VizEdge = {
  a: number;
  b: number;
  kind: 'session' | 'keyword';
  weight: number;
  terms: string[];
};

export type VizTerm = {
  text: string;
  count: number;
  score: number;
  ids: string[];
  nodeIndices: number[];
  nodeSet: Set<number>;
  topScopes: string[];
  tone: VizColorTone;
};

export type VizModel = {
  nodes: VizNode[];
  hubs: VizHub[];
  hubByScope: Map<string, VizHub>;
  edges: VizEdge[];
  terms: VizTerm[];
};

export type CloudBox = {
  term: VizTerm;
  x: number;
  y: number;
  tw: number;
  th: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  fontSize: number;
  weight: number;
  norm: number;
};

export type ProjectedPoint = {
  x: number;
  y: number;
  z: number;
  scale: number;
};

export type ProjectedNode = {
  node: VizNode;
  base: ProjectedPoint;
  tip: ProjectedPoint;
  x: number;
  y: number;
  z: number;
};

export type ProjectedHub = {
  hub: VizHub;
  x: number;
  y: number;
  z: number;
  scale: number;
};

export type VizHoverInfo =
  | { kind: 'node'; node: VizNode; x: number; y: number }
  | { kind: 'hub'; hub: VizHub; x: number; y: number }
  | { kind: 'word'; word: VizTerm; box: CloudBox; x: number; y: number };

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function hashStr(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

export function rgba(rgb: RgbTuple, alpha: number): string {
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${clamp(alpha, 0, 1).toFixed(3)})`;
}

export function toneColor(tone: VizColorTone, dark: boolean): string {
  return dark ? tone.dark : tone.light;
}

export function toneRgb(tone: VizColorTone, dark: boolean): RgbTuple {
  return dark ? tone.darkRgb : tone.lightRgb;
}

export function entryScopeId(entry: Pick<Entry, 'projectId' | 'scope'>): string {
  const raw = entry.projectId || entry.scope || 'account';
  return raw === 'global' ? 'account' : raw;
}

function shortTitleFromEntry(entry: Entry): string {
  const raw = String(entry.title || entry.preview || entry.body || entry.id || '').trim();
  const firstLine = raw.split(/[\n：:。；;，,]/)[0]?.trim() || raw;
  return firstLine.length > 18 ? `${firstLine.slice(0, 17)}…` : firstLine;
}

function summaryTextFromEntry(entry: Entry): string {
  const raw = String(entry.preview || entry.title || entry.body || '').trim();
  return raw.replace(/\s+/g, ' ');
}

function pickScopeTone(scopeId: string, projectSlot: number): VizColorTone {
  if (scopeId === 'account') return GLOBAL_TONE;
  return PROJECT_TONES[projectSlot % PROJECT_TONES.length]!;
}

/** Build the spatial model shared by Graph, 3D Planet, and Word Cloud views. */
export function buildVizModel(
  items: readonly Entry[],
  rawEdges: readonly GraphEdge[],
  rawTerms: readonly GraphTerm[],
  scopeLabel: (scopeId: string) => string,
): VizModel {
  const hubsMap = new Map<string, VizHub>();
  const nodes: VizNode[] = [];
  const indexById = new Map<string, number>();

  // First pass: collect scopes to assign deterministic palette colors in size order
  const scopeCounts = new Map<string, number>();
  for (const entry of items) {
    const sid = entryScopeId(entry);
    scopeCounts.set(sid, (scopeCounts.get(sid) ?? 0) + 1);
  }
  const orderedProjectScopes = [...scopeCounts.entries()]
    .filter(([sid]) => sid !== 'account')
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const scopeToneMap = new Map<string, VizColorTone>();
  scopeToneMap.set('account', GLOBAL_TONE);
  orderedProjectScopes.forEach(([sid], i) => {
    scopeToneMap.set(sid, pickScopeTone(sid, i));
  });

  const now = Date.now();
  for (let i = 0; i < items.length; i++) {
    const entry = items[i]!;
    const scopeId = entryScopeId(entry);
    const label = scopeLabel(scopeId);
    const tone = scopeToneMap.get(scopeId) ?? GLOBAL_TONE;
    const linkCount = sourceLinks(entry).length;

    let hub = hubsMap.get(scopeId);
    if (!hub) {
      hub = {
        id: `hub:${scopeId}`,
        scopeId,
        label,
        isGlobal: scopeId === 'account',
        count: 0,
        tone,
        nodeIndices: [],
        radius: 10,
        clusterR: 48,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        anchorX: 0,
        anchorY: 0,
        sx: 0,
        sy: 1,
        sz: 0,
      };
      hubsMap.set(scopeId, hub);
    }
    hub.count += 1;
    hub.nodeIndices.push(i);

    indexById.set(entry.id, i);
    nodes.push({
      idx: i,
      id: entry.id,
      entry,
      scopeId,
      scopeLabel: label,
      tone,
      shortTitle: shortTitleFromEntry(entry),
      summaryText: summaryTextFromEntry(entry),
      heat: 0.25,
      radius: 4,
      linkCount,
      degree: 0,
      neighbors: new Set(),
      edgeTerms: new Map(),
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      sx: 0,
      sy: 0,
      sz: 1,
      alt: 1,
    });
  }

  // Build deduplicated edges from authoritative backend edges
  const edges: VizEdge[] = [];
  const seenEdges = new Set<string>();
  for (const e of rawEdges) {
    const aIdx = indexById.get(e.from);
    const bIdx = indexById.get(e.to);
    if (aIdx === undefined || bIdx === undefined || aIdx === bIdx) continue;
    const i1 = aIdx < bIdx ? aIdx : bIdx;
    const i2 = aIdx < bIdx ? bIdx : aIdx;
    const key = `${i1}:${i2}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    const weight = clamp(Number.isFinite(e.weight) ? e.weight : 0.6, 0.25, 1);
    const terms = Array.isArray(e.terms) ? e.terms.filter(Boolean) : [];
    edges.push({ a: i1, b: i2, kind: e.kind === 'session' ? 'session' : 'keyword', weight, terms });
    nodes[i1]!.neighbors.add(i2);
    nodes[i2]!.neighbors.add(i1);
    nodes[i1]!.degree += 1;
    nodes[i2]!.degree += 1;
    if (terms.length > 0) {
      nodes[i1]!.edgeTerms.set(i2, terms);
      nodes[i2]!.edgeTerms.set(i1, terms);
    }
  }

  // Compute node heat, radius, and planet elevation from degree + provenance links + recency
  let maxEnergy = 1;
  const energies = nodes.map(n => {
    const ageDays = n.entry.updatedAt ? Math.max(0, (now - n.entry.updatedAt) / 86_400_000) : 30;
    const recency = 1 / (1 + ageDays / 14);
    const energy = n.degree * 1.6 + n.linkCount * 0.9 + recency * 0.8 + (n.entry.revision > 1 ? 0.5 : 0);
    if (energy > maxEnergy) maxEnergy = energy;
    return energy;
  });
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const heat = clamp(Math.sqrt(energies[i]! / maxEnergy), 0.12, 1);
    n.heat = heat;
    n.radius = 3.2 + heat * 4.4;
    n.alt = 1.0 + heat * 0.13;
  }

  const hubs = [...hubsMap.values()].sort((a, b) => {
    if (a.isGlobal !== b.isGlobal) return a.isGlobal ? -1 : 1;
    return b.count - a.count || a.label.localeCompare(b.label);
  });
  for (const h of hubs) {
    h.radius = clamp(8.5 + Math.sqrt(h.count) * 1.6, 9.5, 20);
  }
  const hubByScope = new Map(hubs.map(h => [h.scopeId, h]));

  // Map authoritative backend terms to node indices & dominant scope color
  const terms: VizTerm[] = [];
  for (const raw of rawTerms) {
    if (!raw?.text) continue;
    const nodeIndices: number[] = [];
    const seen = new Set<number>();
    const scopeFreq = new Map<string, number>();
    const scopeIdFreq = new Map<string, number>();
    for (const id of raw.ids ?? []) {
      const idx = indexById.get(id);
      if (idx === undefined || seen.has(idx)) continue;
      seen.add(idx);
      nodeIndices.push(idx);
      const node = nodes[idx]!;
      scopeFreq.set(node.scopeLabel, (scopeFreq.get(node.scopeLabel) ?? 0) + 1);
      scopeIdFreq.set(node.scopeId, (scopeIdFreq.get(node.scopeId) ?? 0) + 1);
    }
    if (!nodeIndices.length) continue;
    let domScope = 'account';
    let bestScopeCount = -1;
    for (const [sid, c] of scopeIdFreq.entries()) {
      if (c > bestScopeCount) {
        bestScopeCount = c;
        domScope = sid;
      }
    }
    const topScopes = [...scopeFreq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name]) => name);
    const count = Math.max(raw.count || 0, nodeIndices.length);
    const avgHeat = nodeIndices.reduce((acc, idx) => acc + nodes[idx]!.heat, 0) / nodeIndices.length;
    terms.push({
      text: raw.text,
      count,
      score: count * (1 + avgHeat * 0.45),
      ids: nodeIndices.map(idx => nodes[idx]!.id),
      nodeIndices,
      nodeSet: seen,
      topScopes,
      tone: hubByScope.get(domScope)?.tone ?? GLOBAL_TONE,
    });
  }
  terms.sort((a, b) => b.score - a.score || b.count - a.count || a.text.localeCompare(b.text));

  layoutInitialGraph(hubs, nodes);
  layoutSphere(hubs, nodes);

  return { nodes, hubs, hubByScope, edges, terms: terms.slice(0, 72) };
}

export function layoutInitialGraph(hubs: VizHub[], nodes: VizNode[]) {
  const hubCount = hubs.length;
  const golden = Math.PI * (3 - Math.sqrt(5));
  const majorThreshold = Math.max(4, Math.ceil(nodes.length * 0.14));
  const majorHubs = hubs.filter(h => !h.isGlobal && h.count >= majorThreshold);
  const minorHubs = hubs.filter(h => !h.isGlobal && h.count < majorThreshold);

  hubs.forEach((h, i) => {
    h.clusterR = 34 + Math.sqrt(h.count) * 14;
    if (hubCount <= 1 || (i === 0 && h.isGlobal)) {
      h.anchorX = 0;
      h.anchorY = 0;
    } else if (h.count >= majorThreshold) {
      const mIdx = Math.max(0, majorHubs.indexOf(h));
      const mTotal = Math.max(majorHubs.length, 1);
      const angle = (mIdx / mTotal) * Math.PI * 2 - Math.PI * 0.55;
      const dist = 175 + Math.min(h.count, 60) * 1.1;
      h.anchorX = Math.cos(angle) * dist * 1.42;
      h.anchorY = Math.sin(angle) * dist * 0.88;
    } else {
      const sIdx = Math.max(0, minorHubs.indexOf(h));
      const sTotal = Math.max(minorHubs.length, 1);
      const angle = (sIdx / sTotal) * Math.PI * 2 + 0.42;
      const dist = (majorHubs.length > 0 ? 275 : 165) + (sIdx % 2) * 48;
      h.anchorX = Math.cos(angle) * dist * 1.38;
      h.anchorY = Math.sin(angle) * dist * 0.86;
    }
    h.x = h.anchorX;
    h.y = h.anchorY;
  });

  for (const h of hubs) {
    const nCount = h.nodeIndices.length;
    const baseR = h.clusterR;
    h.nodeIndices.forEach((ni, k) => {
      const node = nodes[ni]!;
      const a = k * golden + hashStr(node.id) * 0.45;
      const frac = Math.sqrt((k + 0.6) / Math.max(nCount, 1));
      const r = baseR * (0.34 + frac * 0.78) * (1 - node.heat * 0.16);
      node.x = h.x + Math.cos(a) * r;
      node.y = h.y + Math.sin(a) * r;
      node.vx = 0;
      node.vy = 0;
    });
  }
}

export function layoutSphere(hubs: VizHub[], nodes: VizNode[]) {
  const count = Math.max(hubs.length, 1);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const majorThreshold = Math.max(3, Math.ceil(nodes.length * 0.12));
  const majorHubs = hubs.filter(h => h.count >= majorThreshold);
  const minorHubs = hubs.filter(h => h.count < majorThreshold);

  majorHubs.forEach((h, i) => {
    const total = Math.max(majorHubs.length, 1);
    const lon = (i / total) * Math.PI * 2 + 0.28;
    const lat = i === 0 ? 0.12 : (i % 2 === 1 ? 1 : -1) * (0.28 + ((i >> 1) % 2) * 0.22);
    const cosL = Math.cos(lat);
    h.sx = Math.sin(lon) * cosL;
    h.sy = Math.sin(lat);
    h.sz = Math.cos(lon) * cosL;
  });

  minorHubs.forEach((h, i) => {
    const band = i % 2 === 0 ? 1 : -1;
    const lat = band * (0.4 + ((i * 0.37) % 0.46));
    const lon = i * goldenAngle * 1.45 + 0.85;
    const cosL = Math.cos(lat);
    h.sx = Math.sin(lon) * cosL;
    h.sy = Math.sin(lat);
    h.sz = Math.cos(lon) * cosL;
  });

  if (count === 1 && hubs[0]) {
    hubs[0].sx = 0;
    hubs[0].sy = 0.12;
    hubs[0].sz = 0.992;
  }

  for (const h of hubs) {
    const nx = h.sx;
    const ny = h.sy;
    const nz = h.sz;
    const upX = Math.abs(ny) < 0.9 ? 0 : 1;
    const upY = Math.abs(ny) < 0.9 ? 1 : 0;
    const upZ = 0;
    let ux = upY * nz - upZ * ny;
    let uy = upZ * nx - upX * nz;
    let uz = upX * ny - upY * nx;
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;
    const vx = ny * uz - nz * uy;
    const vy = nz * ux - nx * uz;
    const vz = nx * uy - ny * ux;

    const capMax = clamp(0.2 + Math.sqrt(h.nodeIndices.length) * 0.082, 0.22, 0.78);
    h.nodeIndices.forEach((ni, k) => {
      const node = nodes[ni]!;
      const a = k * goldenAngle + hashStr(node.id) * 0.5;
      const dist = capMax * Math.sqrt((k + 0.5) / Math.max(h.nodeIndices.length, 1));
      const sinD = Math.sin(dist);
      const cosD = Math.cos(dist);
      const cosA = Math.cos(a);
      const sinA = Math.sin(a);
      const px = nx * cosD + (ux * cosA + vx * sinA) * sinD;
      const py = ny * cosD + (uy * cosA + vy * sinA) * sinD;
      const pz = nz * cosD + (uz * cosA + vz * sinA) * sinD;
      const pLen = Math.hypot(px, py, pz) || 1;
      node.sx = px / pLen;
      node.sy = py / pLen;
      node.sz = pz / pLen;
    });
  }
}

export function stepForceGraph(
  model: VizModel,
  alpha: number,
  pinned?: { kind: 'node'; node: VizNode } | { kind: 'hub'; hub: VizHub } | null,
) {
  const { nodes, hubs, hubByScope, edges } = model;
  if (!nodes.length) return;

  // 1. Hub soft anchor & cluster separation
  for (let i = 0; i < hubs.length; i++) {
    const h = hubs[i]!;
    if (pinned?.kind === 'hub' && pinned.hub === h) continue;
    h.vx += (h.anchorX - h.x) * 0.032 * alpha;
    h.vy += (h.anchorY - h.y) * 0.032 * alpha;
    for (let j = i + 1; j < hubs.length; j++) {
      const o = hubs[j]!;
      const dx = o.x - h.x;
      const dy = o.y - h.y;
      const d2 = dx * dx + dy * dy + 1;
      const minDist = (h.clusterR || 54) + (o.clusterR || 54) + 64;
      if (d2 < minDist * minDist) {
        const d = Math.sqrt(d2);
        const f = ((minDist - d) / d) * 0.16 * alpha;
        h.vx -= dx * f;
        h.vy -= dy * f;
        o.vx += dx * f;
        o.vy += dy * f;
      }
    }
    h.vx *= 0.8;
    h.vy *= 0.8;
    h.x += h.vx;
    h.y += h.vy;
  }

  // 2. Spatial grid repulsion among memory nodes
  const cellSize = 48;
  const grid = new Map<number, number[]>();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const cx = Math.floor(n.x / cellSize);
    const cy = Math.floor(n.y / cellSize);
    const key = (cx * 73856093) ^ (cy * 19349663);
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(i);
  }

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const cx = Math.floor(n.x / cellSize);
    const cy = Math.floor(n.y / cellSize);
    for (let gx = cx - 1; gx <= cx + 1; gx++) {
      for (let gy = cy - 1; gy <= cy + 1; gy++) {
        const bucket = grid.get((gx * 73856093) ^ (gy * 19349663));
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi++) {
          const j = bucket[bi]!;
          if (j <= i) continue;
          const o = nodes[j]!;
          let dx = o.x - n.x;
          let dy = o.y - n.y;
          let d2 = dx * dx + dy * dy;
          if (d2 < 0.01) {
            dx = (hashStr(`${n.id}:${j}`) - 0.5) * 2;
            dy = (hashStr(`${o.id}:${i}`) - 0.5) * 2;
            d2 = dx * dx + dy * dy + 0.1;
          }
          const minSep = n.radius + o.radius + 11;
          if (d2 < 2300) {
            const d = Math.sqrt(d2);
            let push = (28 / (d2 + 18)) * alpha;
            if (d < minSep) push += ((minSep - d) / d) * 0.44 * alpha;
            const fx = (dx / d) * push * d;
            const fy = (dy / d) * push * d;
            n.vx -= fx;
            n.vy -= fy;
            o.vx += fx;
            o.vy += fy;
          }
        }
      }
    }
  }

  // 3. Hub attraction
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const hub = hubByScope.get(n.scopeId);
    if (!hub) continue;
    const dx = hub.x - n.x;
    const dy = hub.y - n.y;
    const d = Math.hypot(dx, dy) || 1;
    const targetDist = (hub.clusterR || 48) * (0.86 - n.heat * 0.22);
    const k = d > targetDist ? 0.052 : 0.016;
    const pull = (d - targetDist * 0.58) * k * alpha;
    n.vx += (dx / d) * pull;
    n.vy += (dy / d) * pull;
  }

  // 4. Semantic & same-session spring links
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]!;
    const a = nodes[e.a]!;
    const b = nodes[e.b]!;
    const sameHub = a.scopeId === b.scopeId;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.hypot(dx, dy) || 1;
    const rest = sameHub ? 36 : 112;
    const strength = (sameHub ? 0.022 : 0.0055) * e.weight * alpha;
    const f = (d - rest) * strength;
    const fx = (dx / d) * f;
    const fy = (dy / d) * f;
    a.vx += fx;
    a.vy += fy;
    b.vx -= fx;
    b.vy -= fy;
  }

  // 5. Integrate velocities
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (pinned?.kind === 'node' && pinned.node === n) {
      n.vx = 0;
      n.vy = 0;
      continue;
    }
    n.vx *= 0.8;
    n.vy *= 0.8;
    n.x += clamp(n.vx, -18, 18);
    n.y += clamp(n.vy, -18, 18);
  }
}

export function warmStartForceGraph(model: VizModel, steps = 64) {
  for (let i = 0; i < steps; i++) {
    stepForceGraph(model, Math.max(0.08, 1 - i / (steps + 12)));
  }
}

export function computeFitCamera(model: VizModel, width: number, height: number): { x: number; y: number; zoom: number } {
  if (!model.nodes.length) return { x: 0, y: 0, zoom: 1 };
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of model.nodes) {
    if (n.x < minX) minX = n.x;
    if (n.x > maxX) maxX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.y > maxY) maxY = n.y;
  }
  for (const h of model.hubs) {
    if (h.x < minX) minX = h.x;
    if (h.x > maxX) maxX = h.x;
    if (h.y < minY) minY = h.y;
    if (h.y > maxY) maxY = h.y;
  }
  const spanX = Math.max(210, maxX - minX + 150);
  const spanY = Math.max(160, maxY - minY + 120);
  const padW = Math.max(180, width - 136);
  const padH = Math.max(130, height - 96);
  return {
    x: (minX + maxX) / 2,
    y: (minY + maxY) / 2,
    zoom: clamp(Math.min(padW / spanX, padH / spanY), 0.45, 1.32),
  };
}

export function rotate3D(x: number, y: number, z: number, rx: number, ry: number): [number, number, number] {
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const x1 = x * cy + z * sy;
  const z1 = -x * sy + z * cy;
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const y2 = y * cx - z1 * sx;
  const z2 = y * sx + z1 * cx;
  return [x1, y2, z2];
}

export function projectSpherePoint(
  x: number,
  y: number,
  z: number,
  alt: number,
  cx: number,
  cy: number,
  radius: number,
  rx: number,
  ry: number,
): ProjectedPoint {
  const fov = radius * 3.4;
  const [px, py, pz] = rotate3D(x * alt, y * alt, z * alt, rx, ry);
  const scale = fov / (fov - pz * radius);
  return {
    x: cx + px * radius * scale,
    y: cy - py * radius * scale,
    z: pz,
    scale,
  };
}

/** Archimedean spiral word-cloud packing using a supplied text width measurer. */
export function layoutWordCloud(
  terms: readonly VizTerm[],
  width: number,
  height: number,
  measureWidth: (text: string, fontSize: number, weight: number) => number,
): CloudBox[] {
  if (!terms.length || width < 120 || height < 100) return [];
  const maxScore = terms[0]!.score || 1;
  const minScore = terms[terms.length - 1]!.score || 0;
  const span = Math.max(0.001, maxScore - minScore);
  const compact = width < 520;
  const padX = compact ? 7 : 10;
  const padY = compact ? 4 : 5;
  const safeTop = 44;
  const safeBottom = height - 18;
  const safeLeft = 14;
  const safeRight = width - 14;
  const cx = width / 2;
  const cy = (safeTop + safeBottom) / 2;
  const aspect = clamp((width - 36) / Math.max(150, safeBottom - safeTop), 1.18, 2.45);
  const maxFontDelta = compact ? 18 : 28;
  const baseFont = compact ? 12 : 13;

  const placed: CloudBox[] = [];
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i]!;
    const norm = terms.length === 1 ? 0.85 : Math.pow((term.score - minScore) / span, 0.58);
    const fontSize = Math.round(clamp(baseFont + norm * maxFontDelta, 12, compact ? 32 : 42));
    const weight = norm > 0.62 ? 700 : norm > 0.28 ? 600 : 500;
    const tw = Math.ceil(measureWidth(term.text, fontSize, weight));
    const th = Math.ceil(fontSize * 1.2);

    const startAngle = hashStr(term.text) * Math.PI * 2;
    for (let step = 0; step < 520; step++) {
      const theta = startAngle + step * 0.24;
      const r = step * 0.88;
      const x = cx + Math.cos(theta) * r * aspect;
      const y = cy + Math.sin(theta) * r;
      const x0 = x - tw / 2 - padX;
      const y0 = y - th / 2 - padY;
      const x1 = x + tw / 2 + padX;
      const y1 = y + th / 2 + padY;
      if (x0 < safeLeft || x1 > safeRight || y0 < safeTop || y1 > safeBottom) continue;
      let hit = false;
      for (let p = 0; p < placed.length; p++) {
        const b = placed[p]!;
        if (x0 < b.x1 && x1 > b.x0 && y0 < b.y1 && y1 > b.y0) {
          hit = true;
          break;
        }
      }
      if (!hit) {
        placed.push({ term, x, y, tw, th, x0, y0, x1, y1, fontSize, weight, norm });
        break;
      }
    }
  }
  return placed;
}

/** Filter memory list entries when user clicks a scope cluster or a word-cloud concept. */
export function filterGraphEntries(
  items: readonly Entry[],
  focusScope: string,
  selectedTopic: string,
  terms: readonly GraphTerm[],
): Entry[] {
  if (!focusScope && !selectedTopic) return [...items];
  let topicIdSet: Set<string> | null = null;
  if (selectedTopic) {
    const exact = terms.find(t => t.text === selectedTopic);
    if (exact?.ids?.length) topicIdSet = new Set(exact.ids);
  }
  const lowerTopic = selectedTopic.toLowerCase();
  return items.filter(item => {
    if (focusScope && entryScopeId(item) !== focusScope) return false;
    if (selectedTopic) {
      if (topicIdSet) {
        if (topicIdSet.has(item.id)) return true;
      }
      const hay = `${item.title ?? ''} ${item.preview ?? ''} ${item.body ?? ''}`.toLowerCase();
      return hay.includes(lowerTopic);
    }
    return true;
  });
}
