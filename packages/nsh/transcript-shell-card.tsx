import { Clipboard, computed, effect, platform, signal, Text, untracked, View } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { DESKTOP_ICON_SPRING_ACTIVE_STYLE, DesktopConfirmPop, desktopSpringTransition } from './desktop-motion';
import { desktopColorWithAlpha, desktopGlassDividerColor, desktopGlassHoverFill, desktopPalette } from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createInterval, createStore, createTimeout } from './kit';
import { type Message } from './model';
import { inspectorCodeTextStyle, inspectorMicroCodeStyle, inspectorPalette } from './output-inspector';
import { NativeShellExitBadge, NativeShellOutputInspector } from './shell-output-inspector';
import { NativeShimmerText } from './text-motion';
import { NativeToolOrb } from './transcript-tools';
import { nativeToolDuration } from './transcript-tools-model';
import { buildNativeShellPreview, type NativeShellActionData } from './transcript-shell-model';
import {
  formatShellCommandFirstLinePreview,
  parseShellOutput,
} from '../ui/src/components/chat/message/parts/shellOutputModel';

function shellCardAccent(dark: boolean): string {
  return dark ? '#F59E0B' : '#D97706';
}

export type NativeUserShellCardProps = {
  partKey: string;
  action: NativeShellActionData;
  message?: Message;
  current: () => boolean;
};

/**
 * Full-width native terminal card for user-initiated `!` Shell commands.
 * Renders compact status + inline output preview directly in the transcript and opens
 * the shared `NativeShellOutputInspector` sheet/dialog on tap for full JSON/events/error inspection.
 */
