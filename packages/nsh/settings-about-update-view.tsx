import { openUrl, platform, Scroll, Text, View } from 'nsh';
import { Button, Progress, TextView } from 'nsh/base';
import { YuriMark } from './branding';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';
import {
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import { SettingsActionButton, SettingsEditorSheetHeader, SettingsErrorToast, SettingsGroup, SettingsRow, SettingsSpinner, settingsActionCompact, settingsCanvasStyle, settingsPageContent, settingsPalette, settingsType } from './settings-controls';

export type UpdateChangelogSection = {
  version: string;
  date: string;
  content: string;
};

const CHANGELOG_SECTION_RE = /^## \[([^\]]+)\]\s*-\s*(\d{4}-\d{2}-\d{2})\s*$/gm;

/** Splits standard Keep-a-Changelog markdown (`## [x.y.z] - YYYY-MM-DD`) into structured release cards. */
export function parseUpdateChangelogSections(markdown: string): UpdateChangelogSection[] {
  const matches: Array<{ version: string; date: string; start: number; bodyStart: number }> = [];
  CHANGELOG_SECTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHANGELOG_SECTION_RE.exec(markdown)) !== null) {
    matches.push({
      version: (m[1] ?? '').trim(),
      date: (m[2] ?? '').trim(),
      start: m.index,
      bodyStart: m.index + m[0].length,
    });
  }
  if (matches.length === 0) return [];
  const sections: UpdateChangelogSection[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i]!;
    const end = matches[i + 1]?.start ?? markdown.length;
    const content = markdown.slice(cur.bodyStart, end).trim();
    if (cur.version && content) {
      sections.push({ version: cur.version, date: cur.date, content });
    }
  }
  return sections;
}

const formatVersionPill = (raw: string) => {
  const trimmed = raw.trim();
  return /^\d/.test(trimmed) ? `v${trimmed}` : trimmed;
};

