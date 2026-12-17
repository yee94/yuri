import { cleanup, effect, Image, lifecycle, locale, openUrl, platform, reduceMotion, safeArea, Scroll, signal, Text, token, untracked, View, type JSX } from 'nsh';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { DESKTOP_BTN_TRANSITION, DESKTOP_SOLID_ACTIVE_STYLE, DesktopModalOverlay } from './desktop-motion';
import { desktopGlassDividerColor, desktopGlassHoverFill, desktopGlassInsetFill, desktopGlassModalStyle, desktopPalette } from './desktop-theme';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { admitAssistantMutation, assistantRequest, assistantURL, type AssistantFence } from './assistants-core';
import { language, t } from './i18n';
import { Icon } from './Icon';
import { errMsg, list, record, text, type Row } from './model';
import { createScopeLane, createStore, createTimeout } from './kit';
import { assistantQRSvg } from './assistants-qr';
import { NativeSheet } from './native-sheet';
import { SettingsConfirmButton, SettingsEditorSheetHeader, SettingsField, SettingsGroup, SettingsRow, SettingsSheetLoading, SettingsTextInput, settingsAction, settingsPageContent } from './settings-controls';
import wechatMark from './assets/brand/channels/wechat.svg';
import wecomMark from './assets/brand/channels/wecom.svg';
import feishuMark from './assets/brand/channels/feishu.svg';
import dingtalkMark from './assets/brand/channels/dingtalk.svg';

