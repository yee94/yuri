import { colorScheme, computed, effect, platform, Scroll, Text, untracked, View, type TextStyle, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { nativeAppearance } from './appearance';
import { NativeAgentAvatar } from './chat-identity';
import type { NativeCommandRow } from './composer-commands-model';
import type { MixedReferenceRow, NativeReference } from './composer-references';
import {
  referenceHighlightColor,
  referenceQuerySpans,
  referenceQuerySpanStyle,
} from './composer-references-presentation';
import {
  desktopComposerPopupSurfaceStyle,
  desktopComposerShellAccentStyle,
  desktopShellAccentColor,
  resolveDesktopMentionVisual,
  resolveDesktopSlashCommandVisual,
  type DesktopComposerController,
  type DesktopSlashBadgeTone,
} from './desktop-composer-controller';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DesktopFadeSlide,
  DesktopSpinner,
  desktopSpringTransition,
} from './desktop-motion';
import {
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassKbdStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';

export { desktopComposerPopupSurfaceStyle, desktopComposerShellAccentStyle };

const DEFAULT_POPUP_MAX_HEIGHT = 280;

function queryAccentColor(): string {
  const dark = (nativeAppearance.desktop?.()?.scheme() ?? colorScheme()) === 'dark';
  const appearance = nativeAppearance.current();
  return referenceHighlightColor(
    appearance?.cssVars[dark ? 'dark' : 'light'],
    appearance?.themeIDs[dark ? 'dark' : 'light'],
    dark,
  );
}

function HighlightedText(props: {
  value: string;
  query: string;
  color: string;
  style?: TextStyle;
}) {
  return (
    <Text style={props.style}>
      <Each of={referenceQuerySpans(props.value, props.query)}>
        {span => (
          <Text style={referenceQuerySpanStyle(span().matched, props.color)}>
            {span().text}
          </Text>
        )}
      </Each>
    </Text>
  );
}

function CategoryBadge(props: { label: string; bg: string; fg: string; borderColor?: string }) {
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
        backgroundColor: props.bg,
        borderWidth: props.borderColor ? 0.5 : 0,
        borderColor: props.borderColor,
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          fontSize: 10,
          lineHeight: 12,
          fontWeight: '600',
          color: props.fg,
          letterSpacing: 0.2,
          textTransform: 'uppercase',
          numberOfLines: 1,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

function slashOriginBadgeColors(tone: DesktopSlashBadgeTone): { bg: string; fg: string; borderColor?: string } {
  const p = desktopPalette();
  const dark = p.dark;
  if (tone === 'project') {
    return {
      bg: desktopColorWithAlpha(p.info, dark ? 0.16 : 0.11),
      fg: p.info,
      borderColor: desktopColorWithAlpha(p.info, dark ? 0.28 : 0.22),
    };
  }
  if (tone === 'user') {
    return {
      bg: desktopColorWithAlpha(p.success, dark ? 0.16 : 0.11),
      fg: p.success,
      borderColor: desktopColorWithAlpha(p.success, dark ? 0.28 : 0.22),
    };
  }
  return {
    bg: desktopGlassInsetFill(),
    fg: p.mutedForeground,
  };
}

function DesktopSlashPopupRow(props: {
  row: NativeCommandRow;
  query: string;
  selected: boolean;
  highlightColor: string;
  rowRef?: (node: ViewRef | null) => void;
  onHover: () => void;
  onSelect: () => void;
}) {
  const p = () => desktopPalette();
  const visual = () => resolveDesktopSlashCommandVisual(props.row.command, p().dark, t);
  const typeBg = () => desktopColorWithAlpha(props.highlightColor, p().dark ? 0.16 : 0.11);
  const typeBorder = () => desktopColorWithAlpha(props.highlightColor, p().dark ? 0.28 : 0.22);
  const originColors = () => slashOriginBadgeColors(visual().badgeTone);

  return (
    <View
      ref={props.rowRef}
      testID={`desktop-slash-row-${props.row.command.name}`}
      role="button"
      accessible
      focusable={false}
      accessibilityState={{ selected: props.selected }}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 9,
        borderWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        backgroundColor: props.selected ? desktopGlassActiveFill() : 'transparent',
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={{
        backgroundColor: props.selected ? desktopGlassActiveFill() : desktopGlassHoverFill(),
      }}
      onMouseEnter={props.onHover}
      onPress={props.onSelect}
    >
      <View
        style={{
          width: 26,
          height: 26,
          borderRadius: 8,
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          backgroundColor: desktopColorWithAlpha(visual().iconColor, p().dark ? 0.16 : 0.12),
        }}
      >
        <Icon name={visual().iconName} size={14} strokeWidth={1.75} color={visual().iconColor} />
      </View>

      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <HighlightedText
            value={props.row.presentation.title}
            query={props.query}
            color={props.highlightColor}
            style={{
              fontSize: 13,
              lineHeight: 18,
              fontWeight: '600',
              color: p().foreground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          />
          <CategoryBadge
            label={visual().typeBadge}
            bg={typeBg()}
            fg={props.highlightColor}
            borderColor={typeBorder()}
          />
          <If when={!!visual().originBadge}>
            <CategoryBadge
              label={visual().originBadge!}
              bg={originColors().bg}
              fg={originColors().fg}
              borderColor={originColors().borderColor}
            />
          </If>
        </View>
        <If when={!!props.row.presentation.subtitle}>
          <HighlightedText
            value={props.row.presentation.subtitle!}
            query={props.query}
            color={props.highlightColor}
            style={{
              fontSize: 12,
              lineHeight: 16,
              color: p().mutedForeground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          />
        </If>
      </View>
    </View>
  );
}

function DesktopMentionPopupRow(props: {
  row: MixedReferenceRow;
  query: string;
  selected: boolean;
  highlightColor: string;
  rowRef?: (node: ViewRef | null) => void;
  onHover: () => void;
  onSelect: () => void;
}) {
  const p = () => desktopPalette();
  const visual = () =>
    resolveDesktopMentionVisual(props.row.candidate, p().dark, props.row.presentation, t);
  const isPath = () =>
    props.row.candidate.kind === 'file' || props.row.candidate.kind === 'directory';

  return (
    <View
      ref={props.rowRef}
      testID={`desktop-mention-row-${props.row.candidate.kind}-${props.row.candidate.value}`}
      role="button"
      accessible
      focusable={false}
      accessibilityState={{ selected: props.selected }}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 9,
        borderWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        backgroundColor: props.selected ? desktopGlassActiveFill() : 'transparent',
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={{
        backgroundColor: props.selected ? desktopGlassActiveFill() : desktopGlassHoverFill(),
      }}
      onMouseEnter={props.onHover}
      onPress={props.onSelect}
    >
      <View
        style={{
          width: 26,
          height: 26,
          borderRadius: 8,
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          backgroundColor:
            visual().agentName !== undefined
              ? 'transparent'
              : desktopColorWithAlpha(visual().iconColor, p().dark ? 0.16 : 0.12),
        }}
      >
        <If
          when={visual().agentName !== undefined}
          else={
            <Icon
              name={visual().iconName}
              size={14}
              strokeWidth={1.75}
              color={visual().iconColor}
            />
          }
        >
          <NativeAgentAvatar name={visual().agentName} size={22} />
        </If>
      </View>

      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <HighlightedText
            value={props.row.presentation.title}
            query={props.query}
            color={props.highlightColor}
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 13,
              lineHeight: 18,
              fontWeight: '500',
              color: p().foreground,
              numberOfLines: 1,
              textOverflow: isPath() ? 'ellipsis-middle' : 'ellipsis',
            }}
          />
          <If when={!!props.row.presentation.trailingLabel}>
            <Text
              style={{
                fontSize: 11.5,
                lineHeight: 16,
                color: p().mutedForeground,
                flexShrink: 0,
                maxWidth: 160,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {props.row.presentation.trailingLabel}
            </Text>
          </If>
          <If when={!!visual().kindBadge}>
            <CategoryBadge
              label={visual().kindBadge!}
              bg={desktopColorWithAlpha(visual().iconColor, p().dark ? 0.15 : 0.10)}
              fg={visual().iconColor}
              borderColor={desktopColorWithAlpha(visual().iconColor, p().dark ? 0.28 : 0.20)}
            />
          </If>
        </View>
        <If when={!!props.row.presentation.subtitle}>
          <HighlightedText
            value={props.row.presentation.subtitle!}
            query={props.query}
            color={props.highlightColor}
            style={{
              fontSize: 12,
              lineHeight: 16,
              color: p().mutedForeground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          />
        </If>
      </View>
    </View>
  );
}

function PopupKeyboardFooter() {
  const p = () => desktopPalette();
  return (
    <View
      style={{
        marginTop: 4,
        paddingTop: 6,
        paddingHorizontal: 10,
        paddingBottom: 2,
        borderTopWidth: 0.5,
        borderTopColor: desktopGlassDividerColor(),
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
      }}
    >
      <Text
        style={{
          fontSize: 11,
          lineHeight: 15,
          color: p().mutedForeground,
          numberOfLines: 1,
        }}
      >
        {t('chat.autocomplete.keyboardHint')}
      </Text>
    </View>
  );
}

/**
 * Floating Liquid Glass popups for `/` slash commands and `@` references/mentions.
 * Mount directly above the composer card inside `desktop-chat.tsx`.
 */
export function DesktopComposerPopups(props: {
  controller: DesktopComposerController;
  maxHeight?: number;
}) {
  const p = () => desktopPalette();
  const highlightColor = computed(queryAccentColor);
  const maxHeight = () => props.maxHeight ?? DEFAULT_POPUP_MAX_HEIGHT;
  const slashRowRefs = new Map<string, ViewRef>();
  const mentionRowRefs = new Map<string, ViewRef>();

  effect(() => {
    if (!props.controller.slashOpen()) return;
    const idx = props.controller.slashSelectedIndex();
    const row = props.controller.slashRows()[idx];
    if (!row) return;
    untracked(() => {
      slashRowRefs.get(row.presentation.id)?.reveal({ vertical: 'nearest', animated: false });
    });
  });

  effect(() => {
    if (!props.controller.mentionOpen()) return;
    const idx = props.controller.mentionSelectedIndex();
    const row = props.controller.mentionRows()[idx];
    if (!row) return;
    untracked(() => {
      mentionRowRefs.get(row.presentation.id)?.reveal({ vertical: 'nearest', animated: false });
    });
  });

  return (
    <View style={{ width: '100%' }}>
      {/* `/` Slash Command Popup */}
      <DesktopFadeSlide open={props.controller.slashOpen} offsetY={6}>
        <View testID="desktop-slash-popup" style={desktopComposerPopupSurfaceStyle()}>
          <If when={props.controller.commandsFailed()}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 10,
                paddingVertical: 6,
                marginBottom: 4,
                borderRadius: 8,
                backgroundColor: desktopGlassInsetFill(),
              }}
            >
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('common.unavailable')}
              </Text>
              <View
                testID="desktop-slash-retry"
                role="button"
                accessible
                focusable={false}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 6,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => props.controller.retryCommands()}
              >
                <Icon name="refresh" size={12} color={p().foreground} />
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {t('chat.questionDelegate.retry')}
                </Text>
              </View>
            </View>
          </If>

          <If when={props.controller.slashRows().length > 0}>
            <Scroll
              keyboardDismissMode="none"
              keyboardShouldPersistTaps="always"
              style={{ maxHeight: maxHeight() }}
            >
              <View style={{ gap: 2 }}>
                <Each of={props.controller.slashRows()} key={row => row.presentation.id}>
                  {(row, index) => (
                    <DesktopSlashPopupRow
                      row={row()}
                      query={props.controller.slashTrigger()?.query ?? ''}
                      selected={props.controller.slashSelectedIndex() === index()}
                      highlightColor={highlightColor()}
                      rowRef={node => {
                        const id = row().presentation.id;
                        if (node) slashRowRefs.set(id, node);
                        else slashRowRefs.delete(id);
                      }}
                      onHover={() => props.controller.setSlashSelectedIndex(index())}
                      onSelect={() => props.controller.selectSlashCommand(row(), true)}
                    />
                  )}
                </Each>
              </View>
            </Scroll>
          </If>

          <If
            when={
              !props.controller.commandsLoading() &&
              props.controller.slashRows().length === 0 &&
              !props.controller.commandsFailed()
            }
          >
            <View style={{ paddingHorizontal: 10, paddingVertical: 10 }}>
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                {t('chat.commandAutocomplete.empty')}
              </Text>
            </View>
          </If>

          <PopupKeyboardFooter />
        </View>
      </DesktopFadeSlide>

      {/* `@` Mixed Reference / Mention Popup */}
      <DesktopFadeSlide open={props.controller.mentionOpen} offsetY={6}>
        <View testID="desktop-mention-popup" style={desktopComposerPopupSurfaceStyle()}>
          <If when={props.controller.mentionFailed()}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 10,
                paddingVertical: 6,
                marginBottom: 4,
                borderRadius: 8,
                backgroundColor: desktopGlassInsetFill(),
              }}
            >
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                {t('commandPalette.error.files')}
              </Text>
              <View
                testID="desktop-mention-retry"
                role="button"
                accessible
                focusable={false}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 6,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => props.controller.retryMentionSearch()}
              >
                <Icon name="refresh" size={12} color={p().foreground} />
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {t('chat.questionDelegate.retry')}
                </Text>
              </View>
            </View>
          </If>

          <If when={props.controller.mentionBusy() && props.controller.mentionRows().length === 0}>
            <View
              testID="desktop-mention-loading"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                paddingVertical: 14,
                gap: 8,
              }}
            >
              <DesktopSpinner name="refresh" size={14} color={p().mutedForeground} />
            </View>
          </If>

          <If when={props.controller.mentionRows().length > 0}>
            <Scroll
              keyboardDismissMode="none"
              keyboardShouldPersistTaps="always"
              style={{ maxHeight: maxHeight() }}
            >
              <View style={{ gap: 2 }}>
                <Each of={props.controller.mentionRows()} key={row => row.presentation.id}>
                  {(row, index) => (
                    <DesktopMentionPopupRow
                      row={row()}
                      query={props.controller.mentionTrigger()?.query ?? ''}
                      selected={props.controller.mentionSelectedIndex() === index()}
                      highlightColor={highlightColor()}
                      rowRef={node => {
                        const id = row().presentation.id;
                        if (node) mentionRowRefs.set(id, node);
                        else mentionRowRefs.delete(id);
                      }}
                      onHover={() => props.controller.setMentionSelectedIndex(index())}
                      onSelect={() => props.controller.selectMention(row())}
                    />
                  )}
                </Each>
              </View>
            </Scroll>
          </If>

          <If
            when={
              !props.controller.mentionBusy() &&
              props.controller.mentionRows().length === 0
            }
          >
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 10,
                paddingVertical: 8,
              }}
            >
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                {t('chat.fileMentionAutocomplete.empty')}
              </Text>
              <View
                testID="desktop-mention-close"
                role="button"
                accessible
                focusable={false}
                accessibilityLabel={t('gitView.common.close')}
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => props.controller.dismissPopup()}
              >
                <Icon name="close" size={13} color={p().mutedForeground} />
              </View>
            </View>
          </If>

          <PopupKeyboardFooter />
        </View>
      </DesktopFadeSlide>
    </View>
  );
}