function renderUpdateNotes(notes: () => string) {
  return <TextView markdown={notes()} links="report" renderImage={image => <Text>{image.alt}</Text>} onLinkPress={e => { if (/^https:\/\//i.test(e.url)) void openUrl(e.url).catch(() => {}); }} />;
}

export function AboutAction(props: { label: string; icon?: 'refresh' | 'loader' | 'download' | 'question'; disabled?: boolean; active?: boolean; primary?: boolean; testID?: string; onPress(): void }) {
  if (platform?.desktop) return <SettingsActionButton {...props} desktopPrimary={props.primary} compact spinning={props.icon === 'loader'} />;
  return <Button testID={props.testID} disabled={props.disabled} onPress={props.onPress} class={`${settingsActionCompact} shrink flex-row gap-1.5 disabled:opacity-50`}>
    <If when={props.icon}>{icon => icon() === 'loader'
      ? <SettingsSpinner active={props.active} size={platform?.desktop === true ? 14 : 16} icon="loader" color={settingsPalette().label} class="shrink-0" />
      : <View class="shrink-0"><Icon name={icon()} size={platform?.desktop === true ? 14 : 16} color={settingsPalette().label} /></View>
    }</If>
    <Text class="shrink min-w-0" style={{ ...settingsType('label'), fontWeight: '500', color: settingsPalette().label }}>{props.label}</Text>
  </Button>;
}

type AboutUpdateSheetProps = {
  open: boolean; title: string; onClose(): void; currentVersion?: string; version?: string;
  description?: string; method?: string; notes?: string | null; warning?: string; error?: string;
  status?: string; progress?: number | null; progressID: string; busy?: boolean;
  action?: { label: string; testID: string; disabled?: boolean; press(): void };
};

function DesktopAboutUpdateSheet(props: AboutUpdateSheetProps) {
  const p = () => desktopPalette();
  const isMac = () => platform.os === 'macos';
  const curve = () => (isMac() ? { borderCurve: 'continuous' as const } : {});
  const clampedProgress = () => {
    const raw = props.progress;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.max(0, Math.min(100, Math.round(raw)))
      : null;
  };
  const sections = () => (props.notes ? parseUpdateChangelogSections(props.notes) : []);
  const showStatusDock = () => Boolean(props.busy || props.status || props.error);
  const actionIcon = () => {
    const id = props.action?.testID ?? '';
    if (id.includes('restart')) return 'restart' as const;
    if (id.includes('done')) return 'check' as const;
    return 'download' as const;
  };

  return (
    <NativeSheet
      open={props.open}
      onOpenChange={e => { if (!e.open) props.onClose(); }}
      detents={[0.78]}
      accessibilityLabel={props.title}
    >
      {/* Hero Liquid Glass Header */}
      <View
        style={{
          flexShrink: 0,
          paddingHorizontal: 24,
          paddingTop: 22,
          paddingBottom: 18,
          borderBottomWidth: 0.5,
          borderBottomColor: desktopGlassDividerColor(),
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, flex: 1, minWidth: 0 }}>
            {/* Liquid Glass Brand Emblem Tile */}
            <View
              style={{
                width: 46,
                height: 46,
                borderRadius: 14,
                ...curve(),
                borderWidth: 0.5,
                borderColor: p().dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)',
                backgroundColor: p().dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(255, 255, 255, 0.78)',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                boxShadow: p().dark
                  ? 'inset 0 0.5px 0 rgba(255, 255, 255, 0.16), 0 4px 12px rgba(0, 0, 0, 0.28)'
                  : 'inset 0 0.5px 0 rgba(255, 255, 255, 0.9), 0 4px 12px rgba(15, 23, 42, 0.06)',
              }}
            >
              <YuriMark pixelSize={28} decorative />
            </View>

            <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
              <Text
                style={{
                  fontSize: 17,
                  fontWeight: '600',
                  color: p().foreground,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {props.title}
              </Text>
              <If when={Boolean(props.currentVersion || props.version || props.method)}>
                <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                  <If when={props.currentVersion}>
                    {ver => (
                      <View
                        style={{
                          height: 22,
                          paddingHorizontal: 8,
                          borderRadius: 999,
                          backgroundColor: desktopGlassInsetFill(),
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontWeight: '500',
                            fontVariant: ['tabular-nums'],
                            color: p().mutedForeground,
                          }}
                        >
                          {formatVersionPill(ver())}
                        </Text>
                      </View>
                    )}
                  </If>
                  <If when={Boolean(props.currentVersion && props.version)}>
                    <Icon name="arrow-right" size={12} color={p().mutedForeground} />
                  </If>
                  <If when={props.version}>
                    {ver => (
                      <View
                        style={{
                          height: 22,
                          paddingHorizontal: 9,
                          borderRadius: 999,
                          borderWidth: 0.5,
                          borderColor: desktopColorWithAlpha(p().primary, p().dark ? 0.36 : 0.24),
                          backgroundColor: desktopColorWithAlpha(p().primary, p().dark ? 0.20 : 0.10),
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontWeight: '600',
                            fontVariant: ['tabular-nums'],
                            color: p().primary,
                          }}
                        >
                          {formatVersionPill(ver())}
                        </Text>
                      </View>
                    )}
                  </If>
                  <If when={props.method}>
                    {method => (
                      <View
                        style={{
                          height: 22,
                          paddingHorizontal: 8,
                          borderRadius: 999,
                          backgroundColor: desktopGlassInsetFill(),
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().mutedForeground }}>{method()}</Text>
                      </View>
                    )}
                  </If>
                </View>
              </If>
            </View>
          </View>

          <Button
            testID={`${props.progressID}-close`}
            accessibilityLabel={t('mobile.surface.closeAria')}
            onPress={props.onClose}
            style={{ ...desktopIconButtonStyle('ghost', 'md'), ...desktopSpringTransition() }}
            hoverStyle={desktopCloseButtonHoverStyle(true)}
            activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
          >
            <Icon name="close" size={16} color={p().mutedForeground} />
          </Button>
        </View>

        <If when={props.description}>
          {desc => (
            <Text style={{ marginTop: 12, fontSize: 13, lineHeight: 19, color: p().mutedForeground }}>
              {desc()}
            </Text>
          )}
        </If>

        <If when={props.warning}>
          {warning => (
            <View
              style={{
                marginTop: 12,
                flexDirection: 'row',
                alignItems: 'flex-start',
                gap: 8,
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: 12,
                ...curve(),
                borderWidth: 0.5,
                borderColor: desktopColorWithAlpha(p().warning, p().dark ? 0.30 : 0.34),
                backgroundColor: desktopColorWithAlpha(p().warning, p().dark ? 0.13 : 0.12),
              }}
            >
              <View style={{ marginTop: 1, flexShrink: 0 }}>
                <Icon name="alert" size={14} color={p().warning} />
              </View>
              <Text style={{ flex: 1, fontSize: 12.5, lineHeight: 18, color: p().foreground }}>
                {warning()}
              </Text>
            </View>
          )}
        </If>
      </View>

      {/* Scrollable Frosted Glass Changelog Area */}
      <Scroll
        class="flex-1"
        contentStyle={{
          paddingHorizontal: 24,
          paddingTop: 18,
          paddingBottom: 20,
          gap: 10,
        }}
      >
        <If when={props.notes}>
          {notes => (
            <View style={{ gap: 10 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 2 }}>
                <Icon name="sparkling" size={13} color={p().primary} />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '600',
                    color: p().mutedForeground,
                  }}
                >
                  {t('updateDialog.changelog.title')}
                </Text>
              </View>

              <View
                testID={`${props.progressID}-changelog`}
                style={{
                  borderRadius: 16,
                  ...curve(),
                  borderWidth: 0.5,
                  borderColor: p().dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.075)',
                  backgroundColor: p().dark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(255, 255, 255, 0.62)',
                  overflow: 'hidden',
                }}
              >
                <If
                  when={sections().length > 0}
                  else={() => (
                    <View style={{ paddingHorizontal: 18, paddingVertical: 16 }}>
                      {renderUpdateNotes(notes)}
                    </View>
                  )}
                >
                  <Each of={sections()} key={section => `${section.version}-${section.date}`}>
                    {(section, index) => (
                      <View
                        style={{
                          paddingHorizontal: 18,
                          paddingVertical: 15,
                          gap: 10,
                          ...(index() > 0
                            ? {
                                borderTopWidth: 0.5,
                                borderTopColor: desktopGlassDividerColor(),
                              }
                            : {}),
                        }}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                          <View
                            style={{
                              height: 21,
                              paddingHorizontal: 8,
                              borderRadius: 6,
                              backgroundColor: desktopColorWithAlpha(p().primary, p().dark ? 0.16 : 0.10),
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 11.5,
                                fontWeight: '600',
                                fontVariant: ['tabular-nums'],
                                color: p().primary,
                              }}
                            >
                              {formatVersionPill(section().version)}
                            </Text>
                          </View>
                          <Text
                            style={{
                              fontSize: 11.5,
                              fontVariant: ['tabular-nums'],
                              color: p().mutedForeground,
                            }}
                          >
                            {section().date}
                          </Text>
                        </View>
                        {renderUpdateNotes(() => section().content)}
                      </View>
                    )}
                  </Each>
                </If>
              </View>
            </View>
          )}
        </If>
      </Scroll>

      {/* Pinned Liquid Glass Progress / Status / Error Dock */}
      <If when={showStatusDock()}>
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: 24,
            paddingTop: 12,
            paddingBottom: 14,
            gap: 10,
            borderTopWidth: 0.5,
            borderTopColor: desktopGlassDividerColor(),
          }}
        >
          <If when={Boolean(props.busy || props.status)}>
            <View
              style={{
                borderRadius: 14,
                ...curve(),
                borderWidth: 0.5,
                borderColor: p().dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.08)',
                backgroundColor: p().dark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.68)',
                paddingHorizontal: 15,
                paddingVertical: 12,
                gap: 10,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                  <If
                    when={props.busy}
                    else={() => <Icon name="checkbox-circle" size={15} color={p().success} />}
                  >
                    <DesktopSpinner size={14} color={p().primary} />
                  </If>
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 13,
                      fontWeight: '500',
                      color: p().foreground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {props.status ?? props.title}
                  </Text>
                </View>

                <If when={props.busy && clampedProgress() !== null}>
                  <View
                    style={{
                      height: 22,
                      paddingHorizontal: 8,
                      borderRadius: 999,
                      backgroundColor: desktopColorWithAlpha(p().primary, p().dark ? 0.18 : 0.10),
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontWeight: '600',
                        fontVariant: ['tabular-nums'],
                        color: p().primary,
                      }}
                    >
                      {`${clampedProgress()}%`}
                    </Text>
                  </View>
                </If>
              </View>

              <If when={props.busy}>
                <Progress
                  testID={props.progressID}
                  value={clampedProgress() ?? undefined}
                  indeterminate={clampedProgress() == null}
                  accessibilityLabel={props.status ?? props.title}
                  trackClass="overflow-hidden rounded-full"
                  trackStyle={{
                    height: 6,
                    borderRadius: 999,
                    backgroundColor: p().dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.08)',
                  }}
                  indicatorClass={clampedProgress() == null ? 'h-full w-1/3 rounded-full' : 'h-full rounded-full'}
                  indicatorStyle={{
                    height: '100%',
                    borderRadius: 999,
                    backgroundColor: p().primary,
                  }}
                />
              </If>
            </View>
          </If>

          <If when={props.error}>
            {err => (
              <View
                testID={`${props.progressID}-error`}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  paddingHorizontal: 14,
                  paddingVertical: 11,
                  borderRadius: 12,
                  ...curve(),
                  borderWidth: 0.5,
                  borderColor: desktopColorWithAlpha(p().error, p().dark ? 0.34 : 0.24),
                  backgroundColor: desktopColorWithAlpha(p().error, p().dark ? 0.16 : 0.09),
                }}
              >
                <Icon name="alert" size={15} color={p().error} />
                <Text style={{ flex: 1, fontSize: 12.5, lineHeight: 18, color: p().error }}>
                  {err()}
                </Text>
              </View>
            )}
          </If>
        </View>
      </If>

      {/* Footer Action Bar */}
      <View
        style={{
          flexShrink: 0,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'flex-end',
          gap: 10,
          paddingHorizontal: 24,
          paddingVertical: 14,
          borderTopWidth: 0.5,
          borderTopColor: desktopGlassDividerColor(),
        }}
      >
        <Button
          testID={`${props.progressID}-later`}
          onPress={props.onClose}
          style={{
            ...desktopButtonStyle('ghost', 'md'),
            height: 34,
            paddingHorizontal: 14,
            borderRadius: 10,
            ...curve(),
          }}
          hoverStyle={desktopButtonHoverStyle('ghost')}
          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
        >
          <Text style={{ fontSize: 13, fontWeight: '500', color: p().mutedForeground }}>
            {t('updateDialog.actions.later')}
          </Text>
        </Button>

        <If when={props.action}>
          {action => (
            <Button
              testID={action().testID}
              disabled={action().disabled}
              onPress={() => action().press()}
              style={{
                ...desktopButtonStyle('solid', 'md'),
                height: 34,
                paddingHorizontal: 16,
                borderRadius: 10,
                gap: 6,
                ...curve(),
              }}
              hoverStyle={desktopButtonHoverStyle('solid')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              disabledStyle={{ opacity: 0.45 }}
            >
              <Icon name={actionIcon()} size={14} color={p().foreground} />
              <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
                {action().label}
              </Text>
            </Button>
          )}
        </If>
      </View>
    </NativeSheet>
  );
}

