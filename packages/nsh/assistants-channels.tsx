import { cleanup, effect, Image, lifecycle, locale, openUrl, platform, reduceMotion, safeArea, Scroll, signal, Text, token, untracked, View, type JSX } from 'nsh';
import { AlertDialog, Button } from 'nsh/base';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { DESKTOP_BTN_TRANSITION, DESKTOP_SOLID_ACTIVE_STYLE, DesktopModalOverlay } from './desktop-motion';
import {
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopPalette,
} from './desktop-theme';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { admitAssistantMutation, assistantRequest, assistantURL, type AssistantFence } from './assistants-core';
import { language, t } from './i18n';
import { Icon } from './Icon';
import { list, record, text, type Row } from './model';
import { createPageOperations } from './page-operations';
import { assistantQRSvg } from './assistants-qr';
import { NativeSheet } from './native-sheet';
import { SettingsConfirmButton, SettingsEditorSheetHeader, SettingsField, SettingsGroup, SettingsRow, SettingsSheetLoading, SettingsTextInput, settingsAction, settingsPageContent } from './settings-controls';
import wechatMark from './assets/brand/channels/wechat.svg';
import wecomMark from './assets/brand/channels/wecom.svg';
import feishuMark from './assets/brand/channels/feishu.svg';
import dingtalkMark from './assets/brand/channels/dingtalk.svg';

type Channel = 'weixin' | 'wecom' | 'feishu' | 'dingtalk';
const channels: Channel[] = ['weixin', 'wecom', 'feishu', 'dingtalk'];
const marks = { weixin: wechatMark, wecom: wecomMark, feishu: feishuMark, dingtalk: dingtalkMark };
const wireLanguage = () => language() === 'system' ? locale() : language();
const helpURLs = { wecom: 'https://github.com/WecomTeam/aibot-node-sdk#basemessage消息体基础结构', feishu: 'https://open.feishu.cn/document/server-docs/contact-v3/user/batch_get_id', dingtalk: 'https://open.dingtalk.com/document/dingstart/robot-receive-message' };
const titleKey = (provider: Channel): I18nKey => provider === 'weixin' ? 'assistants.weixin.title' : `assistants.channels.${provider}.title`;
const action = settingsAction;
function errorKey(error: string, weixin: boolean): I18nKey {
  if (error.includes('binding_changed')) return 'assistants.weixin.error.bindingChanged';
  if (error.includes('account_in_use') || error.includes('already_bound')) return weixin ? 'assistants.weixin.error.accountInUse' : 'assistants.channels.error.accountInUse';
  if (error.includes('auth_expired')) return weixin ? 'assistants.weixin.error.authExpired' : 'assistants.channels.error.authExpired';
  if (error.includes('delivery_unknown')) return weixin ? 'assistants.weixin.error.deliveryUnknown' : 'assistants.channels.error.deliveryUnknown';
  if (weixin && error.includes('reply_unavailable')) return 'assistants.weixin.error.replyUnavailable';
  if (error.includes('channel_in_use')) return weixin ? 'assistants.weixin.error.channelInUse' : 'assistants.channels.error.channelInUse';
  if (error.includes('connection_replaced')) return 'assistants.channels.error.connectionReplaced';
  if (error.includes('invalid_credentials') || error.includes('unauthorized')) return 'assistants.channels.error.invalidCredentials';
  if (error.includes('discovery_timeout')) return 'assistants.channels.discovery.timeout';
  return weixin ? 'assistants.weixin.error.generic' : 'assistants.channels.error.generic';
}
const channelRows: readonly (readonly Channel[])[] = [
  ['weixin', 'wecom'],
  ['feishu', 'dingtalk'],
];

