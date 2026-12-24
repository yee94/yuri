import { nativeComponent } from 'nsh';

export type RemoteDesktopDeviceKind = 'desktop' | 'tablet' | 'phone';
export type RemoteDesktopQuality = 'auto' | 'high' | 'saver';

export type RecommendedVirtualViewport = {
  width: number;
  height: number;
  scale: number;
  hiDPI: boolean;
  encodedWidth: number;
  encodedHeight: number;
};

/** Native zero-copy video surface backed by AVSampleBufferDisplayLayer / MediaCodec / Desktop native layer. */
export const RemoteDesktopSurface = nativeComponent<
  { owner: string; active: boolean },
  {
    size: { width: number; height: number };
    firstFrame: { width: number; height: number; codec: string };
    error: { code: string };
  }
>('yuri.remoteDesktop.surface', {
  props: ['owner', 'active'],
  events: ['size', 'firstFrame', 'error'],
});

const clampEven = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(value))) & ~1;

function fitEncodedBudget(rawWidth: number, rawHeight: number, maxWidth: number, maxHeight: number): { width: number; height: number } {
  const ratio = Math.min(1, maxWidth / Math.max(1, rawWidth), maxHeight / Math.max(1, rawHeight));
  return {
    width: Math.max(2, Math.round(rawWidth * ratio) & ~1),
    height: Math.max(2, Math.round(rawHeight * ratio) & ~1),
  };
}

export function detectRemoteDesktopDeviceKind(os: string, width: number, height: number): RemoteDesktopDeviceKind {
  if (os === 'macos' || os === 'windows' || os === 'linux') return 'desktop';
  const shortest = Math.min(Math.max(1, width), Math.max(1, height));
  return shortest >= 600 ? 'tablet' : 'phone';
}

/**
 * Normalizes viewer viewport size into an even-dimensioned virtual display target.
 * Phone viewports (including small Android screens) map to a readable desktop canvas
 * preserving orientation and aspect ratio rather than microscopic 4K or cramped 360px.
 */
export function computeRecommendedVirtualViewport(
  width: number,
  height: number,
  scale: number,
  deviceKind: RemoteDesktopDeviceKind,
  quality: RemoteDesktopQuality = 'auto',
): RecommendedVirtualViewport {
  const vw = Math.max(1, Number.isFinite(width) ? width : 1280);
  const vh = Math.max(1, Number.isFinite(height) ? height : 800);
  const dpr = Math.max(1, Math.min(4, Number.isFinite(scale) ? scale : 1));

  if (deviceKind === 'desktop') {
    const logicalW = clampEven(vw, 1024, 3840);
    const logicalH = clampEven(vh, 640, 2160);
    const hiDPI = dpr >= 1.5 && logicalW <= 2560 && logicalH <= 1440;
    const rawW = hiDPI ? logicalW * 2 : logicalW;
    const rawH = hiDPI ? logicalH * 2 : logicalH;
    const [budgetW, budgetH] = quality === 'high' ? [3840, 2160] : quality === 'saver' ? [1920, 1080] : [2560, 1440];
    const encoded = fitEncodedBudget(rawW, rawH, budgetW, budgetH);
    return {
      width: logicalW,
      height: logicalH,
      scale: hiDPI ? 2 : 1,
      hiDPI,
      encodedWidth: encoded.width,
      encodedHeight: encoded.height,
    };
  }

  if (deviceKind === 'tablet') {
    const logicalW = clampEven(vw, 1024, 2048);
    const logicalH = clampEven(vh, 768, 1536);
    const hiDPI = dpr >= 1.5;
    const rawW = hiDPI ? logicalW * 2 : logicalW;
    const rawH = hiDPI ? logicalH * 2 : logicalH;
    const [budgetW, budgetH] = quality === 'saver' ? [1920, 1080] : [2560, 1600];
    const encoded = fitEncodedBudget(rawW, rawH, budgetW, budgetH);
    return {
      width: logicalW,
      height: logicalH,
      scale: hiDPI ? 2 : 1,
      hiDPI,
      encodedWidth: encoded.width,
      encodedHeight: encoded.height,
    };
  }

  const landscape = vw >= vh;
  const ratio = Math.max(vw, vh) / Math.max(1, Math.min(vw, vh));
  const hiDPI = dpr >= 1.5;
  if (landscape) {
    const aspect = Math.max(1.45, Math.min(1.78, ratio));
    const logicalH = 720;
    const logicalW = clampEven(Math.round(logicalH * aspect), 1080, 1280);
    const rawW = hiDPI ? logicalW * 2 : logicalW;
    const rawH = hiDPI ? logicalH * 2 : logicalH;
    const [budgetW, budgetH] = quality === 'saver' ? [1920, 1080] : [2560, 1440];
    const encoded = fitEncodedBudget(rawW, rawH, budgetW, budgetH);
    return {
      width: logicalW,
      height: logicalH,
      scale: hiDPI ? 2 : 1,
      hiDPI,
      encodedWidth: encoded.width,
      encodedHeight: encoded.height,
    };
  }
  const aspect = Math.max(1.3, Math.min(1.6, ratio));
  const logicalW = 800;
  const logicalH = clampEven(Math.round(logicalW * aspect), 1080, 1280);
  const rawW = hiDPI ? logicalW * 2 : logicalW;
  const rawH = hiDPI ? logicalH * 2 : logicalH;
  const [budgetW, budgetH] = quality === 'saver' ? [1080, 1920] : [1600, 2560];
  const encoded = fitEncodedBudget(rawW, rawH, budgetW, budgetH);
  return {
    width: logicalW,
    height: logicalH,
    scale: hiDPI ? 2 : 1,
    hiDPI,
    encodedWidth: encoded.width,
    encodedHeight: encoded.height,
  };
}
