import { host, Image, nativeComponent, platform, safeArea, signal, Text, View, type PressEvent, type ViewStyle } from 'nsh';
import { Button, Menu, MenuButton, MenuItem } from 'nsh/base';
import { colorScheme, token } from './appearance-colors';
import { desktopGlassHoverFill, desktopGlassPillStyle, desktopGlassPopoverStyle } from './desktop-theme';
import { androidFloatingSurface } from './glass-surface';
import { desktopPlayerAnchor, getGlobalSpeech, mobilePlayerAnchor } from './global-speech';
import { t } from './i18n';
import { Icon } from './Icon';
import {
  formatMediaTime,
  formatSpeechRate,
  TTS_SPEED_PRESETS,
} from './speech-core';

const NativeTtsPlayerGlass = nativeComponent<Record<never, never>, { ready: Record<never, never> }>(
  'yuri.tts.player.glass',
  { props: [], events: ['ready'] },
);

const hasNativeIosPlayerGlass = () => platform.os === 'ios' && host.params.nativeTtsPlayerGlass === true;

const skipIconCache = new Map<string, string>();
function skip15Svg(direction: 'back' | 'forward', color: string): string {
  const key = `${direction}|${color}`;
  const cached = skipIconCache.get(key);
  if (cached) return cached;
  // Crisp circular rewind/forward arrow with "15" centered inside, matching reference pill controls.
  const arc =
    direction === 'back'
      ? `<path d="M5.4 7.5A8 8 0 1 0 12 4H8.5" /><path d="M10.5 1.75 7.5 4.1 10.5 6.45" />`
      : `<path d="M18.6 7.5A8 8 0 1 1 12 4h3.5" /><path d="M13.5 1.75 16.5 4.1 13.5 6.45" />`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">` +
    arc +
    `<text x="12" y="15.4" text-anchor="middle" fill="${color}" stroke="none" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="8.2" font-weight="700">15</text>` +
    `</svg>`;
  const uri = 'data:image/svg+xml,' + encodeURIComponent(svg);
  skipIconCache.set(key, uri);
  return uri;
}

function Skip15Icon(props: { direction: 'back' | 'forward'; size?: number; color?: string }) {
  const size = () => props.size ?? 20;
  const src = () => skip15Svg(props.direction, String(props.color ?? token('foreground')));
  return <Image src={src()} fadeDuration={0} accessible={false} style={{ width: size(), height: size() }} />;
}

function pillSurfaceStyle(): ViewStyle {
  if (platform.desktop) {
    return {
      ...desktopGlassPillStyle(999),
      overflow: 'hidden',
    };
  }
  return platform.os === 'android'
    ? {
        borderRadius: 999,
        ...androidFloatingSurface(),
        overflow: 'hidden',
      }
    : hasNativeIosPlayerGlass()
      ? {
          borderRadius: 999,
          backgroundColor: 'transparent',
          overflow: 'hidden',
        }
      : {
          glassEffect: 'regular',
          borderRadius: 999,
          backgroundColor: 'transparent',
          backdropFilter: 'blur(20px)',
          borderWidth: 0.5,
          borderColor: `color-mix(in srgb, ${token('border')} 72%, transparent)`,
          overflow: 'hidden',
        };
}

function innerChipFill(): string {
  const fg = String(token('foreground'));
  return colorScheme() === 'dark'
    ? `color-mix(in srgb, ${fg} 12%, transparent)`
    : `color-mix(in srgb, ${fg} 8%, transparent)`;
}

function innerChipActiveFill(): string {
  const fg = String(token('foreground'));
  return colorScheme() === 'dark'
    ? `color-mix(in srgb, ${fg} 20%, transparent)`
    : `color-mix(in srgb, ${fg} 14%, transparent)`;
}

type TtsPlayerController = Pick<
  ReturnType<typeof getGlobalSpeech>,
  'state' | 'visible' | 'rate' | 'following' | 'togglePlayPause' | 'seekBy' | 'seek' | 'cycleRate' | 'setRate' | 'revealSource' | 'toggleFollow' | 'stop'
>;

