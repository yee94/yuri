import { cleanup, colorScheme, effect, safeArea, Scroll, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeSwitch as Switch } from './native-switch';
import { navigationIconActionClass } from './navigation-actions';
import { NativeSheet } from './native-sheet';
import { NativeToast } from './error-notice';
import { Icon } from './Icon';
import { t } from './i18n';
import { createScopeLane, createStore } from './kit';
import { createChatMcpModel, type ChatMcpStatus } from './chat-mcp-model';
import { nativeAppearance, nativeDensity } from './appearance';

const statusLabels: Record<string, Parameters<typeof t>[0]> = { connected: 'mcpDropdown.status.connected', failed: 'common.unavailable', needs_auth: 'mcpDropdown.status.needsAuth', needs_client_registration: 'common.unavailable' };
const statusLabel = (v: ChatMcpStatus | undefined) => !v ? t('mcpDropdown.status.unknown') : statusLabels[v.status] ? t(statusLabels[v.status]) : v.status;

export function NativeChatMcp(props: { directory: string; active: boolean; open: boolean; onOpenChange: (open: boolean) => void; onCreate: () => void }) {
  const [sheet, setSheet] = createStore({ interactive: false, createAfterClose: false });
  const operations = createScopeLane({ active: () => props.active && props.open && sheet.interactive() });
  const model = createChatMcpModel(props.directory, v => state.set(v)), state = signal(model.snapshot());
  cleanup(model.dispose);
  effect(() => { const lane = operations.lane(); untracked(() => { model.replaceLane(lane); if (lane) void model.refresh(); }); });
  const disabled = (name: string) => !operations.current() || !state().statusReady || state().loading || state().busy.includes(name) || state().unconfirmed.includes(name) || !state().statuses[name];
  const tone = (v: ChatMcpStatus | undefined) => v?.status === 'connected' ? token('success') : v?.status === 'failed' ? token('destructive') : v?.status === 'needs_auth' || v?.status === 'needs_client_registration' ? nativeAppearance.current()?.webTheme?.[colorScheme()].colors.status?.warning ?? token('muted-foreground') : token('muted-foreground');

  return <NativeSheet testID="chat-mcp-sheet" open={props.open} detents={[.98]} onOpen={() => setSheet('interactive', true)} onOpenChange={e => props.onOpenChange(e.open)} onClose={() => { const create = sheet.createAfterClose(); setSheet({ interactive: false, createAfterClose: false }); if (create && props.active && operations.displayCurrent()) props.onCreate(); }} popupClass="bg-background gap-2">
    <View class="min-h-14 flex-row items-center gap-2 px-4">
      <Text class="flex-1 text-base font-semibold text-foreground">{t('mcpDropdown.title')}</Text>
      <Button testID="chat-mcp-create" class={navigationIconActionClass('sheet')} disabled={!operations.current()} accessibilityLabel={t('settings.mcp.sidebar.actions.addServerTitle')} onPress={() => { if (operations.current()) { setSheet('createAfterClose', true); props.onOpenChange(false); } }}><Icon name="add" size={18} /></Button>
      <Button testID="chat-mcp-refresh" class={navigationIconActionClass('sheet')} disabled={!operations.current() || state().loading} accessibilityLabel={t('mcpDropdown.actions.refreshAria')} onPress={() => { void model.refresh(); }}><Icon name="refresh" size={18} /></Button>
      <Button testID="chat-mcp-close" class={navigationIconActionClass('sheet')} accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => props.onOpenChange(false)}><Icon name="close" size={18} /></Button>
    </View>
    <NativeToast testID="chat-mcp-error" active={props.open && props.active} message={state().errors.length && !state().unconfirmed.length ? { kind: 'error', title: t('native.feedback.operation') } : null} />
    <If when={state().unconfirmed.length > 0}><Text testID="chat-mcp-unconfirmed" role="alert" class="text-sm text-muted-foreground px-4">{t('mcpDropdown.status.unconfirmed')}</Text></If>
    <Scroll class="flex-1" contentClass="gap-1 pt-3" contentStyle={{ paddingBottom: Math.max(safeArea().bottom, 12 + 16 * nativeDensity().scale) }}>
      <Each of={state().names}>{name => {
        const entry = () => state().statuses[name()], connected = () => entry()?.status === 'connected';
        return <View testID={`chat-mcp-row-${name()}`} class="flex-row items-center gap-2 px-4 py-3 rounded-lg">
          <View accessible accessibilityLabel={statusLabel(entry())} class="rounded-full" style={{ width: 10, height: 10, backgroundColor: tone(entry()) }} />
          <Text class="flex-1 min-w-0 text-foreground font-medium" style={{ fontSize: 17, lineHeight: 24, numberOfLines: 1 }}>{name()}</Text>
          <Switch testID={`chat-mcp-toggle-${name()}`} checked={connected()} disabled={disabled(name())} accessibilityLabel={`${name()} · ${statusLabel(entry())}`} onChange={e => { void model.toggle(name(), e.checked); }} trackClass="w-11 rounded-full bg-secondary p-0.5 disabled:opacity-40" trackStyle={{ backgroundColor: connected() ? nativeAppearance.current()?.webTheme?.[colorScheme()].colors.status.info ?? token('ring') : token('secondary') }} thumbClass="size-5 rounded-full bg-background checked:translate-x-5" />
        </View>;
      }}</Each>
      <If when={state().ready && !state().loading && !state().errors.length && !state().names.length}><Text testID="chat-mcp-empty" class="text-sm text-muted-foreground text-center px-4 py-5">{t('mcpDropdown.empty.configureInConfig')}</Text></If>
    </Scroll>
  </NativeSheet>;
}
