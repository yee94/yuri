import { Clipboard, Image, OffscreenCanvas, platform, type Point } from 'nsh';
import { isAvailable, Menu } from 'nsh/desktop';
import { useDesktopWindowState } from './desktop-state';
import { t } from './i18n';

let copyRequest = 0;

export function showNativeImageCopyMenu(src: string, at: Point, current: () => boolean) {
  if (!isAvailable || !current() || !/^(?:data:image\/|https:\/\/)/i.test(src)) return;
  const window = useDesktopWindowState();

  void Menu.popup([{
    label: t('chat.image.actions.copyImage'),
    onSelect: () => {
      if (!current()) return;
      const request = ++copyRequest;
      const canWrite = () => request === copyRequest && current();
      void copyImage(src, canWrite).catch(() => {
        if (canWrite()) window.showToast(t('filesView.toast.copyFailed'), 'error');
      });
    },
  }], at);
}

async function copyImage(src: string, current: () => boolean) {
  const nativeImage = platform.os === 'macos'
    ? /^data:image\/(?:png|jpeg|gif|webp|bmp|tiff);base64,/
    : /^data:image\/png;base64,/;
  if (nativeImage.test(src)) {
    await Clipboard.writeImage(src);
    return;
  }

  const { width, height } = await Image.getSize(src);
  if (!current()) return;
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').drawImage(src, 0, 0, width, height);
  const png = await canvas.convertToBlob({ scale: 1 });
  const bytes = new Uint8Array(await png.arrayBuffer());
  if (!current()) return;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 12288) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12288))));
  }
  await Clipboard.writeImage(`data:image/png;base64,${chunks.join('')}`);
}