function TtsPlayerPillBody(props: { controller?: TtsPlayerController } = {}) {
  const global = props.controller ?? getGlobalSpeech();
  const trackWidth = signal(0);
  const desktop = platform.desktop;

  const state = () => global.state();
  const status = () => state().status;
  const isPaused = () => status() === 'paused';
  const isBusy = () => status() === 'loading' || status() === 'buffering';
  const isFollowing = () => global.following();
  const position = () => Math.max(0, state().position ?? 0);
  const buffered = () => Math.max(position(), state().buffered ?? 0);
  const duration = () => {
    const d = state().duration;
    return typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : null;
  };
  const totalForRatio = () => {
    const d = duration();
    if (d !== null) return d;
    const b = buffered();
    const nodes = Math.max(1, state().nodeCount ?? 1);
    const idx = Math.min(nodes - 1, Math.max(0, state().nodeIndex ?? 0));
    if (b <= 0) return 0;
    const estimated = b * (nodes / Math.max(1, idx + 1));
    return Math.max(b, estimated);
  };
  const playedRatio = () => {
    const total = totalForRatio();
    return total > 0 ? Math.min(1, Math.max(0, position() / total)) : 0;
  };
  const bufferedRatio = () => {
    const total = totalForRatio();
    return total > 0 ? Math.min(1, Math.max(playedRatio(), buffered() / total)) : 0;
  };
  const rateText = () => formatSpeechRate(global.rate());
  const timeText = () => {
    const d = duration();
    if (d !== null) return `${formatMediaTime(position())} / ${formatMediaTime(d)}`;
    return formatMediaTime(position());
  };
  const retrying = () => state().retrying === true;
  const fg = () => String(token('foreground'));
  const mutedFg = () => String(token('muted-foreground'));

  const handleSeekTrackPress = (e: PressEvent) => {
    const w = trackWidth();
    const x = e.position?.x;
    const maxTarget = duration() ?? buffered();
    if (!w || w <= 0 || typeof x !== 'number' || !Number.isFinite(x) || maxTarget <= 0) return;
    const ratio = Math.min(1, Math.max(0, x / w));
    void global.seek(ratio * maxTarget).catch(() => {});
  };

  const playPauseLabel = () => t(isPaused() ? 'chat.ttsPlayer.play' : 'chat.ttsPlayer.pause');
  const speedLabel = () => t('chat.ttsPlayer.speed', { rate: rateText().replace(/x$/, '') });
  const pillHeight = desktop ? 46 : 52;
  const mainBtnSize = desktop ? 32 : 36;
  const iconBtnSize = desktop ? 28 : 32;

  const pillContent = (
    <View
      testID="tts-media-player-pill"
      style={{
        position: 'relative',
        height: pillHeight,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 8,
        gap: 4,
        ...pillSurfaceStyle(),
      }}
    >
      {/* Play / Pause circular inner chip */}
      <Button
        testID="tts-player-toggle"
        accessibilityLabel={playPauseLabel()}
        tooltip={desktop ? playPauseLabel() : undefined}
        style={{
          width: mainBtnSize,
          height: mainBtnSize,
          borderRadius: mainBtnSize / 2,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: innerChipFill(),
        }}
        hoverStyle={desktop ? { backgroundColor: innerChipActiveFill() } : undefined}
        activeStyle={{ backgroundColor: innerChipActiveFill(), opacity: 0.85 }}
        onPress={() => {
          void global.togglePlayPause().catch(() => {});
        }}
      >
        <Icon
          name={isBusy() ? 'loader-4' : isPaused() ? 'play' : 'pause'}
          size={desktop ? 15 : 17}
          color={fg()}
        />
      </Button>

      {/* Rewind 15s */}
      <Button
        testID="tts-player-rewind-15"
        accessibilityLabel={t('chat.ttsPlayer.rewind15')}
        tooltip={desktop ? t('chat.ttsPlayer.rewind15') : undefined}
        style={{
          width: iconBtnSize,
          height: iconBtnSize,
          borderRadius: iconBtnSize / 2,
          alignItems: 'center',
          justifyContent: 'center',
        }}
        hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
        activeStyle={{ backgroundColor: innerChipFill(), opacity: 0.8 }}
        onPress={() => {
          void global.seekBy(-15).catch(() => {});
        }}
      >
        <Skip15Icon direction="back" size={desktop ? 20 : 22} color={fg()} />
      </Button>

      {/* Forward 15s */}
      <Button
        testID="tts-player-forward-15"
        accessibilityLabel={t('chat.ttsPlayer.forward15')}
        tooltip={desktop ? t('chat.ttsPlayer.forward15') : undefined}
        style={{
          width: iconBtnSize,
          height: iconBtnSize,
          borderRadius: iconBtnSize / 2,
          alignItems: 'center',
          justifyContent: 'center',
        }}
        hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
        activeStyle={{ backgroundColor: innerChipFill(), opacity: 0.8 }}
        onPress={() => {
          void global.seekBy(15).catch(() => {});
        }}
      >
        <Skip15Icon direction="forward" size={desktop ? 20 : 22} color={fg()} />
      </Button>

      {/* Playback rate selector (native UIMenu / Liquid Glass on iOS, native PopupMenu on Android, Liquid Glass Menu on Desktop) */}
      <If
        when={desktop}
        else={
          <MenuButton
            testID="tts-player-rate"
            accessibilityLabel={speedLabel()}
            style={{
              height: 32,
              minWidth: 50,
              paddingHorizontal: 10,
              borderRadius: 16,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: innerChipFill(),
            }}
            items={TTS_SPEED_PRESETS.map(preset => ({
              id: String(preset),
              label: formatSpeechRate(preset),
              checked: Math.abs(global.rate() - preset) < 0.01,
            }))}
            onSelect={({ id }) => {
              const parsed = Number(id);
              if (Number.isFinite(parsed)) void global.setRate(parsed).catch(() => {});
            }}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: '600',
                color: fg(),
                fontVariant: ['tabular-nums'],
                numberOfLines: 1,
              }}
            >
              {rateText()}
            </Text>
          </MenuButton>
        }
      >
        <Menu
          placement="top"
          align="center"
          offset={8}
          popupClass="min-w-24 p-1"
          popupStyle={desktopGlassPopoverStyle(12)}
          trigger={
            <View
              testID="tts-player-rate"
              role="button"
              focusable
              accessibilityLabel={speedLabel()}
              tooltip={speedLabel()}
              style={{
                height: 28,
                minWidth: 46,
                paddingHorizontal: 9,
                borderRadius: 14,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: innerChipFill(),
              }}
              hoverStyle={{ backgroundColor: innerChipActiveFill() }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: fg(),
                  fontVariant: ['tabular-nums'],
                  numberOfLines: 1,
                }}
              >
                {rateText()}
              </Text>
            </View>
          }
        >
          <Each of={[...TTS_SPEED_PRESETS]} key={v => String(v)}>
            {preset => {
              const selected = () => Math.abs(global.rate() - preset()) < 0.01;
              return (
                <MenuItem
                  class="min-h-7 flex-row items-center justify-between gap-2 rounded-lg px-2.5"
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  onSelect={() => {
                    void global.setRate(preset()).catch(() => {});
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: selected() ? '600' : '400',
                      color: String(token('card-foreground')),
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    {formatSpeechRate(preset())}
                  </Text>
                  <If when={selected()}>
                    <Icon name="check" size={12} color={String(token('card-foreground'))} />
                  </If>
                </MenuItem>
              );
            }}
          </Each>
        </Menu>
      </If>

      {/* Time & jump-to-message trigger */}
      <Button
        testID="tts-player-time"
        accessibilityLabel={retrying() ? t('chat.ttsPlayer.retrying') : t('chat.ttsPlayer.jumpToMessage')}
        tooltip={desktop ? (retrying() ? t('chat.ttsPlayer.retrying') : t('chat.ttsPlayer.jumpToMessage')) : undefined}
        style={{
          height: iconBtnSize,
          paddingHorizontal: 4,
          borderRadius: 12,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 5,
        }}
        hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
        activeStyle={{ opacity: 0.72 }}
        onPress={() => {
          global.revealSource();
        }}
      >
        <If when={retrying()}>
          <View
            testID="tts-player-retrying-dot"
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: String(token('primary')),
            }}
          />
        </If>
        <Text
          style={{
            fontSize: desktop ? 12 : 13,
            fontWeight: '500',
            color: mutedFg(),
            fontVariant: ['tabular-nums'],
            numberOfLines: 1,
          }}
        >
          {timeText()}
        </Text>
      </Button>

      {/* Follow / anchor toggle button (green active fill when auto-follow is engaged) */}
      <Button
        testID="tts-player-follow"
        accessibilityLabel={t('chat.messageBody.tts.follow')}
        tooltip={desktop ? t('chat.messageBody.tts.follow') : undefined}
        selected={isFollowing()}
        style={{
          width: iconBtnSize,
          height: iconBtnSize,
          borderRadius: iconBtnSize / 2,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: isFollowing() ? String(token('voice-active-fill')) : 'transparent',
        }}
        hoverStyle={
          desktop
            ? { backgroundColor: isFollowing() ? String(token('voice-active-fill')) : desktopGlassHoverFill(), opacity: isFollowing() ? 0.9 : 1 }
            : undefined
        }
        activeStyle={{
          backgroundColor: isFollowing() ? String(token('voice-active-fill')) : innerChipFill(),
          opacity: 0.82,
        }}
        onPress={() => {
          global.toggleFollow();
        }}
      >
        <Icon
          name="target"
          size={desktop ? 15 : 17}
          color={isFollowing() ? String(token('primary-foreground')) : fg()}
        />
      </Button>

      {/* Close / stop button */}
      <Button
        testID="tts-player-close"
        accessibilityLabel={t('chat.ttsPlayer.close')}
        tooltip={desktop ? t('chat.ttsPlayer.close') : undefined}
        style={{
          width: iconBtnSize,
          height: iconBtnSize,
          borderRadius: iconBtnSize / 2,
          alignItems: 'center',
          justifyContent: 'center',
        }}
        hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
        activeStyle={{ backgroundColor: innerChipFill(), opacity: 0.8 }}
        onPress={() => {
          void global.stop('manual').catch(() => {});
        }}
      >
        <Icon name="close" size={desktop ? 16 : 18} color={fg()} />
      </Button>

      {/* Integrated thin progress track along the bottom inner rim of the pill */}
      <View
        testID="tts-player-progress-track"
        role="progressbar"
        accessibilityLabel={t('chat.ttsPlayer.progress')}
        onLayout={e => trackWidth.set(e.bounds.size.width)}
        onPress={handleSeekTrackPress}
        style={{
          position: 'absolute',
          left: desktop ? 23 : 26,
          right: desktop ? 23 : 26,
          bottom: 2,
          height: 3,
          borderRadius: 2,
          backgroundColor: `color-mix(in srgb, ${fg()} 12%, transparent)`,
          overflow: 'hidden',
        }}
      >
        <View
          testID="tts-player-progress-buffered"
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: trackWidth() * bufferedRatio(),
            borderRadius: 2,
            backgroundColor: `color-mix(in srgb, ${fg()} 24%, transparent)`,
          }}
        />
        <View
          testID="tts-player-progress-played"
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: trackWidth() * playedRatio(),
            borderRadius: 2,
            backgroundColor: fg(),
          }}
        />
      </View>
    </View>
  );

  if (hasNativeIosPlayerGlass()) {
    return (
      <View style={{ position: 'relative', height: pillHeight }}>
        <NativeTtsPlayerGlass
          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
        />
        {pillContent}
      </View>
    );
  }
  return pillContent;
}

