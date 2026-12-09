import {
  createAnimatedValue,
  effect,
  Image,
  lifecycle,
  reduceMotion,
  Scroll,
  Text,
  View,
  type ViewStyle,
} from 'nsh';
import { Button } from 'nsh/base';
import { filePreviewUnavailableArtwork } from '../ui/src/lib/filePreviewUnavailableArtwork';
import { tasksAllDoneArtwork } from '../ui/src/lib/tasksAllDoneArtwork';
import { YuriMark } from './branding';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopPalette,
  type DesktopPalette,
} from './desktop-theme';
import { t } from './i18n';

function serializeSvgElement(
  tag: string,
  props: Record<string, string | number>,
  colorMap: Readonly<Record<string, string>>,
): string {
  const attrs = Object.entries(props)
    .map(([name, value]) => {
      const attrName = name.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
      const attrValue = typeof value === 'string' ? (colorMap[value] ?? value) : String(value);
      return `${attrName}="${attrValue}"`;
    })
    .join(' ');
  return `<${tag} ${attrs}/>`;
}

/**
 * Serializes Electron's shared `filePreviewUnavailableArtwork` SVG geometry
 * using the active desktop theme palette.
 */
function buildDesktopFilePreviewUnavailableArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'muted' | 'card' | 'border' | 'error'>,
): string {
  const colorMap: Record<string, string> = {
    currentColor: palette.mutedForeground,
    'var(--surface-muted)': palette.muted,
    'var(--surface-elevated)': palette.card,
    'var(--interactive-border)': palette.border,
    'var(--status-error)': palette.error,
  };
  const shapes = filePreviewUnavailableArtwork.map(([tag, props]) =>
    serializeSvgElement(tag, props, colorMap),
  );
  return (
    'data:image/svg+xml,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" fill="none">${shapes.join('')}</svg>`,
    )
  );
}

/**
 * Serializes Electron's shared `tasksAllDoneArtwork` SVG geometry using the
 * active desktop theme palette and cutout surface color.
 */