export function NativeUserShellCard(props: NativeUserShellCardProps) {
  const desktop = platform?.desktop === true;
  const current = createActive(() => props.current(), false);
  const [ui, setUi] = createStore({ open: false, mounted: false, copied: false });
  const now = signal(Date.now());
  const copyTimer = createTimeout();

  let previousKey: string | undefined;
  effect(() => {
    const key = props.partKey;
    if (previousKey !== undefined && key !== previousKey) {
      untracked(() => {
        copyTimer.clear();
        setUi.reset();
      });
    }
    previousKey = key;
  });

  const isRunning = () => props.action.status === 'running' || props.action.status === 'pending';
  const isError = () => !isRunning() && (props.action.status === 'error' || (props.action.exit !== null && props.action.exit !== 0));
  const startedAt = () => props.message?.time?.created;
  const completedAt = () => props.message?.time?.completed;

  createInterval(
    () => now.set(Date.now()),
    () => (isRunning() && typeof startedAt() === 'number' && completedAt() === undefined ? 250 : false),
    { active: current },
  );

  const durationText = computed(() =>
    nativeToolDuration(startedAt(), isRunning() ? undefined : completedAt(), isRunning() ? now() : undefined),
  );
  const parsed = computed(() => parseShellOutput(props.action.output, props.action.exit));
  const preview = computed(() => buildNativeShellPreview(parsed()));
  const commandPreview = computed(() => formatShellCommandFirstLinePreview(props.action.command) || t('chat.workStatus.shell.untitled'));
  const isMultiLineCommand = computed(() => props.action.command.includes('\n'));
  const copyPayload = () => (parsed().cleanBody.trim() ? parsed().cleanBody : props.action.command);

  const openInspector = () => {
    if (!current()) return;
    chatPressFeedback();
    setUi({ mounted: true, open: true });
  };

  const copyQuick = async () => {
    const payload = copyPayload();
    if (!current() || !payload) return;
    chatPressFeedback();
    try {
      await Clipboard.writeText(payload);
      if (!current()) return;
      setUi('copied', true);
      copyTimer.schedule(() => {
        if (current()) setUi('copied', false);
      }, 1500);
    } catch {
      // Clipboard rejection stays silent; inspector retains manual selection.
    }
  };

  const cardSurfaceStyle = () => {
    const pal = inspectorPalette();
    if (desktop) {
      const p = desktopPalette();
      return {
        borderRadius: 12,
        borderWidth: 0.5,
        borderColor: isError()
          ? desktopColorWithAlpha(pal.error, p.dark ? 0.34 : 0.28)
          : isRunning()
            ? desktopColorWithAlpha(shellCardAccent(p.dark), p.dark ? 0.36 : 0.30)
            : desktopGlassDividerColor(),
        backgroundColor: p.dark ? 'rgba(255,255,255,0.035)' : 'rgba(15,23,42,0.028)',
        overflow: 'hidden' as const,
      };
    }
    return {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: isError() ? pal.errorBg : token('border'),
      overflow: 'hidden' as const,
    };
  };

  const showFooterBar = () =>
    preview().hasOutput &&
    (preview().remainingLines > 0 ||
      parsed().isJson ||
      parsed().hasMixedJson ||
      parsed().errorLineCount > 0 ||
      isMultiLineCommand());

  const moreLinesText = () => {
    const count = preview().remainingLines;
    return t(count === 1 ? 'chat.toolPart.shell.moreLinesSingle' : 'chat.toolPart.shell.moreLinesPlural', { count });
  };

  const inspectorCtaLabel = () =>
    parsed().isJson ? t('chat.toolPart.shell.viewFullJson') : t('chat.toolPart.shell.viewFullOutput');

  return (
    <View
      testID={`user-shell-card-${props.partKey}`}
      class={desktop ? 'w-full min-w-0' : 'w-full min-w-0 bg-card'}
      style={cardSurfaceStyle()}
    >
      {/* Header row: status icon, `$ command` preview, timing/exit badge, quick copy, and inspector trigger */}
      <View class="flex-row items-center gap-1.5 px-3 py-2">
        <Button
          testID={`user-shell-open-${props.partKey}`}
          class="flex-1 min-w-0 flex-row items-center gap-2 rounded-lg"
          style={desktop ? { paddingVertical: 1, paddingHorizontal: 2, ...desktopSpringTransition() } : { minHeight: 28 }}
          hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
          hitSlop={desktop ? 2 : 6}
          accessibilityLabel={t('chat.toolPart.shell.openInspector')}
          onPress={openInspector}
        >
          <View class="items-center justify-center" style={{ width: 18, height: 18, flexShrink: 0 }}>
            <If
              when={isRunning()}
              else={
                <Icon
                  name="terminal-box"
                  size={15}
                  color={
                    isError()
                      ? inspectorPalette().error
                      : desktop
                        ? shellCardAccent(desktopPalette().dark)
                        : token('muted-foreground')
                  }
                />
              }
            >
              <NativeToolOrb current={current} color={desktop ? shellCardAccent(desktopPalette().dark) : token('primary')} />
            </If>
          </View>
          <Text
            class="font-semibold"
            style={{
              ...inspectorCodeTextStyle(),
              flexShrink: 0,
              color: isError() ? inspectorPalette().error : token('muted-foreground'),
            }}
          >
            $
          </Text>
          <Text
            testID={`user-shell-command-${props.partKey}`}
            class="flex-1 min-w-0 font-medium"
            style={{ color: token('foreground'), ...inspectorCodeTextStyle(), numberOfLines: 1, textOverflow: 'ellipsis' }}
          >
            {commandPreview()}
          </Text>
          <If when={!!durationText()}>
            <Text
              testID={`user-shell-duration-${props.partKey}`}
              style={{ color: token('muted-foreground'), ...inspectorMicroCodeStyle(), flexShrink: 0, fontVariant: ['tabular-nums'] }}
            >
              {durationText()}
            </Text>
          </If>
          <If
            when={isRunning()}
            else={<NativeShellExitBadge testID={`user-shell-exit-${props.partKey}`} code={parsed().exitCode} showZero />}
          >
            <View
              testID={`user-shell-running-${props.partKey}`}
              class="flex-row items-center rounded-md px-1.5 py-0.5"
              style={{ flexShrink: 0, backgroundColor: inspectorPalette().warningBg }}
            >
              <NativeShimmerText
                active
                current={current}
                text={t('chat.assistantStatus.runningCommand')}
                shimmerBaseColor={inspectorPalette().warning}
                highlightColor={token('foreground')}
                style={{ ...inspectorMicroCodeStyle(), fontWeight: '600', color: inspectorPalette().warning }}
              />
            </View>
          </If>
          <Icon name="arrow-right-s" size={14} color={token('muted-foreground')} />
        </Button>

        <Button
          testID={`user-shell-copy-${props.partKey}`}
          class={
            desktop
              ? 'h-6 w-6 shrink-0 items-center justify-center rounded-md'
              : 'h-7 w-7 shrink-0 items-center justify-center rounded-lg active:bg-accent'
          }
          style={desktop ? desktopSpringTransition() : undefined}
          hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
          activeStyle={desktop ? DESKTOP_ICON_SPRING_ACTIVE_STYLE : undefined}
          hitSlop={desktop ? 2 : 6}
          disabled={!current() || !copyPayload()}
          accessibilityLabel={
            ui.copied()
              ? t('chat.messageBody.shellCommand.copied')
              : preview().hasOutput
                ? t('chat.messageBody.shellCommand.copyOutput')
                : t('chat.toolPart.shell.copyCommand')
          }
          onPress={() => {
            void copyQuick();
          }}
        >
          <If
            when={desktop}
            else={
              <Icon
                name={ui.copied() ? 'check' : 'file-copy'}
                size={14}
                color={ui.copied() ? inspectorPalette().success : token('muted-foreground')}
              />
            }
          >
            <DesktopConfirmPop active={ui.copied}>
              <Icon
                name={ui.copied() ? 'check' : 'file-copy'}
                size={13}
                color={ui.copied() ? inspectorPalette().success : token('muted-foreground')}
              />
            </DesktopConfirmPop>
          </If>
        </Button>
      </View>

      {/* Inline output preview */}
      <If when={preview().hasOutput}>
        <View
          testID={`user-shell-output-${props.partKey}`}
          class="border-t px-3 py-2"
          style={{
            borderColor: desktop ? desktopGlassDividerColor() : token('border'),
            backgroundColor: desktop ? 'rgba(0,0,0,0.03)' : undefined,
          }}
        >
          <View class="gap-0.5">
            <Each of={preview().lines} key={entry => String(entry.num)}>
              {entry => (
                <View
                  selectable
                  class={entry().isError ? 'rounded px-1.5 py-0.5' : 'px-0.5'}
                  style={entry().isError ? { backgroundColor: inspectorPalette().errorBg } : undefined}
                >
                  <Text
                    style={{
                      ...inspectorMicroCodeStyle(),
                      lineHeight: 16,
                      color: entry().isError ? inspectorPalette().error : token('foreground'),
                      opacity: entry().isError ? 1 : 0.88,
                    }}
                  >
                    {entry().text || ' '}
                  </Text>
                </View>
              )}
            </Each>
          </View>

          <If when={showFooterBar()}>
            <Button
              testID={`user-shell-expand-${props.partKey}`}
              class="mt-2 pt-1.5 border-t flex-row items-center justify-between gap-2"
              style={{ borderColor: desktop ? desktopGlassDividerColor() : token('border') }}
              hitSlop={desktop ? 2 : 6}
              accessibilityLabel={t('chat.toolPart.shell.openInspector')}
              onPress={openInspector}
            >
              <View class="flex-row items-center gap-1.5 flex-1 min-w-0 flex-wrap">
                <If when={parsed().isJson}>
                  <View
                    class="rounded px-1.5 py-0.5"
                    style={{ backgroundColor: desktop ? desktopGlassHoverFill() : token('secondary') }}
                  >
                    <Text class="font-medium" style={{ ...inspectorMicroCodeStyle(), color: token('muted-foreground') }}>
                      JSON
                    </Text>
                  </View>
                </If>
                <If when={!parsed().isJson && parsed().hasMixedJson}>
                  <View
                    class="rounded px-1.5 py-0.5"
                    style={{ backgroundColor: desktop ? desktopGlassHoverFill() : token('secondary') }}
                  >
                    <Text class="font-medium" style={{ ...inspectorMicroCodeStyle(), color: token('muted-foreground') }}>
                      {t('chat.toolPart.shell.view.events')}
                    </Text>
                  </View>
                </If>
                <If when={parsed().errorLineCount > 0}>
                  <View class="rounded px-1.5 py-0.5" style={{ backgroundColor: inspectorPalette().errorBg }}>
                    <Text class="font-medium" style={{ ...inspectorMicroCodeStyle(), color: inspectorPalette().error }}>
                      {t('chat.toolPart.shell.onlyErrors', { count: parsed().errorLineCount })}
                    </Text>
                  </View>
                </If>
                <If when={preview().remainingLines > 0}>
                  <Text
                    style={{ color: token('muted-foreground'), ...nativeChatTextStyle('meta'), fontSize: 11.5, numberOfLines: 1 }}
                  >
                    {moreLinesText()}
                  </Text>
                </If>
              </View>
              <View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}>
                <Text
                  class="font-medium"
                  style={{ color: token('muted-foreground'), ...nativeChatTextStyle('meta'), fontSize: 11.5 }}
                >
                  {inspectorCtaLabel()}
                </Text>
                <Icon name="arrow-right-s" size={13} color={token('muted-foreground')} />
              </View>
            </Button>
          </If>
        </View>
      </If>

      {/* Running empty state or completed no-output error hint */}
      <If when={!preview().hasOutput && !isRunning() && isError() && parsed().exitCode !== null}>
        <Button
          testID={`user-shell-empty-error-${props.partKey}`}
          class="border-t px-3 py-1.5 flex-row items-center justify-between"
          style={{ borderColor: desktop ? desktopGlassDividerColor() : token('border') }}
          onPress={openInspector}
        >
          <Text style={{ ...nativeChatTextStyle('meta'), fontSize: 12, color: inspectorPalette().error }}>
            {t('chat.toolPart.shell.noOutputWithExitCode', { code: parsed().exitCode! })}
          </Text>
          <Icon name="arrow-right-s" size={13} color={inspectorPalette().error} />
        </Button>
      </If>

      {/* Shared NativeShellOutputInspector modal/sheet */}
      <If when={ui.mounted()}>
        <NativeShellOutputInspector
          open={ui.open()}
          mounted={ui.mounted()}
          title={t('chat.messageBody.shellCommand.title')}
          command={props.action.command}
          parsed={parsed()}
          duration={durationText() || undefined}
          running={isRunning()}
          current={current}
          onOpenChange={open => setUi('open', open)}
          onClosed={() => setUi('mounted', false)}
        />
      </If>
    </View>
  );
}
