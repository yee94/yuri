import { Image, platform, type ImageStyle } from 'nsh';
import { token } from './appearance-colors';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import { nativeControlScale } from './native-density';

const maxCachedIcons = 256;
const iconSourceCache = new Map<string, string>();

function cachedIconSource(key: string, build: () => string) {
  const existing = iconSourceCache.get(key);
  if (existing) { iconSourceCache.delete(key); iconSourceCache.set(key, existing); return existing; }
  const built = build();
  iconSourceCache.set(key, built);
  if (iconSourceCache.size > maxCachedIcons) {
    const oldest = iconSourceCache.keys().next().value;
    if (oldest !== undefined) iconSourceCache.delete(oldest);
  }
  return built;
}

/** Native SVG image, using the same source paths and foreground token as Yuri UI. */
export function Icon(props: { name: keyof typeof iconSpriteData | 'mcp'; size?: number; tone?: 'foreground' | 'background'; color?: string; opacity?: number; strokeWidth?: number; tintColor?: string; style?: ImageStyle; copyText?: string }) {
  const size = () => (props.size ?? 20) * (platform.desktop ? 1 : nativeControlScale);
  const source = () => {
    const color = String(props.color ?? token(props.tone ?? 'foreground'));
    if (props.name === 'mcp') {
      const pixels = size();
      return cachedIconSource(`mcp|${color}|${pixels}`, () => mcpSource(color, pixels));
    }
    const name = props.name, stroke = props.strokeWidth ?? 1.8, opacity = props.opacity;
    return cachedIconSource(`${name}|${color}|${stroke}|${opacity ?? ''}`, () => {
      const paths = iconSpriteData[name].replace(/currentColor/g, color);
      const artwork = opacity === undefined ? paths : `<g opacity="${opacity}">${paths}</g>`;
      return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">${artwork}</svg>`);
    });
  };
  return <Image src={source()} fadeDuration={0} accessible={props.name === 'mcp' ? false : undefined} copyText={props.copyText} style={{ width: size(), height: size(), flexShrink: 0, tintColor: props.tintColor, ...props.style }} />;
}

/** Original artwork from shared components/icons/McpIcon.tsx, not a plug substitute. */
function mcpSource(color: string, size: number) {
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="-0.5 -0.5 25 25" fill="${color}" stroke="${color}" stroke-width="0.5" fill-rule="evenodd"><path d="M15.688 2.343a2.588 2.588 0 00-3.61 0l-9.626 9.44a.863.863 0 01-1.203 0 .823.823 0 010-1.18l9.626-9.44a4.313 4.313 0 016.016 0 4.116 4.116 0 011.204 3.54 4.3 4.3 0 013.609 1.18l.05.05a4.115 4.115 0 010 5.9l-8.706 8.537a.274.274 0 000 .393l1.788 1.754a.823.823 0 010 1.18.863.863 0 01-1.203 0l-1.788-1.753a1.92 1.92 0 010-2.754l8.706-8.538a2.47 2.47 0 000-3.54l-.05-.049a2.588 2.588 0 00-3.607-.003l-7.172 7.034-.002.002-.098.097a.863.863 0 01-1.204 0 .823.823 0 010-1.18l7.273-7.133a2.47 2.47 0 00-.003-3.537z"/><path d="M14.485 4.703a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a4.115 4.115 0 000 5.9 4.314 4.314 0 006.016 0l7.12-6.982a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a2.588 2.588 0 01-3.61 0 2.47 2.47 0 010-3.54l7.12-6.982z"/></svg>`);
}
