import { Overlay, Scroll, Text, View, windowSize, type JSX } from 'nsh';
import { Button } from 'nsh/base';
import { noticeSurfaceStyle } from './error-notice';
import { Icon } from './Icon';
import { t } from './i18n';
import { settingsPalette, settingsType } from './settings-controls';

export function SyncDialog(props: { title: string; testID: string; close?: () => void; closeTestID?: string; children: JSX.Element }) {
  const fill = { position: 'absolute' as const, top: 0, bottom: 0, left: 0, right: 0 };
  return <Overlay margin={0} style={fill} onCancel={() => props.close?.()}>
    <View class="flex-1 items-center justify-center" style={{ padding: 18 }}>
      <View accessible={false} class="bg-black/40" style={fill} onPress={() => props.close?.()} />
      <View role="dialog" testID={props.testID} accessibilityLabel={props.title}
        style={{ ...noticeSurfaceStyle(20), width: '100%', maxWidth: 380, padding: 20, gap: 14 }}>
        <View class="flex-row items-center gap-2">
          <Text class="flex-1" style={{ ...settingsType('label'), fontSize: 17, fontWeight: '600', color: settingsPalette().label }}>{props.title}</Text>
          <If when={!!props.close}>
            <Button testID={props.closeTestID ?? 'swarm-invite-close'} accessibilityLabel={t('dialog.common.actions.close')} onPress={() => props.close?.()}
              class="items-center justify-center rounded-full active:opacity-70" style={{ width: 28, height: 28, backgroundColor: settingsPalette().inset }}>
              <Icon name="close" size={15} color={settingsPalette().label} />
            </Button>
          </If>
        </View>
        <Scroll style={{ maxHeight: Math.max(160, windowSize().height - 152) }} contentStyle={{ gap: 14 }} keyboardShouldPersistTaps="always">
          {props.children}
        </Scroll>
      </View>
    </View>
  </Overlay>;
}
