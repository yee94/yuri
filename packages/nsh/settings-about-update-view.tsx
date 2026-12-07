import { openUrl, platform, reduceMotion, Scroll, Text, View } from 'nsh';
import { Button, Progress, TextView } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';
import { settingsAction, SettingsEditorSheetHeader, SettingsGroup, SettingsRow, SettingsValue } from './settings-controls';

export function AboutAction(props: { label: string; icon?: 'refresh' | 'loader' | 'download' | 'question'; disabled?: boolean; testID?: string; onPress(): void }) {
  return <Button testID={props.testID} disabled={props.disabled} onPress={props.onPress}
    class={platform?.desktop === true ? 'h-7 shrink flex-row items-center justify-center gap-1.5 rounded-md bg-secondary px-2.5 hover:bg-accent active:bg-accent disabled:opacity-50' : 'min-h-9 shrink flex-row items-center justify-center gap-1.5 rounded-lg bg-secondary px-2.5 py-1.5 active:bg-accent disabled:opacity-50'}>
    <If when={props.icon}>{icon => <View class={icon() === 'loader' && !reduceMotion() ? 'animate-spin shrink-0' : 'shrink-0'}><Icon name={icon()} size={platform?.desktop === true ? 14 : 16} /></View>}</If>
    <SettingsValue>{props.label}</SettingsValue>
  </Button>;
}

export function AboutUpdateSheet(props: {
  open: boolean; title: string; onClose(): void; currentVersion?: string; version?: string;
  description?: string; method?: string; notes?: string | null; warning?: string; error?: string;
  status?: string; progress?: number | null; progressID: string; busy?: boolean;
  action?: { label: string; testID: string; disabled?: boolean; press(): void };
}) {
  const versionLabel = () => [props.currentVersion, props.version].filter(Boolean).join(' → ');
  return <NativeSheet open={props.open} onOpenChange={event => { if (!event.open) props.onClose(); }} detents={[.75]} popupClass="bg-background">
    <SettingsEditorSheetHeader title={props.title} onClose={props.onClose} closeTestID={`${props.progressID}-close`} />
    <Scroll class="flex-1" contentStyle={{ padding: 18, gap: 16 }}>
      <If when={versionLabel()}><Text class="text-sm text-foreground" style={{ fontVariant: ['tabular-nums'] }}>{versionLabel()}{props.method ? ` · ${props.method}` : ''}</Text></If>
      <If when={props.description}><Text class="text-sm text-muted-foreground">{props.description}</Text></If>
      <If when={props.warning}><Text class="text-sm text-destructive">{props.warning}</Text></If>
      <If when={props.notes}>{notes => <SettingsGroup label={t('updateDialog.changelog.title')}>
        <SettingsRow layout="stacked"><TextView markdown={notes()} links="report" renderImage={image => <Text>{image.alt}</Text>}
          onLinkPress={event => { if (/^https:\/\//i.test(event.url)) void openUrl(event.url).catch(() => {}); }} /></SettingsRow>
      </SettingsGroup>}</If>
      <If when={props.status}><Text class="text-sm text-muted-foreground">{props.status}</Text></If>
      <If when={props.busy}><Progress testID={props.progressID} value={props.progress ?? undefined} indeterminate={props.progress == null}
        accessibilityLabel={props.status ?? props.title} trackClass="h-1 overflow-hidden rounded-full bg-border"
        indicatorClass={props.progress == null ? 'h-full w-1/3 rounded-full bg-foreground' : 'h-full rounded-full bg-foreground'} /></If>
      <If when={props.error}><Text class="text-sm text-destructive">{props.error}</Text></If>
    </Scroll>
    <If when={props.action}>{action => <View class="shrink-0 items-end px-[18px] pb-4 pt-2">
      <Button class={settingsAction} disabled={action().disabled} testID={action().testID} onPress={() => action().press()}><Text class="text-foreground">{action().label}</Text></Button>
    </View>}</If>
  </NativeSheet>;
}
