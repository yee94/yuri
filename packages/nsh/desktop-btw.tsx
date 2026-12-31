import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  keymap,
  openUrl,
  platform,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type InputRef,
  type ScrollRef,
} from 'nsh';
import { Button, Input } from 'nsh/base';
import { formatTurnDuration } from '../ui/src/components/chat/message/turnDurationFormat';
import { nativeChatTextStyle } from './appearance';
import { nativeSessionUserBubbleStyle } from './assistants-send-flight';
import { nativeMarkdownLink } from './attachment-presentation';
import { createChatSessionLinkOpener } from './deep-links';
import { NativeConversationQuoteChips } from './chat-btw';
import { nativeBtwQuestion, type BtwState, type BtwTurn } from './chat-btw-model';
import { NativeModelLogo } from './chat-identity';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeConversationMessageText, NativeMessageText } from './message-text';
import type { ChatTarget } from './model';
import { sameRuntimeScope } from './runtime-scope';
import { parseLoopbackHttpUrl } from './desktop-browser-url';
import { useDesktopWindowActions } from './desktop-state';
import { app } from './state';
import { nativeAssistantMarkdownTextStyle, nativeTranscriptMarkdownStyles } from './transcript-body-markdown';
import { formatAbsoluteMessageTimestamp } from './transcript-time-core';
import { NativeTurnMetrics } from './transcript-tools-turn';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SEND_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopSpinner,
  desktopSendButtonHoverStyle,
} from './desktop-motion';
import { useDesktopWindowState, type DesktopContextTab } from './desktop-state';
import { desktopPalette } from './desktop-theme';
import {
  getDesktopBtwEntry,
  getOrCreateDesktopBtwEntry,
  type DesktopBtwEntry,
} from './desktop-btw-core';

export * from './desktop-btw-core';

function DesktopBtwTurnRow(props: {
  turn: BtwTurn;
  active: boolean;
  onRetry?: () => void;
  onOpenLink?: (href: string) => void;
}) {
  const p = () => desktopPalette();
  const copied = signal(false);
  const replyHovered = signal(false);
  const turn = () => props.turn;

  effect(() => {
    turn().answer;
    copied.set(false);
  });

  const copyAnswer = async () => {
    const answer = untracked(turn).answer;
    if (!props.active || !answer) return;
    try {
      await Clipboard.writeText(answer);
      if (props.active && answer === untracked(turn).answer) copied.set(true);
    } catch {
      // Preserve native text selection fallback when clipboard write fails.
    }
  };

  return (
    <View testID={`desktop-btw-turn-${turn().id}`} style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
        <View
          style={{
            ...nativeSessionUserBubbleStyle(),
            maxWidth: '88%',
            borderRadius: 14,
            paddingHorizontal: 12,
            paddingVertical: 8,
          }}
        >
          <NativeConversationMessageText
            markdown={nativeBtwQuestion(turn())}
            selectable
            links={props.onOpenLink ? 'report' : 'open'}
            onLinkPress={e => props.onOpenLink?.(e.url)}
            style={nativeChatTextStyle('user')}
            styles={nativeTranscriptMarkdownStyles('user')}
            codeBlockActions={[{ id: 'copy' }]}
          />
        </View>
      </View>

      <If when={turn().status === 'pending'}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <DesktopSpinner name="loader-4" size={14} color={p().mutedForeground} spinning={props.active} />
          <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('chat.btw.pending')}</Text>
        </View>
      </If>

      <If when={turn().status === 'failed'}>
        <Text role="alert" style={{ fontSize: 12, color: p().mutedForeground }}>
          {t('chat.btw.failed')}
        </Text>
      </If>

      <If when={turn().status === 'cancelled'}>
        <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('chat.btw.cancelled')}</Text>
      </If>

      <View
        style={{ gap: 8 }}
        onMouseEnter={() => replyHovered.set(true)}
        onMouseLeave={() => replyHovered.set(false)}
      >
        <If when={!!turn().answer}>
          <NativeMessageText
            markdown={turn().answer}
            selectable
            links={props.onOpenLink ? 'report' : 'open'}
            onLinkPress={e => props.onOpenLink?.(e.url)}
            style={nativeAssistantMarkdownTextStyle()}
            styles={nativeTranscriptMarkdownStyles('assistant')}
            codeBlockActions={[{ id: 'copy' }]}
          />
        </If>

        <If when={turn().status !== 'pending' && (!!turn().answer || !!props.onRetry)}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <If when={!!turn().answer}>
              <Button
                testID={`desktop-btw-copy-${turn().id}`}
                disabled={!props.active}
                accessibilityLabel={
                  copied() ? t('chat.messageBody.shellCommand.copied') : t('chat.messageBody.actions.copyMessage')
                }
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => {
                  void copyAnswer();
                }}
              >
                <Icon name={copied() ? 'check' : 'file-copy'} size={14} color={p().mutedForeground} />
              </Button>
            </If>

            <If when={!!props.onRetry}>
              <Button
                testID={`desktop-btw-retry-${turn().id}`}
                disabled={!props.active}
                accessibilityLabel={t('contextPanel.preview.actions.retry')}
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={() => props.onRetry?.()}
              >
                <Icon name="refresh" size={14} color={p().mutedForeground} />
              </Button>
            </If>

            <NativeTurnMetrics
              messageID={`btw-${turn().id}`}
              duration={
                turn().durationMs === undefined
                  ? undefined
                  : formatTurnDuration(turn().durationMs!) ?? undefined
              }
              timestamp={
                turn().answer && typeof turn().completedAt === 'number' && turn().completedAt! > 0
                  ? formatAbsoluteMessageTimestamp(turn().completedAt!) || undefined
                  : undefined
              }
              timestampVisible={replyHovered()}
            />
          </View>
        </If>
      </View>
    </View>
  );
}

