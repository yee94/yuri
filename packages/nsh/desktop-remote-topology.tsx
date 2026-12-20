import { Image } from 'nsh';
import { desktopColorWithAlpha, desktopPalette, type DesktopPalette } from './desktop-theme';
import type { PairingTransportMode } from './desktop-device-pairing-core';

export type DesktopConnectionDirection = 'outbound' | 'inbound';

type TopologyPalette = Pick<
  DesktopPalette,
  'dark' | 'foreground' | 'mutedForeground' | 'card' | 'border' | 'primary' | 'success'
>;

/**
 * Geometric SVG topology diagram showing clear host/client directionality:
 * - `outbound`: Highlighted local desktop on the left initiating connections rightward to remote Relay/SSH servers.
 * - `inbound`: External phone/laptop clients on the left connecting rightward into the highlighted local server host.
 */
export function buildDesktopRemoteRoleSvgUri(
  role: DesktopConnectionDirection,
  palette: TopologyPalette,
): string {
  const accent = role === 'outbound' ? palette.primary : palette.success;
  const accentSoft = desktopColorWithAlpha(accent, palette.dark ? 0.16 : 0.11);
  const accentHalo = desktopColorWithAlpha(accent, palette.dark ? 0.08 : 0.07);
  const accentStroke = desktopColorWithAlpha(accent, palette.dark ? 0.85 : 0.78);
  const accentLine = desktopColorWithAlpha(accent, palette.dark ? 0.55 : 0.52);

  const fgStrong = desktopColorWithAlpha(palette.foreground, palette.dark ? 0.86 : 0.82);
  const fgSoft = desktopColorWithAlpha(palette.foreground, palette.dark ? 0.34 : 0.28);
  const mutedStroke = desktopColorWithAlpha(palette.mutedForeground, palette.dark ? 0.58 : 0.52);
  const mutedLine = desktopColorWithAlpha(palette.mutedForeground, palette.dark ? 0.34 : 0.30);
  const cardFill = palette.dark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(15, 23, 42, 0.035)';
  const hostFill = palette.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.92)';

  const body =
    role === 'outbound'
      ? [
          // Soft ambient halo behind THIS computer (left)
          `<circle cx="31" cy="34" r="28" fill="${accentHalo}"/>`,
          `<circle cx="31" cy="34" r="22" stroke="${accentLine}" stroke-width="0.9" stroke-dasharray="2.5 3.5" opacity="0.65"/>`,
          // Active local desktop card (left = Controller / Master)
          `<rect x="11" y="16" width="40" height="29" rx="6" fill="${hostFill}" stroke="${accentStroke}" stroke-width="1.4"/>`,
          `<rect x="15" y="20" width="32" height="19" rx="3" fill="${accentSoft}"/>`,
          `<path d="M25 49h12M28 45v4M34 45v4" stroke="${accentStroke}" stroke-width="1.35" stroke-linecap="round"/>`,
          `<circle cx="20" cy="25" r="2" fill="${accent}"/>`,
          `<path d="M25 25h15M20 31h18M20 35h11" stroke="${fgStrong}" stroke-width="1.25" stroke-linecap="round" opacity="0.72"/>`,
          // Outbound directional flow (left -> right)
          `<path d="M55 30h38" stroke="${accentLine}" stroke-width="1.3" stroke-dasharray="3 3" stroke-linecap="round"/>`,
          `<path d="M88 25.5 93.5 30 88 34.5" stroke="${accentStroke}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="M55 30C68 30 76 47 93 47" stroke="${mutedLine}" stroke-width="1.1" stroke-dasharray="2.5 3" stroke-linecap="round"/>`,
          `<path d="M89.5 43.5 94 47 89.5 50.5" stroke="${mutedStroke}" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>`,
          // Center relay node
          `<circle cx="72" cy="30" r="7.5" fill="${hostFill}" stroke="${accentLine}" stroke-width="1.1"/>`,
          `<path d="M68.5 31.8a2.3 2.3 0 0 1 .4-4.5 3 3 0 0 1 5.7.6 2 2 0 0 1-.3 3.9z" stroke="${accentStroke}" stroke-width="1.15" stroke-linejoin="round"/>`,
          // Remote target 1: Cloud / Relay peer host (top right)
          `<rect x="98" y="13" width="44" height="24" rx="5.5" fill="${cardFill}" stroke="${mutedStroke}" stroke-width="1.2"/>`,
          `<circle cx="105" cy="21" r="1.7" fill="${accent}" opacity="0.8"/>`,
          `<path d="M110 21h22M105 27.5h18" stroke="${mutedStroke}" stroke-width="1.2" stroke-linecap="round"/>`,
          // Remote target 2: SSH server rack (bottom right)
          `<rect x="98" y="41" width="44" height="16" rx="4.5" fill="${cardFill}" stroke="${mutedStroke}" stroke-width="1.15"/>`,
          `<path d="M104 49h5M113 49h16" stroke="${mutedStroke}" stroke-width="1.2" stroke-linecap="round"/>`,
          `<circle cx="135" cy="49" r="1.5" fill="${fgSoft}"/>`,
        ].join('')
      : [
          // External client 1: Phone (top left)
          `<rect x="13" y="12" width="19" height="32" rx="4.5" fill="${cardFill}" stroke="${mutedStroke}" stroke-width="1.2"/>`,
          `<path d="M19 16.5h7M19 39.5h7" stroke="${mutedStroke}" stroke-width="1.1" stroke-linecap="round"/>`,
          `<path d="M17.5 23h10M17.5 28h7" stroke="${mutedLine}" stroke-width="1.2" stroke-linecap="round"/>`,
          // External client 2: Secondary laptop (bottom left, slightly offset)
          `<rect x="27" y="34" width="26" height="18" rx="4" fill="${hostFill}" stroke="${mutedStroke}" stroke-width="1.15"/>`,
          `<path d="M24 54.5h32" stroke="${mutedStroke}" stroke-width="1.25" stroke-linecap="round"/>`,
          `<path d="M32 41h14M32 46h9" stroke="${mutedLine}" stroke-width="1.15" stroke-linecap="round"/>`,
          // Inbound directional flow (left -> right into THIS server)
          `<path d="M36 24C54 24 62 32 95 32" stroke="${accentLine}" stroke-width="1.3" stroke-dasharray="3 3" stroke-linecap="round"/>`,
          `<path d="M56 44C69 44 74 36 95 36" stroke="${mutedLine}" stroke-width="1.15" stroke-dasharray="2.5 3" stroke-linecap="round"/>`,
          `<path d="M90 29 96 34 90 39" stroke="${accentStroke}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
          // Center encrypted relay / shield badge
          `<circle cx="71" cy="34" r="7.5" fill="${hostFill}" stroke="${accentLine}" stroke-width="1.1"/>`,
          `<path d="M71 29.2l3.8 1.5v2.7c0 2.3-1.5 4.2-3.8 5-2.3-.8-3.8-2.7-3.8-5v-2.7z" stroke="${accentStroke}" stroke-width="1.15" stroke-linejoin="round"/>`,
          // Soft ambient halo behind THIS server (right = Host / Served)
          `<circle cx="122" cy="34" r="28" fill="${accentHalo}"/>`,
          `<circle cx="122" cy="34" r="22" stroke="${accentLine}" stroke-width="0.9" stroke-dasharray="2.5 3.5" opacity="0.65"/>`,
          // Active local host server card (right)
          `<rect x="102" y="16" width="40" height="29" rx="6" fill="${hostFill}" stroke="${accentStroke}" stroke-width="1.4"/>`,
          `<rect x="106" y="20" width="32" height="19" rx="3" fill="${accentSoft}"/>`,
          `<path d="M116 49h12M119 45v4M125 45v4" stroke="${accentStroke}" stroke-width="1.35" stroke-linecap="round"/>`,
          `<circle cx="111" cy="25" r="2" fill="${accent}"/>`,
          `<path d="M116 25h15M111 31h18M111 35h11" stroke="${fgStrong}" stroke-width="1.25" stroke-linecap="round" opacity="0.72"/>`,
        ].join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="156" height="68" viewBox="0 0 156 68" fill="none">${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function DesktopRemoteRoleDiagram(props: {
  role: DesktopConnectionDirection;
  width?: number;
  height?: number;
}) {
  const width = () => props.width ?? 144;
  const height = () => props.height ?? 62;
  return (
    <Image
      accessible={false}
      fadeDuration={0}
      style={{ width: width(), height: height(), flexShrink: 0 }}
      src={buildDesktopRemoteRoleSvgUri(props.role, desktopPalette())}
    />
  );
}

/**
 * Compact geometric SVG illustrating each pairing connection source card
 * (Internet via E2EE Relay, Same LAN Wi-Fi, or Local computer only).
 */
export function buildPairingTransportSvgUri(
  mode: PairingTransportMode,
  selected: boolean,
  palette: TopologyPalette,
): string {
  const accent = selected ? palette.primary : palette.mutedForeground;
  const stroke = desktopColorWithAlpha(
    selected ? palette.foreground : palette.mutedForeground,
    selected ? 0.88 : 0.65,
  );
  const accentStroke = desktopColorWithAlpha(accent, selected ? 0.95 : 0.65);
  const fill = desktopColorWithAlpha(accent, selected ? (palette.dark ? 0.16 : 0.11) : 0.06);

  const body =
    mode === 'relay'
      ? [
          // Phone (left)
          `<rect x="3" y="7" width="10" height="16" rx="2.5" fill="${fill}" stroke="${stroke}" stroke-width="1.25"/>`,
          `<path d="M6.5 19.5h3" stroke="${stroke}" stroke-width="1.1" stroke-linecap="round"/>`,
          // Encrypted cloud relay (center)
          `<path d="M16 15h4M36 15h4" stroke="${accentStroke}" stroke-width="1.2" stroke-dasharray="2 2" stroke-linecap="round"/>`,
          `<path d="M23.5 18.8h9.2a3.3 3.3 0 0 0 .5-6.5 4.4 4.4 0 0 0-8.4-1.2 3.1 3.1 0 0 0-1.3 7.7z" fill="${fill}" stroke="${accentStroke}" stroke-width="1.3" stroke-linejoin="round"/>`,
          `<circle cx="28" cy="15.5" r="1.4" fill="${accentStroke}"/>`,
          // Desktop (right)
          `<rect x="41" y="7" width="13" height="11" rx="2.2" fill="${fill}" stroke="${stroke}" stroke-width="1.25"/>`,
          `<path d="M45 21.5h5M47.5 18v3.5" stroke="${stroke}" stroke-width="1.2" stroke-linecap="round"/>`,
        ].join('')
      : mode === 'lan'
        ? [
            // Phone (left)
            `<rect x="4" y="7" width="10" height="16" rx="2.5" fill="${fill}" stroke="${stroke}" stroke-width="1.25"/>`,
            `<path d="M7.5 19.5h3" stroke="${stroke}" stroke-width="1.1" stroke-linecap="round"/>`,
            // Wi-Fi arcs (center)
            `<path d="M21 12.5a9.8 9.8 0 0 1 14 0" stroke="${accentStroke}" stroke-width="1.3" stroke-linecap="round"/>`,
            `<path d="M23.8 15.7a6 6 0 0 1 8.4 0" stroke="${accentStroke}" stroke-width="1.3" stroke-linecap="round"/>`,
            `<circle cx="28" cy="19.5" r="1.6" fill="${accentStroke}"/>`,
            // Desktop (right)
            `<rect x="40" y="7" width="13" height="11" rx="2.2" fill="${fill}" stroke="${stroke}" stroke-width="1.25"/>`,
            `<path d="M44 21.5h5M46.5 18v3.5" stroke="${stroke}" stroke-width="1.2" stroke-linecap="round"/>`,
          ].join('')
        : [
            // Single local desktop with internal loopback arc
            `<rect x="13" y="4" width="30" height="18" rx="3.5" fill="${fill}" stroke="${stroke}" stroke-width="1.3"/>`,
            `<path d="M23 26h10M28 22v4" stroke="${stroke}" stroke-width="1.3" stroke-linecap="round"/>`,
            `<path d="M23.5 13a4.5 4.5 0 1 1 1.6 3.5" stroke="${accentStroke}" stroke-width="1.35" stroke-linecap="round"/>`,
            `<path d="M21.5 11.8l2 2.2 2.2-1.8" stroke="${accentStroke}" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>`,
          ].join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="56" height="30" viewBox="0 0 56 30" fill="none">${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function DesktopPairingTransportArtwork(props: {
  mode: PairingTransportMode;
  selected: () => boolean;
}) {
  return (
    <Image
      accessible={false}
      fadeDuration={0}
      style={{ width: 52, height: 28, flexShrink: 0 }}
      src={buildPairingTransportSvgUri(props.mode, props.selected(), desktopPalette())}
    />
  );
}
