import { Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { androidFloatingSurface } from './glass-surface';

export interface TranscriptSearchBarProps {
  open: boolean;
  topInset: number;
  query: string;
  selectedIndex: number;
  total: number;
  onQueryChange: (value: string) => void;
  onNavigate: (delta: -1 | 1) => void;
  onClose: () => void;
}

export function TranscriptSearchBar(props: TranscriptSearchBarProps) {
  return <If when={props.open}>
    <View
      testID="transcript-search-bar"
      class="mx-3 mt-1 rounded-2xl bg-card border border-border/60 overflow-hidden"
      style={{ position: 'absolute', top: props.topInset, left: 0, right: 0, zIndex: 20, backdropFilter: 'blur(20px)', ...androidFloatingSurface() }}
    >
      <View class="flex-row items-center gap-2 px-3 py-1">
        <Icon name="search" size={16} />
        <Input
          testID="transcript-search-input"
          class="flex-1 bg-transparent text-foreground android:placeholder:text-foreground/70"
          style={{ minHeight: 38, fontSize: 15, paddingHorizontal: 0, borderWidth: 0 }}
          value={props.query}
          placeholder={t('chat.find.label')}
          accessibilityLabel={t('chat.find.label')}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="next"
          onChange={event => props.onQueryChange(event.value)}
          onSubmit={() => props.onNavigate(1)}
        />
        <Text testID="transcript-search-count" class="text-xs text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
          {t('chat.find.count', { current: props.total ? props.selectedIndex + 1 : 0, total: props.total })}
        </Text>
        <Button
          testID="transcript-search-prev"
          class="min-h-9 min-w-9 items-center justify-center rounded-lg active:bg-accent disabled:opacity-40"
          disabled={props.total === 0}
          accessibilityLabel={t('chat.find.previous')}
          onPress={() => props.onNavigate(-1)}
        >
          <Icon name="arrow-up" size={16} />
        </Button>
        <Button
          testID="transcript-search-next"
          class="min-h-9 min-w-9 items-center justify-center rounded-lg active:bg-accent disabled:opacity-40"
          disabled={props.total === 0}
          accessibilityLabel={t('chat.find.next')}
          onPress={() => props.onNavigate(1)}
        >
          <Icon name="arrow-down" size={16} />
        </Button>
        <Button
          testID="transcript-search-close"
          class="min-h-9 min-w-9 items-center justify-center rounded-lg active:bg-accent"
          accessibilityLabel={t('chat.find.close')}
          onPress={props.onClose}
        >
          <Icon name="close" size={16} />
        </Button>
      </View>
    </View>
  </If>;
}