function DesktopChannelDialog(props: {
  open: () => boolean;
  provider: Channel;
  canClose: () => boolean;
  onRequestClose: () => void;
  onClosed: () => void;
  showSave: () => boolean;
  saveDisabled: () => boolean;
  onSave: () => void;
  loading: () => boolean;
  children: JSX.Element;
}) {
  const p = () => desktopPalette();
  let wasOpen = true;
  let closedNotified = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const isOpen = props.open();
    if (isOpen) {
      wasOpen = true;
      return;
    }
    if (!wasOpen || closedNotified) return;
    const finish = () => {
      if (closedNotified) return;
      closedNotified = true;
      props.onClosed();
    };
    if (reduceMotion()) {
      finish();
      return;
    }
    closeTimer = setTimeout(() => {
      closeTimer = undefined;
      finish();
    }, 160);
  });
  cleanup(() => {
    if (closeTimer !== undefined) clearTimeout(closeTimer);
  });

  return (
    <DesktopModalOverlay
      testID={`desktop-assistant-channel-dialog-${props.provider}`}
      open={props.open}
      onClose={() => { if (props.canClose()) props.onRequestClose(); }}
      zIndex={100}
      padding={24}
    >
      <View
        style={{
          ...desktopGlassModalStyle(20),
          width: '100%',
          maxWidth: 480,
          maxHeight: '85%',
          overflow: 'hidden',
          flexDirection: 'column',
          position: 'relative',
        }}
      >
        <View
          style={{
            height: 48,
            paddingHorizontal: 16,
            borderBottomWidth: 0.5,
            borderBottomColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <Image src={marks[props.provider]} style={{ width: 20, height: 20, objectFit: 'contain' }} />
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 14,
              fontWeight: '600',
              color: p().foreground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {t(titleKey(props.provider))}
          </Text>
          <If when={props.showSave()}>
            <Button
              testID="assistant-channel-save"
              disabled={props.saveDisabled()}
              accessibilityLabel={t('assistants.channels.actions.save')}
              style={{
                height: 28,
                paddingHorizontal: 12,
                borderRadius: 6,
                backgroundColor: p().foreground,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: props.saveDisabled() ? 0.4 : 1,
                cursor: props.saveDisabled() ? 'default' : 'pointer',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ opacity: props.saveDisabled() ? 0.4 : 0.9 }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={props.onSave}
            >
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().background }}>
                {t('assistants.channels.actions.save')}
              </Text>
            </Button>
          </If>
          <Button
            testID="assistant-channel-close"
            disabled={!props.canClose()}
            accessibilityLabel={t('dialog.common.actions.close')}
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: props.canClose() ? 1 : 0.4,
              cursor: props.canClose() ? 'pointer' : 'default',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => { if (props.canClose()) props.onRequestClose(); }}
          >
            <Icon name="close" size={16} color={p().mutedForeground} />
          </Button>
        </View>
        <Scroll
          class="flex-1"
          contentStyle={{ paddingHorizontal: 20, paddingVertical: 16, gap: 12 }}
          keyboardShouldPersistTaps="handled"
        >
          {props.children}
        </Scroll>
        <If when={props.loading()}><SettingsSheetLoading /></If>
      </View>
    </DesktopModalOverlay>
  );
}

