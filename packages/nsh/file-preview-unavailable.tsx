import { Image, Scroll, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { fileNonPreviewableArtwork, filePreviewUnavailableArtwork, type FileNonPreviewableBadge } from '../ui/src/lib/filePreviewUnavailableArtwork';
import { nativeChatTextStyle } from './appearance';
import { t } from './i18n';

function serializeShape(tag: string, properties: Record<string, string | number>, colors: Record<string, string>) {
  return `<${tag} ${Object.entries(properties).map(([name, value]) => `${name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}="${colors[value] ?? value}"`).join(' ')}/>`;
}

export function filePreviewUnavailableArtworkSource(resolve = token) {
  const colors: Record<string, string> = {
    currentColor: resolve('muted-foreground'), 'var(--surface-muted)': resolve('muted'),
    'var(--surface-elevated)': resolve('card'), 'var(--interactive-border)': resolve('border'), 'var(--status-error)': resolve('destructive'),
  };
  const shapes = filePreviewUnavailableArtwork.map(([tag, properties]) => serializeShape(tag, properties, colors));
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" fill="none">${shapes.join('')}</svg>`);
}

export function fileNonPreviewableArtworkSource(badge: FileNonPreviewableBadge = 'download') {
  const colors: Record<string, string> = {
    currentColor: token('muted-foreground'),
    'var(--surface-foreground)': token('foreground'),
    'var(--surface-muted)': token('muted'),
    'var(--surface-elevated)': token('card'),
    'var(--interactive-border)': token('border'),
  };
  const render = (items: ReadonlyArray<readonly [string, Record<string, string | number>]>) =>
    items.map(([tag, properties]) => serializeShape(tag, properties, colors)).join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fileNonPreviewableArtwork.width}" height="${fileNonPreviewableArtwork.height}" viewBox="0 0 ${fileNonPreviewableArtwork.width} ${fileNonPreviewableArtwork.height}" fill="none">` +
    render(fileNonPreviewableArtwork.backdrop) +
    `<g transform="${fileNonPreviewableArtwork.backCardTransform}">${render(fileNonPreviewableArtwork.backCard)}</g>` +
    `<g transform="${fileNonPreviewableArtwork.frontCardTransform}">${render(fileNonPreviewableArtwork.frontCard)}</g>` +
    render(fileNonPreviewableArtwork.seal) +
    render(fileNonPreviewableArtwork.badges[badge]) +
    render(fileNonPreviewableArtwork.accents) +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

export function NativeFilePreviewUnavailable(props: { message: string; testID: string; retry?: () => void; retryTestID?: string; retryLabel?: string; error?: boolean; alignTop?: boolean }) {
  return <Scroll class="flex-1" contentClass={props.alignTop ? 'items-center px-6 py-4' : 'grow items-center justify-center px-6 py-4'} style={{ minHeight: 160 }}>
    <View class="w-full max-w-sm items-center">
      <Image testID="file-preview-unavailable-artwork" accessible={false} src={filePreviewUnavailableArtworkSource()} style={{ width: 120, height: 80 }} />
      <Text role={props.error ? 'alert' : undefined} class="mt-5 text-center text-foreground" style={nativeChatTextStyle('uiLabel')}>{t('filesView.error.previewUnavailable')}</Text>
      <Text testID={props.testID} class="mt-2 text-center text-muted-foreground" style={nativeChatTextStyle('meta')}>{props.message}</Text>
      <If when={!!props.retry}><Button testID={props.retryTestID} class="mt-5 min-h-9 items-center justify-center rounded-xl bg-secondary px-4 active:bg-accent" onPress={props.retry}>
        <Text class="text-foreground" style={nativeChatTextStyle('uiLabel')}>{props.retryLabel ?? t('contextPanel.preview.actions.retry')}</Text>
      </Button></If>
    </View>
  </Scroll>;
}