/**
 * Global floating Liquid Glass TTS mini player for mobile (iOS / Android).
 * Mounted at root sibling of NavStack so playback UI persists across routes and session switches.
 */
export function NativeMobileTtsMediaPlayer(props: { controller?: TtsPlayerController } = {}) {
  const global = props.controller ?? getGlobalSpeech();
  const bottomOffset = () => {
    const anchor = mobilePlayerAnchor();
    if (anchor.inChat && anchor.composerHeight > 0) {
      return anchor.composerHeight + 10;
    }
    return Math.max(anchor.tabBarHeight, safeArea().bottom) + 12;
  };
  return (
    <If when={global.visible()}>
      <View
        testID="tts-media-player-host"
        style={{
          position: 'absolute',
          left: Math.max(12, safeArea().left + 12),
          right: Math.max(12, safeArea().right + 12),
          bottom: bottomOffset(),
          alignItems: 'center',
          pointerEvents: 'box-none',
          zIndex: 15,
        }}
      >
        <TtsPlayerPillBody controller={global} />
      </View>
    </If>
  );
}

/**
 * Global floating Liquid Glass TTS mini player for Desktop (macOS / Windows).
 * Mounted at the window main stage so it stays visible across chats and top-level tabs.
 */
export function NativeDesktopTtsMediaPlayer(props: { windowId: string }) {
  const global = getGlobalSpeech();
  const anchor = () => desktopPlayerAnchor(props.windowId);
  const bottomOffset = () => (anchor().inChat && anchor().composerHeight > 0 ? anchor().composerHeight + 12 : 20);
  const rightOffset = () => (anchor().inChat ? anchor().workStatusReserve : 0);

  return (
    <If when={global.visible()}>
      <View
        testID="tts-media-player-host"
        style={{
          position: 'absolute',
          left: 0,
          right: rightOffset(),
          bottom: bottomOffset(),
          alignItems: 'center',
          pointerEvents: 'box-none',
          zIndex: 20,
        }}
      >
        <TtsPlayerPillBody />
      </View>
    </If>
  );
}