export function AssistantChannels(props: { bot: Row; active?: boolean }) {
  const selected = signal<Channel | null>(null);
  if (platform?.desktop === true) {
    const p = () => desktopPalette();
    return <>
      <SettingsGroup label={t('assistants.channels.title')}>
        <SettingsRow layout="stacked">
          <View style={{ gap: 10 }}>
            <Each of={channelRows}>
              {row => (
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <Each of={row()}>
                    {provider => (
                      <Button
                        testID={`assistant-channel-${provider()}`}
                        accessibilityLabel={t(titleKey(provider()))}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          height: 48,
                          paddingHorizontal: 12,
                          borderRadius: 10,
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                          backgroundColor: desktopGlassInsetFill(),
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 10,
                          cursor: 'pointer',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                        onPress={() => { if (!selected()) selected.set(provider()); }}
                      >
                        <Image src={marks[provider()]} style={{ width: 22, height: 22, objectFit: 'contain', flexShrink: 0 }} />
                        <Text
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 13,
                            fontWeight: '500',
                            color: p().foreground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {t(titleKey(provider()))}
                        </Text>
                        <Icon name="arrow-right-s" size={15} color={p().mutedForeground} />
                      </Button>
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </SettingsRow>
      </SettingsGroup>
      <Each of={selected() ? [selected()!] : []}>{provider => <ChannelPanel bot={props.bot} provider={provider()} active={props.active}
        onClosed={() => selected.set(null)} />}</Each>
    </>;
  }
  return <>
    <SettingsGroup label={t('assistants.channels.title')}>
      <Each of={channels}>{(provider, index) => <SettingsRow layout="flush" separated={index() > 0}>
        <Button testID={`assistant-channel-${provider()}`} class="flex-row items-center active:bg-accent"
          style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }} accessibilityLabel={t(titleKey(provider()))}
          onPress={() => { if (!selected()) selected.set(provider()); }}>
          <Image src={marks[provider()]} style={{ width: 22, height: 22, objectFit: 'contain' }} />
          <Text class="flex-1 min-w-0 text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), lineHeight: 22 }}>{t(titleKey(provider()))}</Text>
          <Icon name="arrow-right-s" size={16} color={token('muted-foreground')} />
        </Button>
      </SettingsRow>}</Each>
    </SettingsGroup>
    <Each of={selected() ? [selected()!] : []}>{provider => <ChannelPanel bot={props.bot} provider={provider()} active={props.active}
      onClosed={() => selected.set(null)} />}</Each>
  </>;
}

function ChannelPanel(props: { bot: Row; provider: Channel; onClosed: () => void; active?: boolean }) {
  const open = signal(true);
  const close = () => open.set(false);
  const operations = createPageOperations(() => open() && props.active !== false);
  const weixin = props.provider === 'weixin';
  let alive = true, seeded = false, sequence = 0, discoverySequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const state = signal<Row | null>(null), error = signal(''), busy = signal(false), loading = signal(false), discovering = signal(false);
  const clientID = signal(''), secret = signal(''), ownerID = signal(''), code = signal(''), qr = signal('');
  const fence = { current: () => alive && operations.current() };
  // Keep the original write across lease replacement. GET never proves a secret
  // update without its ACK, and recovery must not replay that update.
  let pending: { suffix: string; method: string; body?: Row; acknowledged: boolean; fields?: { clientID: string; ownerID: string; secret: string; code: string } } | null = null;
  operations.onRetire(() => { sequence++; discoverySequence++; busy.set(false); discovering.set(false); loading.set(false); if (timer) { clearTimeout(timer); timer = undefined; } });
  effect(() => {
    if (operations.displayCurrent()) return;
    discoverySequence++; clientID.set(''); secret.set(''); ownerID.set(''); code.set(''); qr.set(''); pending = null;
  });
  cleanup(() => { alive = false; sequence++; discoverySequence++; secret.set(''); code.set(''); qr.set(''); if (timer) clearTimeout(timer); });
  const path = assistantURL(text(props.bot.id), weixin ? '/weixin' : `/channels/${props.provider}`);
  const unavailable = () => !fence.current() || !state() || state()?.status === 'disabled' || state()?.status === 'unsupported';
  const needsSecret = () => state()?.hasSecret !== true || text(state()?.clientID) !== clientID().trim();
  function schedule() {
    if (timer) clearTimeout(timer);
    if (!fence.current() || lifecycle() !== 'active') return;
    const status = text(state()?.status);
    const delay = ['waiting', 'scanned', 'verify', 'connecting'].includes(status) ? 2000 : ['connected', 'reconnecting'].includes(status) ? 15000 : 0;
    if (!delay) return;
    timer = setTimeout(() => { timer = undefined; if (!fence.current()) return; if (lifecycle() === 'active') void load(); else schedule(); }, delay);
  }
  function accept(value: Row, replaceFields = false) {
    const statuses = weixin ? ['disconnected', 'waiting', 'scanned', 'verify', 'connected', 'reconnecting', 'expired', 'error', 'unsupported', 'disabled'] : ['disconnected', 'connecting', 'connected', 'reconnecting', 'error', 'disabled', 'unsupported'];
    if (!statuses.includes(text(value.status)) || !weixin && value.status !== 'unsupported' && (value.provider !== props.provider || typeof value.configured !== 'boolean' || typeof value.hasSecret !== 'boolean')) throw new Error('invalid_response');
    state.set(value);
    qr.set('');
    if (weixin && text(value.qrCode)) qr.set('data:image/svg+xml,' + encodeURIComponent(assistantQRSvg(text(value.qrCode))));
    if (!seeded || replaceFields) { clientID.set(text(value.clientID)); ownerID.set(text(value.ownerID)); seeded = true; }
    if (replaceFields) { secret.set(''); code.set(''); }
    schedule();
  }
  async function load(replaceFields = false, duringWrite = false, captured?: AssistantFence) {
    if (!fence.current() || busy() && !duringWrite || lifecycle() !== 'active') return;
    const operation = captured ?? operations.capture();
    const attempt = ++sequence;
    loading.set(true);
    try {
      const value = await assistantRequest(operation, path);
      if (!operation.current() || attempt !== sequence) return;
      const transferred = pending?.suffix === '/transfer' && pending.acknowledged && value.configured === true;
      const fields = transferred ? pending?.fields : undefined;
      // An explicit transfer adopts its fields, unless the user has since edited
      // the retained draft while its acknowledged write was awaiting a GET.
      const adoptTransfer = !!fields && fields.clientID === clientID() && fields.ownerID === ownerID() && fields.secret === secret() && fields.code === code();
      accept(value, replaceFields || adoptTransfer); error.set('');
      if (pending) {
        const matches = pending.method === 'PUT' && value.configured === true && value.clientID === pending.body?.clientID && value.ownerID === pending.body?.ownerID;
        if (transferred || (matches && (pending.acknowledged || !pending.body?.clientSecret)) || (pending.method === 'DELETE' && value.configured === false && value.status === 'disconnected')) pending = null;
        else error.set('delivery_unknown');
      }
    } catch (failure) {
      if (!operation.current() || attempt !== sequence) return;
      const status = record(failure).status;
      if (status === 404 || status === 501) accept({ status: 'unsupported' });
      else { error.set(failure instanceof Error ? failure.message : String(failure)); schedule(); }
    } finally { if (operation.current() && attempt === sequence) loading.set(false); }
  }
  function cancelDiscovery() { discoverySequence++; discovering.set(false); }
  async function perform(suffix: string, method: string, body?: Row, close = false) {
    if (busy() || discovering() || !fence.current()) return;
    if (pending) { await load(); return; }
    const captured = operations.capture();
    const fields = suffix === '/transfer' ? { clientID: clientID(), ownerID: ownerID(), secret: secret(), code: code() } : undefined;
    busy.set(true); error.set('');
    if (timer) { clearTimeout(timer); timer = undefined; }
    sequence++;
    try {
      await admitAssistantMutation(captured);
      if (!captured.current()) return;
      if (unavailable()) throw new Error('assistant_disabled');
      const mutation = { suffix, method, body, acknowledged: false, fields };
      pending = mutation;
      const result = await assistantRequest(captured, path + suffix, method, body);
      if (!captured.current()) return;
      mutation.acknowledged = true;
      if (!text(result.status)) {
        await load(false, true, captured);
        if (!captured.current() || pending) return;
      } else { accept(result, suffix === '/transfer'); pending = null; }
      if (suffix === '/verify') code.set('');
      if (close && state()?.configured === true) { secret.set(''); open.set(false); }
    } catch (failure) { if (captured.current()) error.set(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (captured.current()) { loading.set(false); busy.set(false); schedule(); } }
  }
  async function save() {
    if (!fence.current() || !clientID().trim() || !ownerID().trim() || needsSecret() && !secret().trim() || discovering()) return;
    await perform('', 'PUT', { clientID: clientID().trim(), ownerID: ownerID().trim(), ...(secret() ? { clientSecret: secret() } : {}), language: wireLanguage() }, true);
    if (!fence.current()) return;
  }
  async function disconnect() {
    if (!fence.current()) return;
    const captured = operations.capture();
    const answer = await AlertDialog.show({ title: t(weixin ? 'assistants.weixin.disconnect' : 'assistants.channels.actions.confirmDisconnect'), description: t('assistants.channels.disconnectWarning'), actions: [{ id: 'cancel', role: 'cancel', label: t('settings.common.actions.cancel') }, { id: 'remove', role: 'destructive', label: t(weixin ? 'assistants.weixin.disconnect' : 'assistants.channels.actions.confirmDisconnect') }] });
    if (!captured.current() || answer.action !== 'remove') return;
    await perform('', 'DELETE');
    if (!fence.current()) return;
  }
  async function discover() {
    if (busy() || discovering() || unavailable() || !clientID().trim() || needsSecret() && !secret().trim()) return;
    const captured = operations.capture(), input = { clientID: clientID().trim(), ...(secret() ? { clientSecret: secret() } : {}) };
    const attempt = ++discoverySequence;
    discovering.set(true); error.set('');
    try {
      await admitAssistantMutation(captured);
      if (!captured.current() || attempt !== discoverySequence) return;
      const result = await assistantRequest(captured, path + '/discover', 'POST', input);
      if (!captured.current() || attempt !== discoverySequence) return;
      if (!text(result.ownerID)) throw new Error('invalid_response');
      ownerID.set(text(result.ownerID));
    } catch (failure) { if (captured.current() && attempt === discoverySequence) error.set(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (captured.current() && attempt === discoverySequence) discovering.set(false); }
  }
  async function transfer(source: Row) {
    if (!fence.current()) return;
    const captured = operations.capture();
    const revision = text(source.revision), sourceID = text(source.assistantID);
    const answer = await AlertDialog.show({ title: t('assistants.weixin.transfer'), description: t('assistants.weixin.transferWarning'), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'transfer', label: t('assistants.weixin.transferConfirm') }] });
    if (!captured.current() || answer.action !== 'transfer' || discovering()) return;
    if (!list(state()?.transferSources).some(item => item.assistantID === sourceID && item.revision === revision)) { error.set('binding_changed'); return; }
    await perform('/transfer', 'POST', { sourceAssistantID: sourceID, revision, ...(weixin ? { language: wireLanguage() } : {}) });
    if (!fence.current()) return;
  }
  async function openHelp() {
    if (!fence.current() || weixin) return;
    const captured = operations.capture();
    try {
      const result = await openUrl(helpURLs[props.provider as Exclude<Channel, 'weixin'>]);
      if (!captured.current()) return;
      if (!result.opened) error.set('channel_error');
    } catch { if (captured.current()) error.set('channel_error'); }
  }
  effect(() => {
    const active = lifecycle() === 'active' && fence.current();
    if (active) untracked(() => { void load(); });
    else if (timer) { clearTimeout(timer); timer = undefined; }
  });
  const statusKey = (): I18nKey | undefined => {
    const status = text(state()?.status);
    if (weixin) {
      const keys: Record<string, I18nKey> = { disconnected: 'assistants.weixin.status.disconnected', waiting: 'assistants.weixin.status.waiting', scanned: 'assistants.weixin.status.scanned', verify: 'assistants.weixin.status.verify', connected: 'assistants.weixin.status.connected', reconnecting: 'assistants.weixin.status.reconnecting', expired: 'assistants.weixin.status.expired', error: 'assistants.weixin.status.error', unsupported: 'assistants.weixin.status.unsupported', disabled: 'assistants.weixin.status.disabled' };
      return keys[status];
    }
    const keys: Record<string, I18nKey> = { disabled: 'assistants.channels.status.disabled', unsupported: 'assistants.channels.status.unsupported', disconnected: 'assistants.channels.status.disconnected', connecting: 'assistants.channels.status.connecting', connected: 'assistants.channels.status.connected', reconnecting: 'assistants.channels.status.reconnecting', error: 'assistants.channels.status.error' };
    return keys[status];
  };
  const field = (name: 'clientID' | 'secret' | 'ownerID') => t(`assistants.channels.field.${props.provider as Exclude<Channel, 'weixin'>}.${name}`);
  const canClose = () => !busy();
  return platform?.desktop === true ? <DesktopChannelDialog
    open={() => open()}
    provider={props.provider}
    canClose={canClose}
    onRequestClose={close}
    onClosed={props.onClosed}
    showSave={() => !unavailable() && !weixin}
    saveDisabled={() => busy() || discovering() || !clientID().trim() || !ownerID().trim() || needsSecret() && !secret().trim()}
    onSave={() => { void save(); }}
    loading={() => loading() && !state()}
  >
    <>
      <If when={!!statusKey()}><Text class="text-muted-foreground">{t(statusKey()!)}</Text></If>
      <If when={!!error() || !!state()?.error}><Text class="text-destructive">{t(errorKey(error() || text(state()?.error), weixin))}</Text></If>
      <If when={(!state() || !!error()) && !loading()}><Button testID="assistant-channel-refresh" class={action} disabled={busy() || discovering()} onPress={() => { void load(); }}><Text class="text-foreground">{t('assistants.actions.retry')}</Text></Button></If>
      <If when={!unavailable() && !weixin}>
        <SettingsGroup description={t(needsSecret() ? 'assistants.channels.field.secretRequired' : 'assistants.channels.field.secretKeep')}>
          <SettingsRow label={field('clientID')}><SettingsTextInput testID="assistant-channel-client" value={clientID()} disabled={busy()} autoCapitalize="none" autoCorrect={false} inputStyle={{ backgroundColor: desktopGlassInsetFill(), borderWidth: 0, borderRadius: 8 }} onChange={value => { cancelDiscovery(); clientID.set(value); ownerID.set(''); }} accessibilityLabel={field('clientID')} /></SettingsRow>
          <SettingsRow label={field('secret')} separated><SettingsTextInput testID="assistant-channel-secret" value={secret()} disabled={busy()} masked autoCapitalize="none" autoCorrect={false} inputStyle={{ backgroundColor: desktopGlassInsetFill(), borderWidth: 0, borderRadius: 8 }} onChange={value => { cancelDiscovery(); secret.set(value); }} accessibilityLabel={field('secret')} /></SettingsRow>
        </SettingsGroup>
        <SettingsField label={field('ownerID')} description={t('assistants.channels.field.ownerDescription')} descriptionPlacement="outside">
          <SettingsTextInput testID="assistant-channel-owner" value={ownerID()} disabled={busy()} autoCapitalize="none" autoCorrect={false} inputStyle={{ backgroundColor: desktopGlassInsetFill(), borderWidth: 0, borderRadius: 8 }} onChange={value => { cancelDiscovery(); ownerID.set(value); }} accessibilityLabel={field('ownerID')} />
        </SettingsField>
        <Text class="text-xs text-muted-foreground">{t(`assistants.channels.field.${props.provider as Exclude<Channel, 'weixin'>}.ownerHelp`)}</Text>
        <Button class={action} onPress={() => { void openHelp(); }}><Text class="text-foreground">{t('assistants.channels.field.ownerHelpLink')}</Text></Button>
        <If when={!ownerID().trim()}><Text class="text-xs text-muted-foreground">{t(discovering() ? 'assistants.channels.discovery.waiting' : 'assistants.channels.discovery.hint')}</Text><Button class={action} disabled={busy() || !discovering() && (!clientID().trim() || needsSecret() && !secret().trim())} onPress={() => { if (discovering()) cancelDiscovery(); else void discover(); }}><Text class="text-foreground">{t(discovering() ? 'settings.common.actions.cancel' : 'assistants.channels.discovery.start')}</Text></Button></If>
      </If>
      <If when={!unavailable() && weixin}>
        <If when={state()?.status !== 'connected' && state()?.status !== 'reconnecting' && !['waiting', 'scanned', 'verify'].includes(text(state()?.status))}><Button class={action} disabled={busy()} onPress={() => { void perform('/login', 'POST', { language: wireLanguage() }); }}><Text class="text-foreground">{t('assistants.weixin.connect')}</Text></Button></If>
        <If when={['waiting', 'scanned', 'verify'].includes(text(state()?.status))}><Text class="text-muted-foreground">{t('assistants.weixin.scan')}</Text><If when={!!qr()}><Image src={qr()} style={{ width: 224, height: 224, objectFit: 'contain', alignSelf: 'center' }} accessibilityLabel={t('assistants.weixin.qrAlt')} /></If></If>
        <If when={state()?.status === 'verify'}><SettingsField label={t('assistants.weixin.verify')}><SettingsTextInput value={code()} accessibilityLabel={t('assistants.weixin.verify')} inputStyle={{ backgroundColor: desktopGlassInsetFill(), borderWidth: 0, borderRadius: 8 }} onChange={value => code.set(value.replace(/\D/g, '').slice(0, 12))} /></SettingsField><Button class={action} disabled={busy() || code().length < 4} onPress={() => { void perform('/verify', 'POST', { code: code() }); }}><Text class="text-foreground">{t('assistants.weixin.verifySubmit')}</Text></Button></If>
      </If>
      <If when={!unavailable() && (state()?.configured === true || ['connected', 'reconnecting', 'waiting', 'scanned', 'verify'].includes(text(state()?.status)))}><Button class={action} disabled={busy() || discovering() || state()?.status === 'connecting'} onPress={() => { void perform('/retry', 'POST', weixin ? { language: wireLanguage() } : undefined); }}><Text class="text-foreground">{t('assistants.channels.actions.retry')}</Text></Button><Button class={action} disabled={busy() || discovering()} onPress={() => { void disconnect(); }}><Text class="text-destructive">{t(weixin ? 'assistants.weixin.disconnect' : 'assistants.channels.actions.disconnect')}</Text></Button></If>
      <If when={!unavailable() && weixin && ['expired', 'error'].includes(text(state()?.status))}><Button class={action} disabled={busy()} onPress={() => { void disconnect(); }}><Text class="text-destructive">{t('assistants.weixin.disconnect')}</Text></Button></If>
      <If when={!unavailable() && state()?.configured !== true && !['connected', 'reconnecting', 'waiting', 'scanned', 'verify'].includes(text(state()?.status))}><Each of={list(state()?.transferSources).filter(source => weixin || !clientID().trim() || source.clientID === clientID().trim())}>{source => <View class="gap-2"><Text class="text-muted-foreground">{t('assistants.weixin.transferFrom', { name: text(source().name) })}</Text><Button class={action} disabled={busy() || discovering()} onPress={() => { void transfer(source()); }}><Text class="text-foreground">{t('assistants.weixin.transfer')}</Text></Button></View>}</Each></If>
    </>
  </DesktopChannelDialog> : <NativeSheet open={open()} detents={[.85, 1]} popupClass="bg-background"
    closeOnSwipe={canClose()} closeOnBackdropPress={canClose()} closeOnEscape={canClose()}
    onOpenChange={event => { if (!event.open && canClose()) close(); }} onClose={props.onClosed}>
    <SettingsEditorSheetHeader title={t(titleKey(props.provider))} closeTestID="assistant-channel-close" onClose={close} closeDisabled={!canClose()} actions={
      <If when={!unavailable() && !weixin}><SettingsConfirmButton testID="assistant-channel-save" label={t('assistants.channels.actions.save')}
        disabled={busy() || discovering() || !clientID().trim() || !ownerID().trim() || needsSecret() && !secret().trim()} onPress={() => { void save(); }} /></If>
    } />
    <Scroll class="flex-1" contentStyle={settingsPageContent(safeArea().bottom)} keyboardShouldPersistTaps="handled">
    <If when={!!statusKey()}><Text class="text-muted-foreground">{t(statusKey()!)}</Text></If>
    <If when={!!error() || !!state()?.error}><Text class="text-destructive">{t(errorKey(error() || text(state()?.error), weixin))}</Text></If>
    <If when={(!state() || !!error()) && !loading()}><Button testID="assistant-channel-refresh" class={action} disabled={busy() || discovering()} onPress={() => { void load(); }}><Text class="text-foreground">{t('assistants.actions.retry')}</Text></Button></If>
    <If when={!unavailable() && !weixin}>
      <SettingsGroup description={t(needsSecret() ? 'assistants.channels.field.secretRequired' : 'assistants.channels.field.secretKeep')}>
        <SettingsRow label={field('clientID')}><SettingsTextInput testID="assistant-channel-client" value={clientID()} disabled={busy()} autoCapitalize="none" autoCorrect={false} onChange={value => { cancelDiscovery(); clientID.set(value); ownerID.set(''); }} accessibilityLabel={field('clientID')} /></SettingsRow>
        <SettingsRow label={field('secret')} separated><SettingsTextInput testID="assistant-channel-secret" value={secret()} disabled={busy()} masked autoCapitalize="none" autoCorrect={false} onChange={value => { cancelDiscovery(); secret.set(value); }} accessibilityLabel={field('secret')} /></SettingsRow>
      </SettingsGroup>
      <SettingsField label={field('ownerID')} description={t('assistants.channels.field.ownerDescription')} descriptionPlacement="outside">
        <SettingsTextInput testID="assistant-channel-owner" value={ownerID()} disabled={busy()} autoCapitalize="none" autoCorrect={false} onChange={value => { cancelDiscovery(); ownerID.set(value); }} accessibilityLabel={field('ownerID')} />
      </SettingsField>
      <Text class="text-xs text-muted-foreground">{t(`assistants.channels.field.${props.provider as Exclude<Channel, 'weixin'>}.ownerHelp`)}</Text>
      <Button class={action} onPress={() => { void openHelp(); }}><Text class="text-foreground">{t('assistants.channels.field.ownerHelpLink')}</Text></Button>
      <If when={!ownerID().trim()}><Text class="text-xs text-muted-foreground">{t(discovering() ? 'assistants.channels.discovery.waiting' : 'assistants.channels.discovery.hint')}</Text><Button class={action} disabled={busy() || !discovering() && (!clientID().trim() || needsSecret() && !secret().trim())} onPress={() => { if (discovering()) cancelDiscovery(); else void discover(); }}><Text class="text-foreground">{t(discovering() ? 'settings.common.actions.cancel' : 'assistants.channels.discovery.start')}</Text></Button></If>
    </If>
    <If when={!unavailable() && weixin}>
      <If when={state()?.status !== 'connected' && state()?.status !== 'reconnecting' && !['waiting', 'scanned', 'verify'].includes(text(state()?.status))}><Button class={action} disabled={busy()} onPress={() => { void perform('/login', 'POST', { language: wireLanguage() }); }}><Text class="text-foreground">{t('assistants.weixin.connect')}</Text></Button></If>
      <If when={['waiting', 'scanned', 'verify'].includes(text(state()?.status))}><Text class="text-muted-foreground">{t('assistants.weixin.scan')}</Text><If when={!!qr()}><Image src={qr()} style={{ width: 224, height: 224, objectFit: 'contain' }} accessibilityLabel={t('assistants.weixin.qrAlt')} /></If></If>
      <If when={state()?.status === 'verify'}><SettingsField label={t('assistants.weixin.verify')}><SettingsTextInput value={code()} accessibilityLabel={t('assistants.weixin.verify')} onChange={value => code.set(value.replace(/\D/g, '').slice(0, 12))} /></SettingsField><Button class={action} disabled={busy() || code().length < 4} onPress={() => { void perform('/verify', 'POST', { code: code() }); }}><Text class="text-foreground">{t('assistants.weixin.verifySubmit')}</Text></Button></If>
    </If>
    <If when={!unavailable() && (state()?.configured === true || ['connected', 'reconnecting', 'waiting', 'scanned', 'verify'].includes(text(state()?.status)))}><Button class={action} disabled={busy() || discovering() || state()?.status === 'connecting'} onPress={() => { void perform('/retry', 'POST', weixin ? { language: wireLanguage() } : undefined); }}><Text class="text-foreground">{t('assistants.channels.actions.retry')}</Text></Button><Button class={action} disabled={busy() || discovering()} onPress={() => { void disconnect(); }}><Text class="text-destructive">{t(weixin ? 'assistants.weixin.disconnect' : 'assistants.channels.actions.disconnect')}</Text></Button></If>
    <If when={!unavailable() && weixin && ['expired', 'error'].includes(text(state()?.status))}><Button class={action} disabled={busy()} onPress={() => { void disconnect(); }}><Text class="text-destructive">{t('assistants.weixin.disconnect')}</Text></Button></If>
    <If when={!unavailable() && state()?.configured !== true && !['connected', 'reconnecting', 'waiting', 'scanned', 'verify'].includes(text(state()?.status))}><Each of={list(state()?.transferSources).filter(source => weixin || !clientID().trim() || source.clientID === clientID().trim())}>{source => <View class="gap-2"><Text class="text-muted-foreground">{t('assistants.weixin.transferFrom', { name: text(source().name) })}</Text><Button class={action} disabled={busy() || discovering()} onPress={() => { void transfer(source()); }}><Text class="text-foreground">{t('assistants.weixin.transfer')}</Text></Button></View>}</Each></If>
    </Scroll>
    <If when={loading() && !state()}><SettingsSheetLoading /></If>
  </NativeSheet>;
}
