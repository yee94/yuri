import { cleanup, colorScheme, createAnimatedValue, effect, keymap, Overlay, reduceMotion, safeArea, Scroll, signal, Text, untracked, View, windowSize } from 'nsh';
import { Button } from 'nsh/base';
import { NoticeBadge, noticeSurfaceStyle, type NoticeIcon, type NoticeKind } from './error-notice';

export type NativeConfirmRole = 'default' | 'cancel' | 'destructive';

export type NativeConfirmAction = {
  id: string;
  label: string;
  role?: NativeConfirmRole;
};

export type NativeConfirmOptions = {
  title?: string | null;
  description?: string | null;
  actions: readonly NativeConfirmAction[];
  closeOnEscape?: boolean | null;
  closeOnBackdropPress?: boolean | null;
};

export type NativeConfirmResult = {
  action: string | null;
};

type ConfirmRequest = {
  id: number;
  options: NativeConfirmOptions;
  resolve: (result: NativeConfirmResult) => void;
};

const activeHosts = signal<symbol[]>([]);
const confirmQueue = signal<ConfirmRequest[]>([]);
let nextConfirmId = 0;

/**
 * Always place Cancel on the left and the Confirm / Destructive action on the right
 * for 1–2 action confirmations. Multi-option dialogs stack choices with Cancel last.
 */
export function orderConfirmActions(actions: readonly NativeConfirmAction[]): { layout: 'row' | 'stack'; ordered: NativeConfirmAction[] } {
  const cancels = actions.filter(action => action.role === 'cancel');
  const confirms = actions.filter(action => action.role !== 'cancel');
  if (actions.length <= 2) {
    return { layout: 'row', ordered: [...cancels, ...confirms] };
  }
  return { layout: 'stack', ordered: [...confirms, ...cancels] };
}

function confirmTone(actions: readonly NativeConfirmAction[]): { kind: NoticeKind; icon: NoticeIcon } {
  if (actions.some(action => action.role === 'destructive')) {
    return { kind: 'error', icon: 'error-warning' };
  }
  return { kind: 'info', icon: 'information' };
}

function canDismissWithBackdrop(options: NativeConfirmOptions): boolean {
  if (options.closeOnBackdropPress === false) return false;
  return options.actions.some(action => action.role === 'cancel');
}

function canDismissWithEscape(options: NativeConfirmOptions): boolean {
  if (options.closeOnEscape === false) return false;
  return options.actions.some(action => action.role === 'cancel');
}

/**
 * Show a Liquid Glass confirmation dialog matching NativeToast / NativeErrorNotice.
 * Never delegates to the native OS AlertDialog.
 */
export function showNativeConfirm(options: NativeConfirmOptions): Promise<NativeConfirmResult> {
  return new Promise<NativeConfirmResult>(resolve => {
    const entry: ConfirmRequest = { id: ++nextConfirmId, options, resolve };
    confirmQueue.set([...confirmQueue(), entry]);
  });
}

function settleConfirm(entry: ConfirmRequest, action: string | null) {
  const current = confirmQueue();
  if (!current.includes(entry)) return;
  confirmQueue.set(current.filter(item => item !== entry));
  entry.resolve({ action });
}

/**
 * Mount in the app root and inside modal sheet Dialogs so the topmost host renders
 * the Liquid Glass confirmation overlay above the active surface.
 */