export function AboutUpdateSheet(props: AboutUpdateSheetProps) {
  if (platform?.desktop === true) {
    return <DesktopAboutUpdateSheet {...props} />;
  }
  const versionLabel = () => [props.currentVersion, props.version].filter(Boolean).join(' → ');
  return <NativeSheet open={props.open} onOpenChange={e => { if (!e.open) props.onClose(); }} detents={[.75]} popupStyle={settingsCanvasStyle()}>
    <SettingsEditorSheetHeader title={props.title} onClose={props.onClose} closeTestID={`${props.progressID}-close`} />
    <Scroll class="flex-1" contentStyle={settingsPageContent()}>
      <If when={versionLabel()}><Text class="text-sm text-foreground" style={{ fontVariant: ['tabular-nums'] }}>{versionLabel()}{props.method ? ` · ${props.method}` : ''}</Text></If>
      <If when={props.description}><Text class="text-sm text-muted-foreground">{props.description}</Text></If>
      <If when={props.warning}><Text class="text-sm text-muted-foreground">{props.warning}</Text></If>
      <If when={props.notes}>{notes => <SettingsGroup label={t('updateDialog.changelog.title')}><SettingsRow layout="stacked">
        {renderUpdateNotes(notes)}
      </SettingsRow></SettingsGroup>}</If>
      <If when={props.status}><Text class="text-sm text-muted-foreground">{props.status}{props.busy && props.progress != null ? ` ${Math.round(props.progress)}%` : ''}</Text></If>
      <If when={props.busy}><Progress testID={props.progressID} value={props.progress ?? undefined} indeterminate={props.progress == null} accessibilityLabel={props.status ?? props.title} trackClass="h-1 overflow-hidden rounded-full bg-border" indicatorClass={props.progress == null ? 'h-full w-1/3 rounded-full bg-foreground' : 'h-full rounded-full bg-foreground'} /></If>
    </Scroll>
    <SettingsErrorToast testID={`${props.progressID}-error`} title={props.error} />
    <If when={props.action}>{action => <View class="shrink-0 flex-row justify-end px-[18px] pb-4 pt-2"><SettingsActionButton label={action().label} disabled={action().disabled} testID={action().testID} onPress={() => action().press()} /></View>}</If>
  </NativeSheet>;
}