/**
 * Polished `!` Shell Mode indicator banner rendered inside the composer card above `<Input>`.
 * Displays a colorful amber terminal icon badge, shell mode label, frosted `Esc` keycap hint,
 * and an interactive exit button.
 */
export function DesktopComposerShellBanner(props: {
  controller: DesktopComposerController;
  testID?: string;
}) {
  const p = () => desktopPalette();
  const accent = () => desktopShellAccentColor(p().dark);

  return (
    <DesktopFadeSlide open={props.controller.isShellMode} offsetY={4}>
      <View
        testID={props.testID ?? 'desktop-shell-mode-banner'}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 10,
          borderWidth: 0.5,
          borderColor: desktopColorWithAlpha(accent(), p().dark ? 0.30 : 0.26),
          backgroundColor: desktopColorWithAlpha(accent(), p().dark ? 0.12 : 0.08),
          gap: 8,
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 22,
              height: 22,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: desktopColorWithAlpha(accent(), p().dark ? 0.22 : 0.16),
              flexShrink: 0,
            }}
          >
            <Icon name="terminal-box" size={13} strokeWidth={1.9} color={accent()} />
          </View>
          <Text
            style={{
              fontSize: 12.5,
              lineHeight: 16,
              fontWeight: '600',
              color: accent(),
              numberOfLines: 1,
            }}
          >
            {t('chat.workStatus.shell.untitled')}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
            <View
              style={{
                ...desktopGlassKbdStyle(),
                paddingHorizontal: 5,
                paddingVertical: 1.5,
              }}
            >
              <Text
                style={{
                  fontSize: 10.5,
                  lineHeight: 13,
                  fontWeight: '600',
                  color: p().mutedForeground,
                }}
              >
                Esc
              </Text>
            </View>
            <Text style={{ fontSize: 11.5, lineHeight: 15, color: p().mutedForeground }}>
              {t('gitView.common.close')}
            </Text>
          </View>
        </View>

        <Button
          testID="desktop-shell-mode-exit"
          accessibilityLabel={t('gitView.common.close')}
          style={{
            width: 22,
            height: 22,
            borderRadius: 6,
            alignItems: 'center',
            justifyContent: 'center',
            ...desktopSpringTransition(),
          }}
          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
          onPress={() => props.controller.exitShellMode()}
        >
          <Icon name="close" size={12} color={p().mutedForeground} />
        </Button>
      </View>
    </DesktopFadeSlide>
  );
}