function buildDesktopTasksAllDoneArtworkUri(
  palette: Pick<DesktopPalette, 'mutedForeground' | 'sidebar' | 'background'>,
  cutoutColor?: string,
): string {
  const fg = palette.mutedForeground;
  const bg = cutoutColor ?? palette.sidebar ?? palette.background;
  const colorMap = { currentColor: fg };
  const paperShapes = tasksAllDoneArtwork.paper
    .map(([tag, props]) => serializeSvgElement(tag, props, colorMap))
    .join('');
  const accentShapes = tasksAllDoneArtwork.accents
    .map(([tag, props]) => serializeSvgElement(tag, props, colorMap))
    .join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${tasksAllDoneArtwork.size}" height="${tasksAllDoneArtwork.size}" viewBox="0 0 ${tasksAllDoneArtwork.size} ${tasksAllDoneArtwork.size}" fill="none" stroke="${fg}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    serializeSvgElement('circle', tasksAllDoneArtwork.backdrop, colorMap) +
    `<g transform="${tasksAllDoneArtwork.paperTransform}">${paperShapes}</g>` +
    serializeSvgElement('circle', tasksAllDoneArtwork.seal, colorMap) +
    serializeSvgElement('path', { ...tasksAllDoneArtwork.check, stroke: bg }, colorMap) +
    accentShapes +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Folded-document outline matching Electron's `GuiPreviewLoading.tsx` (80×80).
 * Animated content lines are layered natively on top so pulsing works without
 * relying on CSS/SMIL animations inside static SVG image decoding.
 */
function buildDesktopGuiPreviewDocumentSvgUri(strokeColor: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80" fill="none">` +
    `<path d="M23 9h23l13 13v43a6 6 0 0 1-6 6H23a6 6 0 0 1-6-6V15a6 6 0 0 1 6-6Z" stroke="${strokeColor}" stroke-width="1.5" opacity="0.45"/>` +
    `<path d="M46 9v10a3 3 0 0 0 3 3h10" stroke="${strokeColor}" stroke-width="1.5" opacity="0.45"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * Decorative concentric microphone ring SVG matching Electron's `DictationTestDialog.tsx` (144×144).
 */
export function buildDesktopDictationRingArtworkUri(options: {
  stroke: string;
  accent: string;
  recording: boolean;
}): string {
  const arcColor = options.recording ? options.accent : options.stroke;
  const arcOpacity = options.recording ? '0.5' : '0.18';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144" fill="none">` +
    `<circle cx="72" cy="72" r="68" stroke="${options.stroke}" stroke-width="0.75" opacity="0.12"/>` +
    `<circle cx="72" cy="72" r="59" stroke="${arcColor}" stroke-width="0.75" stroke-dasharray="24 161.35" stroke-linecap="round" transform="rotate(-102 72 72)" opacity="${arcOpacity}"/>` +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

function createPreviewLinePulse(delayMs: number) {
  const opacity = createAnimatedValue(0.65);
  effect(() => {
    if (reduceMotion() || lifecycle() !== 'active') {
      opacity.set(0.65);
      return;
    }
    opacity.set(0.25);
    void opacity.keyframes([0.25, 1, 1, 0.25], {
      duration: 1800,
      delay: delayMs,
      easing: 'easeInOut',
      iterations: 'infinite',
    });
    return () => {
      void opacity.stop();
    };
  });
  return opacity;
}

/**
 * Electron `SidebarTaskList` empty-tasks illustration (`size-20` clipboard with check seal).
 */
export function DesktopTasksAllDoneEmpty(props: {
  testID?: string;
  artworkTestID?: string;
  message?: string;
  surfaceColor?: string;
  size?: number;
}) {
  const p = () => desktopPalette();
  const dim = () => props.size ?? 80;
  return (
    <View
      testID={props.testID ?? 'desktop-sidebar-tasks-empty'}
      style={{
        paddingTop: 24,
        paddingBottom: 8,
        paddingHorizontal: 12,
        alignItems: 'center',
        gap: 4,
      }}
    >
      <Image
        testID={props.artworkTestID ?? 'desktop-tasks-all-done-artwork'}
        accessible={false}
        src={buildDesktopTasksAllDoneArtworkUri(p(), props.surfaceColor ?? p().sidebar)}
        style={{ width: dim(), height: dim() }}
      />
      <Text
        style={{
          fontSize: 12,
          lineHeight: 16,
          color: p().mutedForeground,
          textAlign: 'center',
        }}
      >
        {props.message ?? t('sessions.sidebar.task.empty')}
      </Text>
    </View>
  );
}

/**
 * Electron `FilePreviewError` + `FilePreviewState` aligned unavailable/error canvas
 * for file previews, image previews, diff errors, GUI plugin failures, and browser errors.
 */
export function DesktopFilePreviewError(props: {
  testID?: string;
  artworkTestID?: string;
  title?: string;
  message?: string;
  error?: boolean;
  onRetry?: () => void;
  retryLabel?: string;
  retryTestID?: string;
  secondaryLabel?: string;
  secondaryTestID?: string;
  onSecondary?: () => void;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const hasActions = () => Boolean(props.onRetry || (props.onSecondary && props.secondaryLabel));
  return (
    <Scroll
      testID={props.testID}
      style={{ flex: 1, minHeight: 240, ...props.style }}
      contentStyle={{
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingVertical: 20,
      }}
    >
      <View style={{ width: '100%', maxWidth: 384, alignItems: 'center' }}>
        <Image
          testID={props.artworkTestID ?? 'file-preview-unavailable-artwork'}
          accessible={false}
          src={buildDesktopFilePreviewUnavailableArtworkUri(p())}
          style={{ width: 120, height: 80 }}
        />
        <Text
          role={props.error === false ? undefined : 'alert'}
          style={{
            marginTop: 20,
            fontSize: 13,
            lineHeight: 18,
            fontWeight: '500',
            color: p().foreground,
            textAlign: 'center',
          }}
        >
          {props.title ?? t('filesView.error.previewUnavailable')}
        </Text>
        <If when={!!props.message}>
          <Text
            style={{
              marginTop: 8,
              fontSize: 12,
              lineHeight: 18,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {props.message}
          </Text>
        </If>
        <If when={hasActions()}>
          <View
            style={{
              marginTop: 20,
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            }}
          >
            <If when={!!props.onRetry}>
              <Button
                testID={props.retryTestID}
                style={{ ...desktopButtonStyle('solid', 'md'), alignSelf: 'auto' }}
                hoverStyle={desktopButtonHoverStyle('solid')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => props.onRetry?.()}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.retryLabel ?? t('contextPanel.preview.actions.retry')}
                </Text>
              </Button>
            </If>
            <If when={!!props.onSecondary && !!props.secondaryLabel}>
              <Button
                testID={props.secondaryTestID}
                style={{ ...desktopButtonStyle('secondary', 'md'), alignSelf: 'auto' }}
                hoverStyle={desktopButtonHoverStyle('secondary')}
                activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                onPress={() => props.onSecondary?.()}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {props.secondaryLabel}
                </Text>
              </Button>
            </If>
          </View>
        </If>
      </View>
    </Scroll>
  );
}

/**
 * Electron `GuiPreviewLoading` + `FilePreviewState` aligned folded-document
 * loading state with 3 staggered pulsing lines and optional "View source" action.
 */
export function DesktopGuiPreviewLoading(props: {
  testID?: string;
  artworkTestID?: string;
  onViewSource?: () => void;
  viewSourceTestID?: string;
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const line1 = createPreviewLinePulse(0);
  const line2 = createPreviewLinePulse(200);
  const line3 = createPreviewLinePulse(400);

  return (
    <View
      testID={props.testID}
      style={{
        flex: 1,
        minHeight: 240,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingVertical: 20,
        ...props.style,
      }}
    >
      <View style={{ width: '100%', maxWidth: 384, alignItems: 'center' }}>
        <View
          testID={props.artworkTestID ?? 'desktop-gui-preview-loading-artwork'}
          accessible={false}
          style={{ width: 80, height: 80, position: 'relative' }}
        >
          <Image
            accessible={false}
            src={buildDesktopGuiPreviewDocumentSvgUri(p().mutedForeground)}
            style={{ width: 80, height: 80 }}
          />
          <View
            style={{
              position: 'absolute',
              top: 33.5,
              left: 26.5,
              width: 23,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line1,
            }}
          />
          <View
            style={{
              position: 'absolute',
              top: 43.5,
              left: 26.5,
              width: 23,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line2,
            }}
          />
          <View
            style={{
              position: 'absolute',
              top: 53.5,
              left: 26.5,
              width: 15,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: p().mutedForeground,
              opacity: line3,
            }}
          />
        </View>
        <View style={{ marginTop: 20, alignItems: 'center', gap: 6 }}>
          <Text
            style={{
              fontSize: 13,
              lineHeight: 18,
              fontWeight: '500',
              color: p().foreground,
              textAlign: 'center',
            }}
          >
            {t('guiPlugins.preview.loadingTitle')}
          </Text>
          <Text
            style={{
              fontSize: 12,
              lineHeight: 18,
              color: p().mutedForeground,
              textAlign: 'center',
            }}
          >
            {t('guiPlugins.preview.loadingDescription')}
          </Text>
        </View>
        <If when={!!props.onViewSource}>
          <Button
            testID={props.viewSourceTestID ?? 'desktop-gui-preview-view-source'}
            style={{ ...desktopButtonStyle('ghost', 'md'), alignSelf: 'auto', marginTop: 16 }}
            hoverStyle={desktopButtonHoverStyle('ghost')}
            activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
            onPress={() => props.onViewSource?.()}
          >
            <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
              {t('guiPlugins.preview.viewSource')}
            </Text>
          </Button>
        </If>
      </View>
    </View>
  );
}

/**
 * Electron `ChatEmptyState` aligned centered 140×140 Yuri watermark (opacity 0.2)
 * for empty chat sessions and unreachable host error notices.
 */
export function DesktopChatEmptyState(props: {
  testID?: string;
  logoTestID?: string;
  bottomInset?: number;
  rightReserve?: number;
  errorTitle?: string;
  errorMessage?: string;
}) {
  const p = () => desktopPalette();
  return (
    <View
      testID={props.testID ?? 'desktop-chat-empty-state'}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: props.rightReserve ?? 0,
        bottom: 0,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingBottom: (props.bottomInset ?? 0) + 24,
        gap: 24,
        pointerEvents: 'box-none',
      }}
    >
      <YuriMark
        pixelSize={140}
        opacity={0.2}
        dark={p().dark}
        decorative
        testID={props.logoTestID ?? 'desktop-chat-empty-logo'}
      />
      <If
        when={!!props.errorTitle}
        else={() => (
          <Text style={{ fontSize: 14, lineHeight: 20, color: p().mutedForeground, textAlign: 'center' }}>
            {t('chat.emptyState.startNewChat')}
          </Text>
        )}
      >
        <View style={{ maxWidth: 420, alignItems: 'center', gap: 8 }}>
          <Text role="alert" style={{ fontSize: 14, lineHeight: 20, fontWeight: '500', color: p().error, textAlign: 'center' }}>
            {props.errorTitle}
          </Text>
          <If when={!!props.errorMessage}>
            <Text style={{ fontSize: 12, lineHeight: 18, color: p().mutedForeground, textAlign: 'center' }}>
              {props.errorMessage}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}
