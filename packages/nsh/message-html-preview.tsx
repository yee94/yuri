import { computed, signal, Text, View, WebView } from 'nsh';
import { Button, TextView, type TextViewStyles } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { token } from './appearance-colors';
import { t } from './i18n';
import { sandboxDocument } from './message-html-sandbox';

export function HtmlPreview(props: { source: string; meta?: string; styles?: TextViewStyles; current?: () => boolean }) {
  const opened = signal<string | null>(null);
  const active = () => opened() === props.source;
  const label = () => t(active() ? 'dialog.common.actions.close' : 'contextPanel.mode.preview');
  const document = computed(() => active() ? sandboxDocument(props.source) : '');
  return <If when={props.source.length > 0 && props.source.length <= 65536}
    else={<TextView document={{ blocks: [{ type: 'codeBlock', code: props.source, language: 'html', meta: props.meta }] }}
      selectable styles={props.styles} codeBlockActions={[{ id: 'copy' }]} />}>
    <View class="gap-2">
      <Button testID="html-preview-toggle" class="min-h-8 px-3 rounded-lg" style={{ alignSelf: 'flex-start', backgroundColor: token('muted') }}
        accessibilityLabel={label()} onPress={() => { if (props.current?.()) opened.set(active() ? null : props.source); }}>
        <Text style={{ ...nativeChatTextStyle('assistant'), color: token('foreground') }}>{`HTML · ${label()}`}</Text>
      </Button>
      <If when={active()}>
        <WebView testID="html-preview-frame" html={document()} incognito allowNavigation={[]} style={{ width: '100%', height: 360 }} />
      </If>
    </View>
  </If>;
}