type Channel = 'weixin' | 'wecom' | 'feishu' | 'dingtalk';
const channels: Channel[] = ['weixin', 'wecom', 'feishu', 'dingtalk'];
const channelRows: readonly (readonly Channel[])[] = [['weixin', 'wecom'], ['feishu', 'dingtalk']];
const marks = { weixin: wechatMark, wecom: wecomMark, feishu: feishuMark, dingtalk: dingtalkMark };
const wireLanguage = () => language() === 'system' ? locale() : language();
const helpURLs = { wecom: 'https://github.com/WecomTeam/aibot-node-sdk#basemessage消息体基础结构', feishu: 'https://open.feishu.cn/document/server-docs/contact-v3/user/batch_get_id', dingtalk: 'https://open.dingtalk.com/document/dingstart/robot-receive-message' };
const titleKey = (p: Channel): I18nKey => p === 'weixin' ? 'assistants.weixin.title' : `assistants.channels.${p}.title`;
const errorRules: ReadonlyArray<[RegExp, string, boolean?]> = [
  [/binding_changed/, 'assistants.weixin.error.bindingChanged'], [/account_in_use|already_bound/, '.accountInUse'], [/auth_expired/, '.authExpired'],
  [/delivery_unknown/, '.deliveryUnknown'], [/reply_unavailable/, 'assistants.weixin.error.replyUnavailable', true], [/channel_in_use/, '.channelInUse'],
  [/connection_replaced/, 'assistants.channels.error.connectionReplaced'], [/auth_failed|invalid_credentials|unauthorized/, 'assistants.channels.error.invalidCredentials'], [/discovery_timeout/, 'assistants.channels.discovery.timeout'],
];
const errorKey = (err: string, weixin: boolean): I18nKey => {
  const ns = weixin ? 'assistants.weixin.error' : 'assistants.channels.error', hit = errorRules.find(([re, , wx]) => (!wx || weixin) && re.test(err));
  return (hit ? (hit[1].startsWith('.') ? `${ns}${hit[1]}` : hit[1]) : `${ns}.generic`) as I18nKey;
};
const channelListBadge = (provider: Channel, raw: Row | undefined): { tone: 'error' | 'connected' | 'pending'; key: I18nKey } | null => {
  const st = text(raw?.status), err = text(raw?.error);
  if ((!st || st === 'disconnected' || st === 'disabled' || st === 'unsupported') && !err) return null;
  if (st === 'error' || st === 'expired' || !!err) {
    return { tone: 'error', key: provider === 'weixin' && st === 'expired' ? 'assistants.weixin.status.expired' : 'assistants.channels.status.error' };
  }
  if (st === 'connected') return { tone: 'connected', key: 'assistants.channels.status.connected' };
  if (st === 'connecting' || st === 'reconnecting' || ['pairing', 'waiting', 'scanned', 'verify'].includes(st)) {
    return { tone: 'pending', key: provider === 'weixin' ? 'assistants.weixin.status.reconnecting' : st === 'connecting' ? 'assistants.channels.status.connecting' : 'assistants.channels.status.reconnecting' };
  }
  return null;
};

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
  const closeTimer = createTimeout();
  effect(() => {
    const isOpen = props.open();
    if (isOpen) { wasOpen = true; return; }
    if (!wasOpen || closedNotified) return;
    const finish = () => {
      if (closedNotified) return;
      closedNotified = true;
      props.onClosed();
    };
    if (reduceMotion()) { finish(); return; }
    closeTimer.schedule(finish, 160);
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
          height: props.provider === 'weixin' ? 460 : 520,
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
            <SettingsConfirmButton
              testID="assistant-channel-save"
              label={t('assistants.channels.actions.save')}
              disabled={props.saveDisabled()}
              onPress={props.onSave}
            />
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
          testID="assistant-channel-body"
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
  const liveStatuses = signal<Partial<Record<Channel, Row>>>({});
  let lastBotID = text(props.bot.id);
  effect(() => {
    const id = text(props.bot.id);
    if (id !== lastBotID) { lastBotID = id; liveStatuses.set({}); }
  });
  const badgeFor = (provider: Channel) => channelListBadge(provider, liveStatuses()[provider] ?? record(record(props.bot.channels)[provider]));
  const recordStatus = (provider: Channel, value: Row) => { liveStatuses.set({ ...liveStatuses(), [provider]: value }); };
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
                    {provider => {
                      const badge = () => badgeFor(provider());
                      return (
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
                          <If when={!!badge()}>
                            {() => (
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: badge()!.tone === 'error' ? p().error : badge()!.tone === 'connected' ? p().success : p().mutedForeground }} />
                                <Text testID={`assistant-channel-status-${provider()}`} style={{ fontSize: 11.5, color: badge()!.tone === 'error' ? p().error : p().mutedForeground }}>{t(badge()!.key)}</Text>
                              </View>
                            )}
                          </If>
                          <Icon name="arrow-right-s" size={15} color={p().mutedForeground} />
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </SettingsRow>
      </SettingsGroup>
      <Each of={selected() ? [selected()!] : []}>{provider => <ChannelPanel bot={props.bot} provider={provider()} active={props.active} onStatus={value => recordStatus(provider(), value)} onClosed={() => selected.set(null)} />}</Each>
    </>;
  }
  return <>
    <SettingsGroup label={t('assistants.channels.title')}>
      <Each of={channels}>{(provider, index) => {
        const badge = () => badgeFor(provider());
        return <SettingsRow layout="flush" separated={index() > 0}>
          <Button testID={`assistant-channel-${provider()}`} class="flex-row items-center active:bg-accent" style={{ ...nativeDensity().settings.row, ...nativeDensity().settings.rowColumns }} accessibilityLabel={t(titleKey(provider()))} onPress={() => { if (!selected()) selected.set(provider()); }}>
            <Image src={marks[provider()]} style={{ width: 22, height: 22, objectFit: 'contain' }} />
            <Text class="flex-1 min-w-0 text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), lineHeight: 22 }}>{t(titleKey(provider()))}</Text>
            <If when={!!badge()}>
              {() => (
                <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
                  <View class="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: badge()!.tone === 'error' ? token('destructive') : badge()!.tone === 'connected' ? token('success') : token('muted-foreground') }} />
                  <Text testID={`assistant-channel-status-${provider()}`} class={badge()!.tone === 'error' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{t(badge()!.key)}</Text>
                </View>
              )}
            </If>
            <Icon name="arrow-right-s" size={16} color={token('muted-foreground')} />
          </Button>
        </SettingsRow>;
      }}</Each>
    </SettingsGroup>
    <Each of={selected() ? [selected()!] : []}>{provider => <ChannelPanel bot={props.bot} provider={provider()} active={props.active} onStatus={value => recordStatus(provider(), value)} onClosed={() => selected.set(null)} />}</Each>
  </>;
}

function ChannelPanel(props: { bot: Row; provider: Channel; onClosed: () => void; onStatus?: (value: Row) => void; active?: boolean }) {
  const open = signal(true), weixin = props.provider === 'weixin', desktop = platform?.desktop === true;
  const pairingStatuses = ['pairing', 'waiting', 'scanned', 'verify'];
  const validStatuses = weixin ? ['disconnected', ...pairingStatuses, 'connected', 'reconnecting', 'expired', 'error', 'unsupported', 'disabled'] : ['disconnected', 'connecting', 'connected', 'reconnecting', 'error', 'disabled', 'unsupported'];
  const lane = createScopeLane({ active: () => open() && props.active !== false }), pollTimer = createTimeout();
  const discoveryTimer = createTimeout();
  const [ui, setUi] = createStore({ state: null as Row | null, error: '', busy: false, loading: false, discovering: false, code: '', qr: '' });
  const clientID = signal(''), secret = signal(''), ownerID = signal('');
  const state = ui.state, error = ui.error, busy = ui.busy, loading = ui.loading;
  type PendingWrite = { suffix: string; method: string; body?: Row; acknowledged: boolean; fields?: { clientID: string; ownerID: string; secret: string; code: string } };
  let seeded = false, seq = 0, discoverySeq = 0;
  let stopDiscovery: (() => void) | undefined;
  // Keep the original write across lease replacement. GET never proves a secret
  // update without its ACK, and recovery must not replay that update.
  let pending: PendingWrite | null = null;
  lane.onRetire(() => { seq++; discoverySeq++; stopDiscovery = undefined; setUi({ busy: false, discovering: false, loading: false }); pollTimer.clear(); discoveryTimer.clear(); });
  effect(() => { if (!lane.displayCurrent()) { discoverySeq++; clientID.set(''); secret.set(''); ownerID.set(''); setUi({ code: '', qr: '' }); pending = null; } });
  cleanup(() => { seq++; discoverySeq++; secret.set(''); setUi({ code: '', qr: '' }); });
  const path = assistantURL(text(props.bot.id), weixin ? '/weixin' : `/channels/${props.provider}`);
  const unavailable = () => !lane.current() || !state() || state()?.status === 'disabled' || state()?.status === 'unsupported';
  const needsSecret = () => state()?.hasSecret !== true || text(state()?.clientID) !== clientID().trim();
  const schedule = () => {
    pollTimer.clear();
    if (!lane.current() || lifecycle() !== 'active') return;
    const st = text(state()?.status), delay = (pairingStatuses.includes(st) || st === 'connecting') ? 2000 : ['connected', 'reconnecting'].includes(st) ? 15000 : 0;
    if (delay) pollTimer.schedule(() => { if (lane.current()) { if (lifecycle() === 'active') void load(); else schedule(); } }, delay);
  };
  function accept(value: Row, replaceFields = false) {
    const status = text(value.status);
    if (!validStatuses.includes(status) || (!weixin && status !== 'unsupported' && (value.provider !== props.provider || typeof value.configured !== 'boolean' || value.configured && typeof value.hasSecret !== 'boolean'))) throw new Error('invalid_response');
    let qr = '';
    if (weixin && pairingStatuses.includes(status) && text(value.qrCode)) {
      try { qr = 'data:image/svg+xml,' + encodeURIComponent(assistantQRSvg(text(value.qrCode))); }
      catch { value = { ...value, error: 'invalid_response' }; }
    }
    setUi({ state: value, qr });
    props.onStatus?.(value);
    if (!seeded || replaceFields) { clientID.set(text(value.clientID)); ownerID.set(text(value.ownerID)); seeded = true; }
    if (replaceFields) { secret.set(''); setUi('code', ''); }
    schedule();
  }
  async function load(replaceFields = false, duringWrite = false, captured?: AssistantFence) {
    if (!lane.current() || busy() && !duringWrite || lifecycle() !== 'active') return;
    const op = captured ?? lane.capture(), attempt = ++seq; setUi('loading', true);
    try {
      const value = await assistantRequest(op, path);
      if (!op.current() || attempt !== seq) return;
      const transferred = pending?.suffix === '/transfer' && pending.acknowledged && value.configured === true, f = transferred ? pending?.fields : undefined;
      // An explicit transfer adopts its fields, unless the user has since edited
      // the retained draft while its acknowledged write was awaiting a GET.
      const adopt = !!f && f.clientID === clientID() && f.ownerID === ownerID() && f.secret === secret() && f.code === ui.code();
      accept(value, replaceFields || adopt); setUi('error', '');
      if (pending) {
        const matches = pending.method === 'PUT' && value.configured === true && value.clientID === pending.body?.clientID && value.ownerID === pending.body?.ownerID;
        const disconnected = pending.method === 'DELETE' && (weixin || value.configured === false) && value.status === 'disconnected';
        const refreshedAction = pending.method === 'POST' && pending.suffix !== '/transfer';
        if (transferred || (matches && (pending.acknowledged || !pending.body?.clientSecret)) || disconnected || refreshedAction) pending = null;
        else setUi('error', 'delivery_unknown');
      }
    } catch (failure) {
      if (!op.current() || attempt !== seq) return;
      const st = record(failure).status;
      if (st === 404 || st === 501) accept({ status: 'unsupported' }); else { setUi('error', errMsg(failure)); schedule(); }
    } finally { if (op.current() && attempt === seq) setUi('loading', false); }
  }
  const cancelDiscovery = () => {
    discoverySeq++;
    discoveryTimer.clear();
    stopDiscovery?.();
    stopDiscovery = undefined;
    setUi('discovering', false);
  };
  const close = () => { cancelDiscovery(); open.set(false); };
  async function perform(suffix: string, method: string, body?: Row, closeAfter = false) {
    if (busy() || ui.discovering() || !lane.current()) return;
    if (pending) { await load(); return; }
    const captured = lane.capture(), fields = suffix === '/transfer' ? { clientID: clientID(), ownerID: ownerID(), secret: secret(), code: ui.code() } : undefined;
    setUi({ busy: true, error: '' }); pollTimer.clear(); seq++;
    try {
      await admitAssistantMutation(captured); if (!captured.current()) return;
      if (unavailable()) throw new Error('assistant_disabled');
      const mutation: PendingWrite = pending = { suffix, method, body, acknowledged: false, fields };
      const res = await assistantRequest(captured, path + suffix, method, body); if (!captured.current()) return;
      mutation.acknowledged = true;
      if (!text(res.status)) { await load(false, true, captured); if (!captured.current() || pending) return; }
      else { accept(res, suffix === '/transfer' || method === 'DELETE'); pending = null; }
      if (suffix === '/verify') setUi('code', '');
      if (closeAfter && state()?.configured === true) {
        secret.set('');
        if (!state()?.error && state()?.status !== 'error') open.set(false);
      }
    } catch (failure) {
      if (captured.current()) {
        const status = record(failure).status;
        if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) pending = null;
        setUi('error', errMsg(failure));
        if (weixin) schedule();
      }
    }
    finally { if (captured.current()) { setUi({ loading: false, busy: false }); schedule(); } }
  }
  const confirm = async (title: string, description: string, id: string, label: string, destructive = false) => {
    if (!lane.current()) return false;
    const cap = lane.capture(), ans = await showNativeConfirm({ title, description, actions: [{ id: 'cancel', role: 'cancel', label: t('settings.common.actions.cancel') }, { id, label, ...(destructive ? { role: 'destructive' as const } : {}) }] });
    return cap.current() && ans.action === id;
  };
  const save = async () => { if (lane.current() && clientID().trim() && ownerID().trim() && (!needsSecret() || secret().trim()) && !ui.discovering()) await perform('', 'PUT', { clientID: clientID().trim(), ownerID: ownerID().trim(), ...(secret() ? { clientSecret: secret() } : {}), language: wireLanguage() }, true); };
  const disconnect = async () => { const label = t(weixin ? 'assistants.weixin.disconnect' : 'assistants.channels.actions.confirmDisconnect'); if (await confirm(label, t('assistants.channels.disconnectWarning'), 'remove', label, true)) await perform('', 'DELETE'); };
  const discover = async () => {
    if (busy() || ui.discovering() || unavailable() || !clientID().trim() || needsSecret() && !secret().trim()) return;
    const cap = lane.capture(), attempt = ++discoverySeq;
    const current = () => cap.current() && attempt === discoverySeq;
    const finish = (error = '') => {
      if (!current()) return;
      stopDiscovery = undefined;
      setUi({ discovering: false, error });
    };
    setUi({ discovering: true, error: '' });
    try {
      await admitAssistantMutation(cap);
      if (!current()) return;
      const res = await assistantRequest(cap, path + '/discovery', 'POST', { clientID: clientID().trim(), ...(secret() ? { clientSecret: secret() } : {}) });
      const id = text(res.id);
      if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('invalid_response');
      const target = `${path}/discovery/${id}`;
      const stop = () => { if (cap.current()) void assistantRequest(cap, target, 'DELETE').catch(() => {}); };
      if (!current()) { stop(); return; }
      stopDiscovery = stop;
      const read = async () => {
        if (!current()) return;
        try {
          const result = await assistantRequest(cap, target);
          if (!current()) return;
          if (result.status === 'waiting') {
            discoveryTimer.schedule(() => { void read(); }, 1500);
          } else if (result.status === 'found' && text(result.ownerID).trim()) {
            ownerID.set(text(result.ownerID));
            finish();
          } else {
            finish(text(result.error) || 'invalid_response');
          }
        } catch (failure) {
          if (current()) { stop(); finish(errMsg(failure)); }
        }
      };
      await read();
    } catch (failure) { finish(errMsg(failure)); }
  };
  const transfer = async (source: Row) => {
    const rev = text(source.revision), sourceID = text(source.assistantID);
    if (!(await confirm(t('assistants.weixin.transfer'), t('assistants.weixin.transferWarning'), 'transfer', t('assistants.weixin.transferConfirm'))) || ui.discovering()) return;
    if (!list(state()?.transferSources).some(i => i.assistantID === sourceID && i.revision === rev)) { setUi('error', 'binding_changed'); return; }
    await perform('/transfer', 'POST', { sourceAssistantID: sourceID, revision: rev, ...(weixin ? { language: wireLanguage() } : {}) });
  };
  const openHelp = async () => { if (!lane.current() || weixin) return; const cap = lane.capture(); try { if (!(await openUrl(helpURLs[props.provider as Exclude<Channel, 'weixin'>])).opened && cap.current()) setUi('error', 'channel_error'); } catch { if (cap.current()) setUi('error', 'channel_error'); } };
  effect(() => { if (lifecycle() === 'active' && lane.current()) untracked(() => { void load(); }); else pollTimer.clear(); });
  const statusKey = (): I18nKey | undefined => { const st = text(state()?.status); return validStatuses.includes(st) ? (`assistants.${weixin ? 'weixin' : 'channels'}.status.${st === 'pairing' ? 'waiting' : st}` as I18nKey) : undefined; };
  const field = (name: 'clientID' | 'secret' | 'ownerID') => t(`assistants.channels.field.${props.provider as Exclude<Channel, 'weixin'>}.${name}`);
  const canClose = () => !busy();
  const pairing = () => weixin && pairingStatuses.includes(text(state()?.status));
  const bound = () => weixin && ['connected', 'reconnecting'].includes(text(state()?.status));
  const btn = (label: string, onPress: () => void, opts: { disabled?: boolean; destructive?: boolean; testID?: string } = {}) => <Button testID={opts.testID} class={settingsAction} disabled={opts.disabled} onPress={onPress}><Text class={opts.destructive ? 'text-destructive' : 'text-foreground'}>{label}</Text></Button>;
  const desktopInputStyle = () => desktop ? { backgroundColor: desktopGlassInsetFill(), borderWidth: 0, borderRadius: 8 } : undefined;
  const channelInput = (key: 'clientID' | 'secret' | 'ownerID', testID: string, value: () => string, onChange: (v: string) => void, masked = false) => <SettingsTextInput testID={testID} value={value()} disabled={busy()} masked={masked} autoCapitalize="none" autoCorrect={false} inputStyle={desktopInputStyle()} accessibilityLabel={field(key)} onChange={v => { cancelDiscovery(); onChange(v); }} />;
  const saveDisabled = () => busy() || ui.discovering() || !clientID().trim() || !ownerID().trim() || needsSecret() && !secret().trim();
  const canReconnect = () => !unavailable() && (!weixin && state()?.configured === true || bound() && !!state()?.error && !['auth_expired', 'channel_in_use'].includes(text(state()?.error)));
  const reconnectUrgent = () => canReconnect() && (state()?.status === 'error' || !!state()?.error);
  const reconnectButton = () => btn(t('assistants.channels.actions.retry'), () => { void perform(weixin ? '/retry' : '/connect', 'POST'); }, { testID: 'assistant-channel-reconnect', disabled: busy() || ui.discovering() || state()?.status === 'connecting' });
  const body = () => <>
    <If when={!!statusKey()}><Text class="text-muted-foreground">{t(statusKey()!)}</Text></If>
    <If when={!!error() || !!state()?.error}><Text class="text-destructive">{t(errorKey(error() || text(state()?.error), weixin))}</Text></If>
    <If when={reconnectUrgent()}>{reconnectButton()}</If>
    <If when={(!state() || !!error()) && !loading()}>{btn(t('assistants.actions.retry'), () => { void load(); }, { testID: 'assistant-channel-refresh', disabled: busy() || ui.discovering() })}</If>
    <If when={!unavailable()}>
      <If when={!weixin} else={<>
        <Text class="text-muted-foreground">{t('assistants.weixin.description')}</Text>
        <If when={!pairing() && !bound()}>{btn(t('assistants.weixin.connect'), () => { void perform('/login', 'POST', { language: wireLanguage() }); }, { testID: 'assistant-weixin-connect', disabled: busy() })}</If>
        <If when={pairing()}><Text class="text-muted-foreground">{t('assistants.weixin.scan')}</Text><If when={!!ui.qr()}><Image testID="assistant-weixin-qr" src={ui.qr()} style={{ width: 224, height: 224, objectFit: 'contain', ...(desktop ? { alignSelf: 'center' as const } : {}) }} accessibilityLabel={t('assistants.weixin.qrAlt')} /></If></If>
        <If when={state()?.status === 'verify'}><SettingsField label={t('assistants.weixin.verify')}><SettingsTextInput value={ui.code()} accessibilityLabel={t('assistants.weixin.verify')} inputStyle={desktopInputStyle()} onChange={v => setUi('code', v.replace(/\D/g, '').slice(0, 12))} /></SettingsField>{btn(t('assistants.weixin.verifySubmit'), () => { void perform('/verify', 'POST', { code: ui.code() }); }, { disabled: busy() || ui.code().length < 4 })}</If>
      </>}>
        <SettingsGroup description={t(needsSecret() ? 'assistants.channels.field.secretRequired' : 'assistants.channels.field.secretKeep')}>
          <SettingsRow label={field('clientID')}>{channelInput('clientID', 'assistant-channel-client', clientID, v => { clientID.set(v); ownerID.set(''); })}</SettingsRow>
          <SettingsRow label={field('secret')} separated>{channelInput('secret', 'assistant-channel-secret', secret, v => secret.set(v), true)}</SettingsRow>
        </SettingsGroup>
        <SettingsField label={field('ownerID')} description={t('assistants.channels.field.ownerDescription')} descriptionPlacement="outside">{channelInput('ownerID', 'assistant-channel-owner', ownerID, v => ownerID.set(v))}</SettingsField>
        <Text class="text-xs text-muted-foreground">{t(`assistants.channels.field.${props.provider as Exclude<Channel, 'weixin'>}.ownerHelp`)}</Text>
        {btn(t('assistants.channels.field.ownerHelpLink'), () => { void openHelp(); })}
        <If when={!ownerID().trim()}><Text class="text-xs text-muted-foreground">{t(ui.discovering() ? 'assistants.channels.discovery.waiting' : 'assistants.channels.discovery.hint')}</Text>{btn(t(ui.discovering() ? 'settings.common.actions.cancel' : 'assistants.channels.discovery.start'), () => { if (ui.discovering()) cancelDiscovery(); else void discover(); }, { disabled: busy() || !ui.discovering() && (!clientID().trim() || needsSecret() && !secret().trim()) })}</If>
      </If>
      <If when={canReconnect() && !reconnectUrgent()}>{reconnectButton()}</If>
      <If when={pairing()}>{btn(t('settings.common.actions.cancel'), () => { void perform('/login', 'DELETE'); }, { testID: 'assistant-weixin-cancel', disabled: busy() })}</If>
      <If when={state()?.configured === true || bound()}>{btn(t(weixin ? 'assistants.weixin.disconnect' : 'assistants.channels.actions.disconnect'), () => { void disconnect(); }, { disabled: busy() || ui.discovering(), destructive: true })}</If>
      <If when={weixin && ['expired', 'error'].includes(text(state()?.status))}>{btn(t('assistants.weixin.disconnect'), () => { void disconnect(); }, { disabled: busy(), destructive: true })}</If>
      <If when={state()?.configured !== true && !pairing() && !bound()}><Each of={list(state()?.transferSources).filter(s => weixin || !clientID().trim() || s.clientID === clientID().trim())}>{source => <View class="gap-2"><Text class="text-muted-foreground">{t('assistants.weixin.transferFrom', { name: text(source().name) })}</Text>{btn(t('assistants.weixin.transfer'), () => { void transfer(source()); }, { disabled: busy() || ui.discovering() })}</View>}</Each></If>
    </If>
  </>;
  if (desktop) {
    return <DesktopChannelDialog
      open={() => open()}
      provider={props.provider}
      canClose={canClose}
      onRequestClose={close}
      onClosed={props.onClosed}
      showSave={() => !unavailable() && !weixin}
      saveDisabled={saveDisabled}
      onSave={() => { void save(); }}
      loading={() => loading() && !state()}
    >{body()}</DesktopChannelDialog>;
  }
  return <NativeSheet open={open()} detents={[.85, 1]} popupClass="bg-background" closeOnSwipe={canClose()} closeOnBackdropPress={canClose()} closeOnEscape={canClose()} onOpenChange={e => { if (!e.open && canClose()) close(); }} onClose={props.onClosed}>
    <SettingsEditorSheetHeader title={t(titleKey(props.provider))} closeTestID="assistant-channel-close" onClose={close} closeDisabled={!canClose()} actions={<If when={!unavailable() && !weixin}><SettingsConfirmButton testID="assistant-channel-save" label={t('assistants.channels.actions.save')} disabled={saveDisabled()} onPress={() => { void save(); }} /></If>} />
    <Scroll class="flex-1" contentStyle={settingsPageContent(safeArea().bottom)} keyboardShouldPersistTaps="handled">{body()}</Scroll>
    <If when={loading() && !state()}><SettingsSheetLoading /></If>
  </NativeSheet>;
}
