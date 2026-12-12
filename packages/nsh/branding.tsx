import { Image, type ViewStyle } from 'nsh';
import { colorScheme } from './appearance-colors';
import markBlack from './assets/brand/yuri-b-mark-black.svg';
import markWhite from './assets/brand/yuri-b-mark-white.svg';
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
  /** Hide a repeated decorative mark when the nearby wordmark already names Yuri. */
  decorative?: boolean; testID?: string;
}

function BrandImage(props: YuriBrandProps & { src: () => typeof markBlack; width: () => number; height: () => number }) {
  return <Image src={props.src()} testID={props.testID} accessible={!props.decorative} accessibilityLabel={props.decorative ? undefined : 'Yuri'}
    style={{ width: props.width(), height: props.height(), objectFit: 'contain', ...(props.opacity !== undefined ? { opacity: props.opacity } : {}), ...props.style }} />;
}

/** The approved Yuri B silhouette follows the rendering window's appearance. */
export function YuriMark(props: YuriBrandProps) {
  const dimension = () => props.pixelSize ?? yuriBrandSizes.mark[props.size ?? 'standard'];
  const isDark = () => props.dark ?? (colorScheme() === 'dark');
  return <BrandImage {...props} src={() => isDark() ? markWhite : markBlack} width={dimension} height={dimension} />;
}

/** The approved outlined wordmark, preserving its original aspect ratio. */
export function YuriWordmark(props: YuriBrandProps) {
  const width = () => props.pixelWidth ?? yuriBrandSizes.wordmark[props.size ?? 'standard'];
  const isDark = () => props.dark ?? (colorScheme() === 'dark');
  return <BrandImage {...props} src={() => isDark() ? wordmarkWhite : wordmarkBlack} width={width} height={() => width() * wordmarkBlack.size.height / wordmarkBlack.size.width} />;
}
