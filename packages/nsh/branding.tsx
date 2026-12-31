import { Image, type ViewStyle } from 'nsh';
import { colorScheme } from './appearance-colors';
import { resolveActiveBrandAsset } from './chrome-decorations-catalog';
import markBlack from './assets/brand/yuri-b-mark-black.svg';
import markWhite from './assets/brand/yuri-b-mark-white.svg';
import reliefLight from './assets/brand/welcome-light.png';
import reliefDark from './assets/brand/welcome-dark.png';
import wordmarkBlack from './assets/brand/yuri-wordmark-black.svg';
import wordmarkWhite from './assets/brand/yuri-wordmark-white.svg';

/** Brand dimensions in native points, shared by welcome and About surfaces. */
export const yuriBrandSizes = {
  mark: { compact: 32, standard: 64, hero: 96 },
  wordmark: { compact: 80, standard: 112, hero: 160 },
} as const;

export interface YuriBrandProps {
  size?: keyof typeof yuriBrandSizes.mark; pixelSize?: number; pixelWidth?: number; opacity?: number; style?: ViewStyle;
  /** Optional explicit dark-mode override (e.g. when a custom desktop theme differs from system colorScheme). */
  dark?: boolean;
  /** Keep built-in artwork on cold startup screens before host/plugin branding applies. */
  builtIn?: boolean;
  /** Hide a repeated decorative mark when the nearby wordmark already names Yuri. */
  decorative?: boolean; testID?: string;
}

function BrandImage(props: YuriBrandProps & { src: () => typeof markBlack | string; width: () => number; height: () => number }) {
  return <Image src={props.src()} fadeDuration={0} testID={props.testID} accessible={!props.decorative} accessibilityLabel={props.decorative ? undefined : 'Yuri'}
    style={{ width: props.width(), height: props.height(), objectFit: 'contain', ...(props.opacity !== undefined ? { opacity: props.opacity } : {}), ...props.style }} />;
}

/** The approved Yuri B silhouette follows the rendering window's appearance and active full brand replacement. */
export function YuriMark(props: YuriBrandProps & { reliefSize?: number }) {
  const isDark = () => props.dark ?? (colorScheme() === 'dark');
  const replacement = () => !props.builtIn ? resolveActiveBrandAsset('mark', isDark()) : undefined;
  const dimension = () => props.reliefSize && !replacement() ? props.reliefSize : props.pixelSize ?? yuriBrandSizes.mark[props.size ?? 'standard'];
  const src = () => replacement() ?? (props.reliefSize ? (isDark() ? reliefDark : reliefLight) : (isDark() ? markWhite : markBlack));
  return <BrandImage {...props} src={src} width={dimension} height={dimension} />;
}

/** The approved outlined wordmark, preserving its original aspect ratio and supporting full brand replacement. */
export function YuriWordmark(props: YuriBrandProps) {
  const width = () => props.pixelWidth ?? yuriBrandSizes.wordmark[props.size ?? 'standard'];
  const isDark = () => props.dark ?? (colorScheme() === 'dark');
  const src = () => (!props.builtIn ? resolveActiveBrandAsset('wordmark', isDark()) : undefined) ?? (isDark() ? wordmarkWhite : wordmarkBlack);
  return <BrandImage {...props} src={src} width={width} height={() => width() * wordmarkBlack.size.height / wordmarkBlack.size.width} />;
}