export function NativeConfirmDialogHost() {
  const hostId = Symbol('native-confirm-host');
  activeHosts.set([...untracked(activeHosts), hostId]);
  cleanup(() => {
    activeHosts.set(untracked(activeHosts).filter(id => id !== hostId));
  });

  const active = () => {
    const hosts = activeHosts();
    if (hosts.at(-1) !== hostId) return null;
    return confirmQueue()[0] ?? null;
  };

  const backdropOpacity = createAnimatedValue(1);
  const cardOpacity = createAnimatedValue(1);
  const cardScale = createAnimatedValue(1);
  const cardY = createAnimatedValue(0);

  effect(() => {
    const entry = active();
    if (!entry) return;
    const unbindEscape = keymap.bind('escape', () => {
      if (canDismissWithEscape(entry.options)) settleConfirm(entry, null);
    }, { when: 'always' });

    if (reduceMotion()) {
      backdropOpacity.set(1);
      cardOpacity.set(1);
      cardScale.set(1);
      cardY.set(0);
      return unbindEscape;
    }

    backdropOpacity.set(0);
    cardOpacity.set(0);
    cardScale.set(0.95);
    cardY.set(8);
    void backdropOpacity.timing(1, { duration: 180, easing: 'easeOut' });
    void cardOpacity.timing(1, { duration: 200, easing: 'easeOut' });
    void cardScale.timing(1, { duration: 220, easing: 'easeOut' });
    void cardY.timing(0, { duration: 220, easing: 'easeOut' });

    return () => {
      unbindEscape();
      void backdropOpacity.stop();
      void cardOpacity.stop();
      void cardScale.stop();
      void cardY.stop();
    };
  });

  const backdropColor = () => colorScheme() === 'dark' ? 'rgba(0, 0, 0, 0.48)' : 'rgba(0, 0, 0, 0.24)';

  return (
    <If when={active()}>
      {entry => {
        const plan = () => orderConfirmActions(entry().options.actions);
        const tone = () => confirmTone(entry().options.actions);
        const area = () => safeArea();
        const horizontalPadding = () => Math.max(area().left, area().right) + 24;
        const maxDescriptionHeight = () => Math.min(260, Math.max(120, windowSize().height * 0.36));
        const handleCancel = () => {
          const current = entry();
          if (canDismissWithEscape(current.options)) settleConfirm(current, null);
        };
        const handleBackdropPress = () => {
          const current = entry();
          if (canDismissWithBackdrop(current.options)) settleConfirm(current, null);
        };
        const buttonClass = (action: NativeConfirmAction, stacked: boolean) => {
          const width = stacked ? 'w-full ' : 'shrink-0 ';
          if (action.role === 'cancel') {
            return `${width}min-h-10 px-4 py-2 rounded-full bg-secondary active:bg-accent items-center justify-center`;
          }
          if (action.role === 'destructive') {
            return `${width}min-h-10 px-4 py-2 rounded-full bg-destructive active:opacity-90 items-center justify-center`;
          }
          return `${width}min-h-10 px-4 py-2 rounded-full bg-primary active:opacity-90 items-center justify-center`;
        };
        const labelClass = (action: NativeConfirmAction) => {
          if (action.role === 'cancel') return 'text-xs font-medium text-foreground';
          if (action.role === 'destructive') return 'text-xs font-semibold';
          return 'text-xs font-semibold text-primary-foreground';
        };
        return (
          <Overlay
            testID="native-confirm-overlay"
            margin={0}
            onCancel={handleCancel}
            style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
          >
            <View
              testID="native-confirm-backdrop"
              accessible={false}
              focusable={false}
              accessibilityElementsHidden
              onPress={handleBackdropPress}
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                bottom: 0,
                left: 0,
                backgroundColor: backdropColor(),
                opacity: backdropOpacity,
              }}
            />
            <View
              class="flex-1 items-center justify-center"
              style={{
                pointerEvents: 'box-none',
                paddingHorizontal: horizontalPadding(),
                paddingTop: area().top + 24,
                paddingBottom: area().bottom + 24,
              }}
            >
              <View
                testID="native-confirm-dialog"
                role="alertdialog"
                accessibilityLabel={entry().options.title ?? undefined}
                accessibilityDescription={entry().options.description ?? undefined}
                style={{
                  width: '100%',
                  maxWidth: 340,
                  ...noticeSurfaceStyle(26),
                  paddingHorizontal: 18,
                  paddingTop: 18,
                  paddingBottom: 16,
                  gap: 16,
                  opacity: cardOpacity,
                  transform: [{ scale: cardScale }, { translateY: cardY }],
                }}
              >
                <View class="flex-row items-start min-w-0" style={{ gap: 12 }}>
                  <NoticeBadge kind={tone().kind} icon={tone().icon} />
                  <View class="flex-1 min-w-0">
                    <If when={!!entry().options.title}>
                      <Text
                        testID="native-confirm-title"
                        class="text-base font-semibold text-foreground"
                        style={{ lineHeight: 22 }}
                        allowFontScaling
                        maxFontSizeMultiplier={0}
                      >
                        {entry().options.title}
                      </Text>
                    </If>
                    <If when={!!entry().options.description}>
                      <Scroll style={{ maxHeight: maxDescriptionHeight(), marginTop: entry().options.title ? 4 : 0 }}>
                        <Text
                          testID="native-confirm-description"
                          class="text-xs text-muted-foreground"
                          style={{ lineHeight: 18 }}
                          allowFontScaling
                          maxFontSizeMultiplier={0}
                        >
                          {entry().options.description}
                        </Text>
                      </Scroll>
                    </If>
                  </View>
                </View>
                <View
                  testID="native-confirm-actions"
                  class={plan().layout === 'row' ? 'flex-row flex-wrap items-center justify-end' : 'flex-col'}
                  style={{ gap: 8 }}
                >
                  <Each of={plan().ordered}>
                    {item => {
                      const action = () => item();
                      return (
                        <Button
                          testID={`native-confirm-action-${action().id}`}
                          class={buttonClass(action(), plan().layout === 'stack')}
                          onPress={() => settleConfirm(entry(), action().id)}
                        >
                          <Text
                            class={labelClass(action())}
                            style={action().role === 'destructive' ? { color: '#ffffff' } : undefined}
                            allowFontScaling
                            maxFontSizeMultiplier={0}
                          >
                            {action().label}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </View>
          </Overlay>
        );
      }}
    </If>
  );
}