/**
 * Minimalist active-only Shell Mode indicator icon for desktop composers.
 * Renders nothing in normal mode; when `!` activates Shell Mode, displays a compact
 * solid glowing amber terminal icon that exits Shell Mode on press.
 */
export function DesktopComposerShellIndicator(props: {
  controller: DesktopComposerController;
  testID?: string;
  dimmed?: boolean;
}) {
  const p = () => desktopPalette();
  const accent = () => desktopShellAccentColor(p().dark);
  const iconColor = () => (p().dark ? '#18181B' : '#FFFFFF');

  return (
    <If when={props.controller.isShellMode()}>
      <Button
        testID={props.testID ?? 'desktop-shell-mode-indicator'}
        accessibilityLabel={`${t('chat.workStatus.shell.untitled')} · ${t('gitView.common.close')}`}
        tooltip={`${t('chat.workStatus.shell.untitled')} (Esc)`}
        style={{
          width: 24,
          height: 24,
          borderRadius: 7,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: accent(),
          ...(platform.os === 'android'
            ? {}
            : {
                boxShadow: p().dark
                  ? `0 0 10px ${desktopColorWithAlpha(accent(), 0.58)}, 0 0 3px ${desktopColorWithAlpha('#FBBF24', 0.72)}`
                  : `0 0 8px ${desktopColorWithAlpha(accent(), 0.44)}, 0 0 2px ${desktopColorWithAlpha(accent(), 0.56)}`,
              }),
          opacity: props.dimmed ? 0.45 : 1,
          ...desktopSpringTransition(),
        }}
        hoverStyle={{
          backgroundColor: p().dark ? '#FBBF24' : '#B45309',
          ...(platform.os === 'android'
            ? {}
            : {
                boxShadow: p().dark
                  ? `0 0 13px ${desktopColorWithAlpha('#FBBF24', 0.72)}, 0 0 4px ${desktopColorWithAlpha('#FDE68A', 0.8)}`
                  : `0 0 10px ${desktopColorWithAlpha(accent(), 0.56)}, 0 0 3px ${desktopColorWithAlpha(accent(), 0.68)}`,
              }),
        }}
        activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
        onPress={() => {
          props.controller.exitShellMode();
          props.controller.restoreFocusAndCaret();
        }}
      >
        <Icon name="terminal-box" size={13} strokeWidth={2.1} color={iconColor()} />
      </Button>
    </If>
  );
}

