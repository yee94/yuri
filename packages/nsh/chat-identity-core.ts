import { getAgentColor } from '../ui/src/lib/agentColors';
import { resolveAgentAvatarColors } from '../ui/src/lib/agentAvatarPalette';
import { nativeAgentAvatarTemplates, nativeAgentPlateMarker } from './agent-avatar-templates';
import { agentAvatarDataUri } from './agent-avatar-runtime.generated.js';

export function nativeAgentPalette(name: string | undefined, tokens: Readonly<Record<string, string>>) {
  return resolveAgentAvatarColors(getAgentColor(name).var, key => tokens[key] ?? '');
}

// Four known seeds keep their prebuilt fast path; arbitrary identities use the shared bounded SVG cache.
const artwork = new Map<string, { color: string; svg: string; uri: string }>();
const safeSeed = /^[a-z0-9._-]{1,48}$/;

function normalizeHex6(background: string): string | undefined {
  if (background.trim() !== background || !/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(background)) return undefined;
  const digits = background.slice(1).toLowerCase();
  if (digits.length <= 4) return `#${digits.slice(0, 3).replace(/./g, char => char + char)}`;
  return `#${digits.slice(0, 6)}`;
}

function hashSeed(seed: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function builtInArtwork(seed: string, background: string): { color: string; svg: string; uri: string } | undefined {
  const digits = background.slice(1).toLowerCase();
  const color = '#' + (digits.length < 5 ? [...digits].map(char => char + char).join('') : digits);
  const previous = artwork.get(seed);
  if (previous?.color === color) return previous;
  const template = nativeAgentAvatarTemplates[seed as keyof typeof nativeAgentAvatarTemplates];
  const svg = template.replace(nativeAgentPlateMarker, color);
  const entry = { color, svg, uri: `data:image/svg+xml,${encodeURIComponent(svg)}` };
  artwork.set(seed, entry);
  return entry;
}

export function nativeAgentAvatarDataUri(name: string | undefined, tokens: Readonly<Record<string, string>>): string | undefined {
  const seed = name?.trim().toLowerCase() || '';
  const palette = nativeAgentPalette(seed, tokens), background = palette.background;
  if (background.trim() !== background || !/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(background)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(nativeAgentAvatarTemplates, seed)) return agentAvatarDataUri(seed, palette);
  return builtInArtwork(seed, background)?.uri;
}

/** Stable ASCII key (`agent:<seed>:<#rrggbb>`) for native inline chip avatar caches. */
export function nativeAgentAvatarKey(name: string | undefined, tokens: Readonly<Record<string, string>>): string | undefined {
  const seed = name?.trim().toLowerCase() || '';
  if (!seed) return undefined;
  const color = normalizeHex6(nativeAgentPalette(seed, tokens).background);
  if (!color) return undefined;
  return `agent:${safeSeed.test(seed) ? seed : `h_${hashSeed(seed)}`}:${color}`;
}

/** Raw SVG markup for native desktop inline chip rasterizers; built-in seeds reuse the template cache. */
export function nativeAgentAvatarSvg(name: string | undefined, tokens: Readonly<Record<string, string>>): string | undefined {
  const seed = name?.trim().toLowerCase() || '';
  if (!seed) return undefined;
  const palette = nativeAgentPalette(seed, tokens), background = palette.background;
  if (!normalizeHex6(background)) return undefined;
  if (Object.prototype.hasOwnProperty.call(nativeAgentAvatarTemplates, seed)) return builtInArtwork(seed, background)?.svg;
  const uri = agentAvatarDataUri(seed, palette);
  const comma = uri.indexOf(',');
  if (comma < 0 || uri.slice(0, comma).includes(';base64')) return undefined;
  try { return decodeURIComponent(uri.slice(comma + 1)); } catch { return undefined; }
}