/**
 * Desktop Workbench tab for the side-question (`btw`) conversation, aligned with
 * WebView `BtwPanel.tsx` and sharing `chat-btw-model.ts` with mobile NSH.
 */
export function DesktopBtwTabContent(props: {
  tab: Extract<DesktopContextTab, { kind: 'btw' }>;
  active: () => boolean;
}) {
  const { desktopOpenBrowserTab, desktopOpenFileAtLocation, desktopOpenSession, desktopShowToast } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const win = useDesktopWindowState();
  let scrollRef: ScrollRef | undefined;
  let inputRef: InputRef | null = null;
  let following = true;

  const entry = computed<DesktopBtwEntry | null>(() => {
    const runtime = app.runtimeScope();
    const { sessionId, directory, remote } = props.tab;
    const existing = getDesktopBtwEntry(sessionId, win.windowId, remote);
    if (!runtime || !existing) return null;
    if (sameRuntimeScope(existing.runtime, runtime) && existing.remote?.scopeGeneration === remote?.scopeGeneration && existing.directory === directory) return existing;
    return untracked(() =>
      getOrCreateDesktopBtwEntry({
        windowId: win.windowId,
        sessionId, directory, remote,
        runtime,
      }),
    );
  });

  const btwState = computed<BtwState | null>(() => {
    const current = entry();
    if (!current) return null;
    current.revision();
    return current.owner.snapshot();
  });

  const turns = computed<readonly BtwTurn[]>(() => btwState()?.turns ?? []);
  const quotes = computed<readonly string[]>(() => btwState()?.quotes ?? []);
  const draft = () => btwState()?.draft ?? '';
  const pending = () => turns().some(turn => turn.status === 'pending');
  const latest = () => turns().at(-1);
  const canSend = () => props.active() && !pending() && draft().trim().length > 0;
  const model = () => entry()?.model();

  effect(() => {
    const current = entry();
    const isActive = props.active();
    const nonce = current ? current.focusNonce() : 0;
    if (!isActive || !current) return;
    void nonce;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (untracked(props.active)) inputRef?.focus();
      });
    } else {
      inputRef?.focus();
    }
  });

  const inputFocused = signal(false);

  const submit = () => {
    const current = untracked(entry);
    if (!current || !props.active() || pending()) return;
    const action = current.owner.capture();
    if (current.owner.submit(action)) {
      following = true;
      scrollRef?.scrollToEnd({ animated: !reduceMotion() });
    }
  };

  effect(() => {
    if (!props.active() || !inputFocused() || pending()) return;
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(
      keymap.bind(
        'mod+enter',
        () => {
          submit();
        },
        { when: 'always', overFocused: true },
      ),
    );
  });

  const cancel = () => {
    const current = untracked(entry);
    if (!current || !props.active()) return;
    current.owner.cancel(current.owner.capture());
  };

  const retry = () => {
    const current = untracked(entry);
    if (!current || !props.active() || pending()) return;
    current.owner.retry(current.owner.capture());
  };

  const openBtwSessionLink = createChatSessionLinkOpener({
    currentTarget: () => ({
      kind: 'session',
      id: props.tab.sessionId,
      title: props.tab.title,
      directory: props.tab.directory,
      remote: props.tab.remote,
    }),
    pageCurrent: () => props.active(),
    lane: () => {
      const currentEntry = untracked(entry);
      if (!currentEntry || !currentEntry.alive || !currentEntry.owner.isCurrent()) return null;
      return {
        current: () => currentEntry.alive && currentEntry.owner.isCurrent(),
        request: path => currentEntry.request(path),
      };
    },
    sessions: () => untracked(app.sessions),
    openSession: target => desktopOpenSession(target),
    notifyError: (key, params) => desktopShowToast(t(key, params), 'error'),
  });

  const handleOpenLink = (href: string) => {
    if (!props.active()) return;
    const scope = untracked(app.runtimeScope);
    const { remote } = props.tab;
    const target: ChatTarget = {
      kind: 'session',
      id: props.tab.sessionId,
      title: props.tab.title,
      directory: props.tab.directory,
      remote,
    };
    const link = nativeMarkdownLink(href, target, scope?.hostID ?? '', app.connection()?.url);
    if (link?.kind === 'session') {
      void openBtwSessionLink(link);
      return;
    }
    if (!scope || !untracked(entry)?.owner.isCurrent()) return;
    const loopback = parseLoopbackHttpUrl(href);
    if (loopback) {
      desktopOpenBrowserTab(
        props.tab.directory,
        t('contextPanel.mode.browser'),
        loopback.href,
        remote,
      );
      return;
    }
    if (link?.kind === 'external') void openUrl(link.href).catch(() => {});
    else if (link?.kind === 'remoteMedia') desktopOpenFileAtLocation({ path: link.path, directory: link.directory, remote: link.target });
    else if (link?.kind === 'file') desktopOpenFileAtLocation({
      path: link.path, directory: target.directory, remote,
      line: link.line === undefined ? undefined : Math.max(0, link.line - 1),
    });
  };

  const emptySendFill = () => (p().dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.10)');

  return (
    <View
      testID="desktop-btw-panel"
      style={{ flex: 1, flexDirection: 'column', backgroundColor: p().background }}
    >
      <Scroll
        testID="desktop-btw-history"
        ref={v => {
          scrollRef = v;
        }}
        style={{ flex: 1 }}
        contentStyle={{
          flexGrow: 1,
          paddingHorizontal: 16,
          paddingTop: 14,
          paddingBottom: 16,
          gap: 18,
        }}
        onScroll={e => {
          following = e.contentSize.height - e.size.height - e.offset.y < 48;
        }}
      >
        <View
          style={{ flexGrow: turns().length === 0 ? 1 : 0, gap: 18 }}
          onLayout={() => {
            if (following && turns().length > 0) {
              scrollRef?.scrollToEnd({ animated: false });
            }
          }}
        >
          <If when={turns().length === 0}>
            <View
              testID="desktop-btw-empty"
              style={{
                flex: 1,
                alignItems: 'center',
                justifyContent: 'center',
                paddingHorizontal: 20,
                paddingVertical: 32,
                gap: 8,
              }}
            >
              <View
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 10,
                  backgroundColor: p().muted,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Icon name="chat-thread" size={18} color={p().mutedForeground} />
              </View>
              <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground, textAlign: 'center' }}>
                {t('chat.btw.title')}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  lineHeight: 18,
                  color: p().mutedForeground,
                  textAlign: 'center',
                  maxWidth: 280,
                }}
              >
                {t('chat.btw.emptyHint')}
              </Text>
            </View>
          </If>

          <Each of={turns()} key={turn => turn.id}>
            {turnAccessor => {
              const turn = () => turnAccessor();
              const isLatest = () => turn().id === latest()?.id;
              return (
                <DesktopBtwTurnRow
                  turn={turn()}
                  active={props.active()}
                  onOpenLink={handleOpenLink}
                  onRetry={isLatest() && !pending() ? retry : undefined}
                />
              );
            }}
          </Each>
        </View>
      </Scroll>

      <View
        style={{
          flexShrink: 0,
          paddingHorizontal: 14,
          paddingTop: 6,
          paddingBottom: 14,
        }}
      >
        <View
          testID="desktop-btw-composer"
          style={{
            borderRadius: 18,
            backgroundColor: p().composerSurface,
            paddingHorizontal: 14,
            paddingTop: 10,
            paddingBottom: 8,
            gap: 6,
            ...(platform.os === 'android'
              ? {}
              : {
                  boxShadow: p().dark
                    ? '0 4px 18px rgba(0, 0, 0, 0.28), 0 1px 3px rgba(0, 0, 0, 0.16)'
                    : '0 3px 14px rgba(0, 0, 0, 0.06), 0 1px 2px rgba(0, 0, 0, 0.04)',
                }),
          }}
        >
          <NativeConversationQuoteChips
            quotes={quotes()}
            disabled={!props.active() || pending()}
            onRemove={idx => {
              const current = untracked(entry);
              if (!current || !props.active() || pending()) return;
              current.owner.removeQuote(idx, current.owner.capture());
            }}
          />

          <Input
            ref={r => {
              inputRef = r;
            }}
            testID="desktop-btw-input"
            multiline
            scrollbar={false}
            autoFocus={props.active()}
            submitBehavior="submit"
            disabled={!props.active()}
            value={draft()}
            placeholder={t('chat.btw.placeholder')}
            onFocus={() => inputFocused.set(true)}
            onBlur={() => inputFocused.set(false)}
            onChange={e => {
              const current = untracked(entry);
              if (!current || !props.active()) return;
              current.owner.edit(e.value, current.owner.capture());
            }}
            onSubmit={submit}
            style={{
              minHeight: 40,
              maxHeight: 148,
              fontSize: 13.5,
              lineHeight: 20,
              color: p().foreground,
              paddingHorizontal: 2,
            }}
          />

          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <View style={{ flex: 1, minWidth: 0 }}>
              <If when={!!model()}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                  <NativeModelLogo
                    providerID={model()!.providerID}
                    modelID={model()!.modelID}
                    size={14}
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      color: p().mutedForeground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                      flexShrink: 1,
                    }}
                  >
                    {model()!.label}
                  </Text>
                </View>
              </If>
            </View>

            <If
              when={pending()}
              else={() => (
                <Button
                  testID="desktop-btw-send"
                  accessibilityLabel={t('chat.chatInput.actions.sendMessageAria')}
                  disabled={!canSend()}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 14,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: canSend() ? p().foreground : emptySendFill(),
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={canSend() ? desktopSendButtonHoverStyle() : undefined}
                  activeStyle={canSend() ? DESKTOP_SEND_ACTIVE_STYLE : undefined}
                  onPress={submit}
                >
                  <Icon
                    name="arrow-up"
                    size={15}
                    color={canSend() ? p().background : p().mutedForeground}
                  />
                </Button>
              )}
            >
              <Button
                testID="desktop-btw-stop"
                accessibilityLabel={t('chat.chatInput.actions.stopGeneratingAria')}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 14,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: p().foreground,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ opacity: 0.88 }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={cancel}
              >
                <Icon name="stop" size={12} color={p().background} />
              </Button>
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
