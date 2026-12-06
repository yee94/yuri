import { lifecycle, openUrl, reduceMotion, Scroll, Text, View } from 'nsh';
import { Button, Progress, TextView } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';
import { settingsAction, settingsActionCompact, settingsCanvasStyle, SettingsEditorSheetHeader, SettingsErrorToast, SettingsGroup, settingsPageContent, settingsPalette, SettingsRow, settingsType } from './settings-controls';

export function AboutAction(props: { label: string; icon?: 'refresh' | 'loader' | 'download' | 'question'; disabled?: boolean; active?: boolean; testID?: string; onPress(): void }) {
  return <Button testID={props.testID} disabled={props.disabled} onPress={props.onPress}
    class={`${settingsActionCompact} shrink flex-row gap-1.5 disabled:opacity-50`}>
    <If when={props.icon}>{icon => <View class={icon() === 'loader' && props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin shrink-0' : 'shrink-0'}><Icon name={icon()} size={16} color={settingsPalette().label} /></View>}</If>
    <Text class="shrink min-w-0" style={{ ...settingsType('label'), fontWeight: '500', color: settingsPalette().label }}>{props.label}</Text>
  </Button>;
}

export function AboutUpdateSheet(props: {
  open: boolean; title: string; onClose(): void; currentVersion?: string; version?: string;
  description?: string; method?: string; notes?: string | null; warning?: string; error?: string;
  status?: string; progress?: number | null; progressID: string; busy?: boolean;
  action?: { label: string; testID: string; disabled?: boolean; press(): void };
}) {
  const versionLabel = () => [props.currentVersion, props.version].filter(Boolean).join(' → ');
  return <NativeSheet open={props.open} onOpenChange={event => { if (!event.open) props.onClose(); }} detents={[.75]} popupStyle={settingsCanvasStyle()}>
    <SettingsEditorSheetHeader title={props.title} onClose={props.onClose} closeTestID={`${props.progressID}-close`} />
    <Scroll class="flex-1" contentStyle={settingsPageContent()}>
      <If when={versionLabel()}><Text class="text-sm text-foreground" style={{ fontVariant: ['tabular-nums'] }}>{versionLabel()}{props.method ? ` · ${props.method}` : ''}</Text></If>
      <If when={props.description}><Text class="text-sm text-muted-foreground">{props.description}</Text></If>
      <If when={props.warning}><Text class="text-sm text-muted-foreground">{props.warning}</Text></If>
      <If when={props.notes}>{notes => <SettingsGroup label={t('updateDialog.changelog.title')}>
        <SettingsRow layout="stacked"><TextView markdown={notes()} links="report" renderImage={image => <Text>{image.alt}</Text>}
          onLinkPress={event => { if (/^https:\/\//i.test(event.url)) void openUrl(event.url).catch(() => {}); }} /></SettingsRow>
      </SettingsGroup>}</If>
      <If when={props.status}><Text class="text-sm text-muted-foreground">{props.status}</Text></If>
      <If when={props.busy}><Progress testID={props.progressID} value={props.progress ?? undefined} indeterminate={props.progress == null}
        accessibilityLabel={props.status ?? props.title} trackClass="h-1 overflow-hidden rounded-full bg-border"
        indicatorClass={props.progress == null ? 'h-full w-1/3 rounded-full bg-foreground' : 'h-full rounded-full bg-foreground'} /></If>
    </Scroll>
    <SettingsErrorToast testID={`${props.progressID}-error`} title={props.error} />
    <If when={props.action}>{action => <View class="shrink-0 items-end px-[18px] pb-4 pt-2">
      <Button class={settingsAction} disabled={action().disabled} testID={action().testID} onPress={() => action().press()}><Text class="text-sm font-medium text-foreground">{action().label}</Text></Button>
    </View>}</If>
  </NativeSheet>;
}