/**
 * Interactive Liquid Glass reference chips row for active `@` mentions (files, directories,
 * agents, skills, sessions) inside the desktop composer card.
 */
export function DesktopComposerReferenceChips(props: {
  references: readonly NativeReference[];
  onRemove: (reference: NativeReference) => void;
  disabled?: boolean;
  testID?: string;
}) {
  const p = () => desktopPalette();

  return (
    <If when={props.references.length > 0}>
      <View
        testID={props.testID ?? 'desktop-composer-reference-chips'}
        style={{
          flexDirection: 'row',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <Each
          of={props.references}
          key={ref => `${ref.kind}:${ref.value}:${ref.start}:${ref.end}`}
        >
          {(ref, index) => {
            const visual = () => resolveDesktopMentionVisual(ref(), p().dark, undefined, t);
            const isPath = () => ref().kind === 'file' || ref().kind === 'directory';
            return (
              <View
                testID={`desktop-ref-chip-${ref().kind}-${index()}`}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  paddingLeft: 7,
                  paddingRight: 5,
                  paddingVertical: 4,
                  borderRadius: 9,
                  borderWidth: 0.5,
                  borderColor: desktopColorWithAlpha(visual().iconColor, p().dark ? 0.30 : 0.24),
                  backgroundColor: desktopColorWithAlpha(visual().iconColor, p().dark ? 0.14 : 0.09),
                  maxWidth: 260,
                }}
              >
                <If
                  when={visual().agentName !== undefined}
                  else={
                    <Icon
                      name={visual().iconName}
                      size={13}
                      strokeWidth={1.75}
                      color={visual().iconColor}
                    />
                  }
                >
                  <NativeAgentAvatar name={visual().agentName} size={15} />
                </If>
                <Text
                  style={{
                    fontSize: 12,
                    lineHeight: 16,
                    fontWeight: '500',
                    color: p().foreground,
                    maxWidth: 200,
                    numberOfLines: 1,
                    textOverflow: isPath() ? 'ellipsis-middle' : 'ellipsis',
                  }}
                >
                  {ref().label}
                </Text>
                <Button
                  testID={`desktop-ref-chip-remove-${index()}`}
                  accessibilityLabel={t('gitView.common.close')}
                  disabled={props.disabled}
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: 5,
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  onPress={() => props.onRemove(ref())}
                >
                  <Icon name="close" size={11} color={p().mutedForeground} />
                </Button>
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}
