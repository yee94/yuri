import { Image, Scroll, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { filePreviewUnavailableArtwork } from '../ui/src/lib/filePreviewUnavailableArtwork';
import { nativeChatTextStyle } from './appearance';
import { t } from './i18n';

function artworkSource() {
  const colors: Record<string, string> = {
    currentColor: token('muted-foreground'),
    'var(--surface-muted)': token('muted'),
    'var(--surface-elevated)': token('card'),
    'var(--interactive-border)': token('border'),
    'var(--status-error)': token('destructive'),
  };
  const shapes = filePreviewUnavailableArtwork.map(([tag, properties]) => {
    const attrs = Object.entries(properties).map(([name, value]) =>
      `${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}="${colors[value] ?? value}"`);
    return `<${tag} ${attrs.join(' ')}/>`;
  });
  return 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" fill="none">${shapes.join('')}</svg>`,
  );
}

export function NativeFilePreviewUnavailable(props: { message: string; testID: string; retry?: () => void; retryTestID?: string; retryLabel?: string; error?: boolean; alignTop?: boolean }) {
  return <Scroll class="flex-1" contentClass={props.alignTop ? 'items-center px-6 py-4' : 'grow items-center justify-center px-6 py-4'} style={{ minHeight: 160 }}>
    <View class="w-full max-w-sm items-center">
      <Image testID="file-preview-unavailable-artwork" accessible={false} src={artworkSource()} style={{ width: 120, height: 80 }} />
      <Text role={props.error ? 'alert' : undefined} class="mt-5 text-center text-foreground" style={nativeChatTextStyle('uiLabel')}>
        {t('filesView.error.previewUnavailable')}
      </Text>
      <Text testID={props.testID} class="mt-2 text-center text-muted-foreground" style={nativeChatTextStyle('meta')}>{props.message}</Text>
      <If when={!!props.retry}><Button testID={props.retryTestID} class="mt-5 min-h-9 items-center justify-center rounded-xl bg-secondary px-4 active:bg-accent"
        onPress={props.retry}><Text class="text-foreground" style={nativeChatTextStyle('uiLabel')}>{props.retryLabel ?? t('contextPanel.preview.actions.retry')}</Text></Button></If>
    </View>
  </Scroll>;
}
