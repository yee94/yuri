import { colorScheme, computed, effect, Image, lifecycle, platform, safeArea, Scroll, signal, Text, token, untracked, View, windowSize, type InputRef, type JSX } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import type { MobileMenuItem } from '../ui/src/mobile/sessionMenuModel';
import type { MobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import { tasksAllDoneArtwork as artwork } from '../ui/src/lib/tasksAllDoneArtwork';
import { Icon } from './Icon';
import { nativeDensity } from './appearance';
import { t } from './i18n';
import { androidSheetGrabberHeight, NativeSheet } from './native-sheet';
import { contentSheetDetentFraction } from './sheet-presentation';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { projectHomeGeometry, type PinnedSessionCheckout } from './projects-presentation';
import { DesktopChromeSlot, hasActiveChromeSlot } from './desktop-chrome-slot';
import { SettingsConfirmButton, SettingsEditorSheetHeader, SettingsSpinner, settingsCanvasStyle, settingsPalette } from './settings-controls';
import { DesktopBusyRing } from './desktop-motion';
import { desktopPalette } from './desktop-theme';
import { ProjectsSessionIndicator } from './projects-attention-indicator';
import { normalizeSourceDeviceName } from './session-source-device';

export function ProjectsPinnedSubtitle(props: {
  sessionID: string;
  projectLabel: string;
  checkout?: PinnedSessionCheckout | null;
  sourceDeviceName?: string;
}) {
  const scale = () => nativeDensity().scale;
  const muted = () => String(token('muted-foreground'));
  const iconSize = () => 10 * scale();
  const sourceDeviceLabel = () => normalizeSourceDeviceName(props.sourceDeviceName);
  const labelStyle = () => ({ ...projectHomeGeometry.sessionMeta, flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: 'ellipsis' as const });
  return <View class="flex-row items-center min-w-0" style={{ gap: 6 * scale() }}>
    <View class="flex-row items-center min-w-0" style={{ gap: 3 * scale(), maxWidth: sourceDeviceLabel() ? (props.checkout ? '38%' : '55%') : (props.checkout ? '55%' : '100%') }}>
      <Icon name="folder" size={iconSize()} color={muted()} style={{ flexShrink: 0 }} />
      <Text testID={`projects-pinned-session-project-${props.sessionID}`} class="min-w-0 text-muted-foreground" style={labelStyle()}>{props.projectLabel.trim() || t('sessions.sidebar.task.unassigned')}</Text>
    </View>
    <If when={sourceDeviceLabel()}>
      {device => <View class="flex-row items-center min-w-0" style={{ gap: 3 * scale(), flexShrink: 1, maxWidth: props.checkout ? '34%' : '45%' }}>
        <Icon name="computer" size={iconSize()} color={muted()} style={{ flexShrink: 0 }} />
        <Text testID={`projects-pinned-session-source-device-${props.sessionID}`} class="min-w-0 text-muted-foreground" style={labelStyle()}>{device()}</Text>
      </View>}
    </If>
    <If when={props.checkout}>
      {sub => <View class="flex-1 flex-row items-center min-w-0" style={{ gap: 3 * scale() }}>
        <Icon name={sub().kind === 'branch' ? 'git-branch' : 'node-tree'} size={iconSize()} color={muted()} style={{ flexShrink: 0 }} />
        <Text testID={`projects-pinned-session-checkout-${props.sessionID}`} class="min-w-0 text-muted-foreground" style={labelStyle()}>{sub().label}</Text>
      </View>}
    </If>
  </View>;
}

export function ProjectsPagination(props: {
  showFewer: boolean; showMore: boolean; fewerTestID: string; moreTestID: string; onFewer: () => void; onMore: () => void;
  style?: Record<string, unknown>; activeStyle?: Record<string, unknown>; loading?: boolean; showBusyDots?: boolean; sidebar?: boolean;
}) {
  const muted = () => String(token('muted-foreground'));
  const btnStyle = () => ({ ...mobilePressTransition('row'), ...props.style });
  const btnActive = () => props.activeStyle ?? mobilePressActiveStyle('row');
  // iPad sidebar mirrors PC `DesktopUnifiedProjectFooterRow`: plain 28pt text rows aligned with session titles, no chevron.
  const sidebarRow = (testID: string, label: string, onPress: () => void, disabled?: boolean) => <Button testID={testID} class="flex-row items-center rounded-lg" style={{ width: '100%', height: 28, flexShrink: 0, paddingLeft: projectsSidebarRowInset, paddingRight: 8, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} disabled={disabled} onPress={() => { Haptics.impact('light'); onPress(); }}><Text class="text-muted-foreground" style={{ fontSize: 12, numberOfLines: 1 }}>{label}</Text></Button>;
  return <If when={props.sidebar} else={() => <>
    <If when={props.showFewer}><Button testID={props.fewerTestID} class="flex-row items-center" style={btnStyle()} activeStyle={btnActive()} onPress={() => { Haptics.impact('light'); props.onFewer(); }}><Text class="flex-1 font-medium text-muted-foreground" style={{ ...projectHomeGeometry.title, numberOfLines: 1 }}>{t('sessions.sidebar.group.showFewer')}</Text><Icon name="arrow-right-s" size={projectHomeGeometry.chevron} color={muted()} /></Button></If>
    <If when={props.showMore}><Button testID={props.moreTestID} class="flex-row items-center" style={btnStyle()} activeStyle={btnActive()} disabled={props.loading} accessibilityHint={props.showBusyDots && props.loading ? t('common.loading') : undefined} onPress={() => { Haptics.impact('light'); props.onMore(); }}><Text class="flex-1 font-medium text-muted-foreground" style={{ ...projectHomeGeometry.title, numberOfLines: 1 }}>{t('sessions.sidebar.group.showMore')}</Text><If when={props.showBusyDots && props.loading}><Text class="text-muted-foreground" accessible={false}>…</Text></If><Icon name="arrow-right-s" size={projectHomeGeometry.chevron} color={muted()} /></Button></If>
  </>}>
    <If when={props.showFewer}>{sidebarRow(props.fewerTestID, t('sessions.sidebar.group.showFewer'), props.onFewer)}</If>
    <If when={props.showMore}>{sidebarRow(props.moreTestID, t('sessions.sidebar.group.showMore'), props.onMore, props.loading)}</If>
  </If>;
}

/** Left inset of iPad sidebar session titles and pagination, same as PC tree rows (depth 1). */
export const projectsSidebarRowInset = 28;

/** iPad sidebar unread dot before the title, matching PC `DesktopUnifiedSessionRow`. */
export function ProjectsSidebarUnreadDot(props: { sessionID: string }) {
  return <View testID={`projects-sidebar-unread-dot-${props.sessionID}`} accessibilityLabel={t('sessions.sidebar.session.status.unread')} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: desktopPalette().sessionUnread, flexShrink: 0 }} />;
}

/** iPad sidebar trailing slot, matching PC: busy ring replaces the time; blocking question/permission keeps its status glyph. */
export function ProjectsSidebarTrailingStatus(props: { indicator: MobileSessionIndicator; sessionID: string; time: string; active?: boolean }) {
  const blocked = () => props.indicator === 'question' || props.indicator === 'permission';
  return <If when={props.indicator === 'running'} else={() => <If when={blocked()} else={() => <If when={!!props.time}><Text class="shrink-0 text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, fontVariant: ['tabular-nums'] }}>{props.time}</Text></If>}><ProjectsSessionIndicator indicator={props.indicator} sessionID={props.sessionID} active={props.active} /></If>}>
    <View testID={`projects-sidebar-busy-${props.sessionID}`} accessibilityLabel={t('sessions.sidebar.session.status.active')} class="shrink-0 items-center justify-center">
      <DesktopBusyRing size={14} color={desktopPalette().primary} active={props.active !== false && lifecycle() === 'active'} />
    </View>
  </If>;
}

/** iPad sidebar inline rename, matching PC `DesktopInlineRenameInput`: commits on submit/blur, smart title beside the field. */
export function ProjectsSidebarRenameInput(props: { testID: string; value: string; pending: boolean; inset: number; minHeight: number; onChange: (value: string) => void; onCommit: () => void; onSmartTitle: () => void }) {
  let smartPressing = false;
  return <View class="flex-1 flex-row items-center" style={{ minHeight: props.minHeight, paddingLeft: props.inset, paddingRight: 4, gap: 4 }}>
    <Input
      testID={`${props.testID}-input`}
      class="flex-1 min-w-0"
      value={props.value}
      disabled={props.pending}
      autoFocus
      returnKeyType="done"
      submitBehavior="submit"
      accessibilityLabel={t('sessions.sidebar.session.menu.rename')}
      onFocus={() => { smartPressing = false; }}
      onChange={e => props.onChange(e.value)}
      onSubmit={props.onCommit}
      onBlur={() => { if (!smartPressing) props.onCommit(); }}
      style={{ height: 26, fontSize: 13, paddingHorizontal: 6, paddingVertical: 0, borderRadius: 5, borderWidth: 1, borderColor: desktopPalette().primary, backgroundColor: token('background'), color: token('foreground') }}
    />
    <Button
      testID={`${props.testID}-smart-title`}
      class="shrink-0 rounded-md items-center justify-center"
      style={{ width: 26, height: 26, ...mobilePressTransition('icon') }}
      activeStyle={mobilePressActiveStyle('icon')}
      disabled={props.pending}
      accessibilityLabel={t('sessions.sidebar.session.rename.smartTitle')}
      onPressDown={() => { smartPressing = true; }}
      onPress={() => { smartPressing = false; Haptics.impact('light'); props.onSmartTitle(); }}
    >
      <If when={props.pending} else={<Icon name="pencil-ai" size={16} />}><SettingsSpinner active size={14} color={String(token('muted-foreground'))} /></If>
    </Button>
  </View>;
}

function allDoneArtworkSource() {
  const fg = token('muted-foreground'), bg = token('background');
  const node = (tag: string, p: Record<string, string | number>) => `<${tag} ${Object.entries(p).map(([k, v]) => `${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}="${v === 'currentColor' ? fg : v}"`).join(' ')}/>`;
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${artwork.size}" height="${artwork.size}" viewBox="0 0 ${artwork.size} ${artwork.size}" fill="none" stroke="${fg}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${node('circle', artwork.backdrop)}<g transform="${artwork.paperTransform}">${artwork.paper.map(([tag, p]) => node(tag, p)).join('')}</g>${node('circle', artwork.seal)}${node('path', { ...artwork.check, stroke: bg })}${artwork.accents.map(([tag, p]) => node(tag, p)).join('')}</svg>`);
}

export function ProjectsTasksEmpty(props: { filtered?: boolean; onNewSession?: () => void; disabled?: boolean }) {
  const id = () => props.filtered ? 'projects-task-filtered-empty' : 'projects-task-all-done';
  const festive = () => !props.filtered && hasActiveChromeSlot('sidebar.footer-corner');
  return <View testID={id()} class="items-center" style={{ paddingHorizontal: 24, paddingVertical: 64 }}>
    <If
      when={festive()}
      else={() => <Image testID={`${id()}-artwork`} accessible={false} src={allDoneArtworkSource()} style={{ width: 112, height: 112 }} />}
    >
      <DesktopChromeSlot slot="sidebar.footer-corner" active={() => true} scale={128 / 88} testID={`${id()}-diorama`} containerStyle={{ position: 'relative' }} />
    </If>
    <Text class="text-center text-muted-foreground" style={{ marginTop: 12, fontSize: 14, lineHeight: 20 }}>{t(props.filtered ? 'mobile.tasks.empty.filtered' : 'mobile.tasks.empty.allDone')}</Text>
    <If when={!!props.onNewSession}><Button testID="projects-task-new-session" class="relative flex-row items-center justify-center gap-2 rounded-full overflow-hidden" style={{ marginTop: 20, minHeight: 40, paddingHorizontal: 20, ...mobilePressTransition('control') }} activeStyle={mobilePressActiveStyle('control')} accessibilityLabel={t('mobile.projects.menu.newChat')} disabled={props.disabled} onPress={() => { if (!props.disabled) props.onNewSession?.(); }}>
      <View class="absolute inset-0 rounded-full bg-foreground" style={{ opacity: .14, pointerEvents: 'none' }} /><Icon name="chat-new" size={16} /><Text class="text-foreground font-medium" style={{ fontSize: 14, lineHeight: 20 }}>{t('mobile.projects.menu.newChat')}</Text>
    </Button></If>
  </View>;
}

const rowHeight = 56, sectionGap = 20, inset = 12, headerHeight = 36, grabberSpace = 16, headerGap = 4;
export type ProjectsRowMenuItem = MobileMenuItem & { label?: string };
const menuIDs = {
  task: { sheet: 'projects-task-actions-sheet', close: 'projects-task-options-close', group: 'projects-task-actions', option: 'projects-task-option' },
  session: { sheet: 'projects-session-actions-sheet', close: 'projects-session-options-close', group: 'projects-session-actions', option: 'projects-session-option' },
  project: { sheet: 'projects-action-options', close: 'projects-action-options-close', group: 'projects-project-actions', option: 'projects-option' },
};
const groupsFor = (items: readonly ProjectsRowMenuItem[]) => items.reduce<ProjectsRowMenuItem[][]>((gs, item) => {
  const prev = gs.at(-1); if (prev && Boolean(prev[0]?.separated) === Boolean(item.separated)) prev.push(item); else gs.push([item]); return gs;
}, []);

export const rowMenuContentHeight = (items: readonly ProjectsRowMenuItem[]) =>
  (platform.os === 'android' ? androidSheetGrabberHeight : grabberSpace) + headerHeight + headerGap + items.length * rowHeight + Math.max(0, groupsFor(items).length - 1) * sectionGap + inset;

export function ProjectsRowMenu(props: { open: boolean; title: string; titleLeading?: () => JSX.Element; items: readonly ProjectsRowMenuItem[]; contentHeight: number; kind?: keyof typeof menuIDs; onDismiss: () => void; onClose: () => void; onPick: (item: ProjectsRowMenuItem) => void }) {
  const project = () => props.kind === 'project', dark = () => colorScheme() === 'dark', ids = () => menuIDs[props.kind ?? 'task'], groups = computed(() => groupsFor(props.items));
  const detents = () => [contentSheetDetentFraction(props.contentHeight, windowSize().height, safeArea().bottom, platform.os, { max: .72 }), .98];
  return <NativeSheet testID={ids().sheet} open={props.open} detents={detents()} viewportDetents closeOnSwipe accessibilityLabel={props.title} grabberAccessibilityLabel={t('mobile.sessions.sheet.resizeAria')}
    onOpenChange={e => { if (!e.open && props.open) props.onDismiss(); }} onCancel={props.onDismiss} onClose={props.onClose} popupClass="bg-background rounded-t-2xl overflow-hidden" popupStyle={platform.os === 'android' ? undefined : { paddingTop: grabberSpace }}>
    <View class="flex-row items-center justify-between shrink-0" style={{ height: headerHeight, marginBottom: headerGap, paddingHorizontal: 16, gap: 10 }}>
      <View class="flex-1 min-w-0 flex-row items-center" style={{ gap: 8 }}>
        <If when={!!props.titleLeading}>{() => props.titleLeading!()}</If>
        <Text class="flex-1 min-w-0 font-semibold text-foreground" style={{ fontSize: 14, lineHeight: 20, numberOfLines: 1 }}>{props.title}</Text>
      </View>
      <Button testID={ids().close} class="size-9 items-center justify-center rounded-full" style={mobilePressTransition('icon')} activeStyle={mobilePressActiveStyle('icon')} accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.onDismiss}><Icon name="close" size={20} color={token('muted-foreground')} /></Button>
    </View>
    <Scroll class="flex-1" contentClass="flex-col" contentStyle={{ gap: sectionGap, paddingHorizontal: inset, paddingBottom: inset + safeArea().bottom }}>
      <Each of={groups()} key={g => g[0]?.id}>{group => <View class="flex-col rounded-2xl overflow-hidden bg-muted" testID={`${ids().group}-${group()[0]?.separated ? 'separated' : 'standard'}`}>
        <Each of={group()} key={i => i.id}>{(item, idx) => <Button testID={`${ids().option}-${item().id}`} class={`relative flex-row items-center gap-3 px-4 disabled:opacity-50 ${item().destructive && !dark() ? 'bg-background' : ''}`} style={{ height: rowHeight, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} disabled={item().disabled} onPress={() => { Haptics.impact('light'); props.onPick(item()); }}>
          <If when={item().destructive}><View class="absolute inset-0 bg-destructive" style={{ opacity: dark() ? .09 : .07, pointerEvents: 'none' }} /></If>
          <View testID={project() ? `projects-option-icon-${item().icon}` : undefined}><Icon name={item().icon} size={20} color={token(item().destructive ? 'destructive' : 'foreground')} /></View>
          <Text class={item().destructive ? 'flex-1 text-destructive' : 'flex-1 text-foreground'} style={{ fontSize: 14, lineHeight: 24, numberOfLines: 1 }}>{item().label ?? t(item().labelKey)}</Text>
          <If when={!project() && idx() < group().length - 1}><View class="absolute left-0 right-0 bottom-0 bg-foreground" style={{ height: .5, opacity: dark() ? .08 : .06, pointerEvents: 'none' }} /></If>
        </Button>}</Each>
      </View>}</Each>
    </Scroll>
  </NativeSheet>;
}

const renameHeaderHeight = 48, renameInputHeight = 50, renameSmartTitleHeight = 46, renameGap = 12, renameTopInset = 14, renameBottomInset = 20;

export function ProjectsRenameSheet(props: {
  open: boolean;
  title: string;
  value: string;
  pending?: boolean;
  error?: string | null;
  placeholder?: string;
  smartTitleTestID?: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onSmartTitle?: () => void;
  onDismiss: () => void;
  onClose?: () => void;
}) {
  const focused = signal(false), activeAction = signal<'save' | 'smart' | null>(null);
  let inputRef: InputRef | null = null;
  effect(() => {
    if (!props.pending) untracked(() => activeAction.set(null));
  });
  effect(() => {
    if (!props.open) untracked(() => { focused.set(false); activeAction.set(null); });
  });
  const pending = () => props.pending === true;
  const canSave = () => props.value.trim().length > 0 && !pending();
  const palette = () => settingsPalette();
  const android = platform.os === 'android';
  const ios26Glass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const detents = () => {
    const topSpace = android ? androidSheetGrabberHeight : renameTopInset;
    const errorHeight = props.error ? 24 + 6 : 0;
    const smartHeight = props.onSmartTitle ? renameGap + renameSmartTitleHeight : 0;
    const contentHeight = topSpace + renameHeaderHeight + renameGap + renameInputHeight + errorHeight + smartHeight + renameBottomInset;
    return [contentSheetDetentFraction(contentHeight, windowSize().height, safeArea().bottom, platform.os, { min: 0.24, max: 0.65 })];
  };
  const submitSave = () => {
    if (!canSave()) return;
    Haptics.impact('light');
    activeAction.set('save');
    props.onSave();
  };
  const triggerSmartTitle = () => {
    if (pending() || !props.onSmartTitle) return;
    Haptics.impact('light');
    activeAction.set('smart');
    props.onSmartTitle();
  };
  const dismiss = () => {
    if (!pending()) props.onDismiss();
  };
  const clearInput = () => {
    if (pending()) return;
    Haptics.impact('light');
    props.onChange('');
    inputRef?.focus();
  };
  const saveButton = () => <SettingsConfirmButton testID="projects-rename-save" label={t('sessions.sidebar.session.rename.save')} disabled={!canSave()} status={pending() && activeAction() === 'save' ? 'saving' : undefined} active={props.open} onPress={submitSave} />;
  return <NativeSheet
    testID="projects-rename-sheet"
    open={props.open}
    detents={detents()}
    viewportDetents
    closeOnSwipe={!pending()}
    closeOnEscape={!pending()}
    closeOnBackdropPress={!pending()}
    accessibilityLabel={props.title}
    onOpen={() => { if (props.open && !pending()) inputRef?.focus(); }}
    onOpenChange={e => { if (!e.open && !pending()) props.onDismiss(); }}
    onClose={props.onClose}
    popupClass="bg-background rounded-t-3xl overflow-hidden"
    popupStyle={[settingsCanvasStyle(), android ? undefined : { paddingTop: renameTopInset }]}
  >
    <If
      when={platform.desktop === true}
      else={() => (
        <View class="flex-row items-center" style={{ paddingHorizontal: nativeDensity().settings.page.paddingHorizontal, minHeight: renameHeaderHeight }}>
          <Button
            testID="projects-rename-close"
            accessibilityLabel={t('mobile.surface.closeAria')}
            disabled={pending()}
            onPress={dismiss}
            class="size-10 shrink-0 items-center justify-center rounded-full p-0 disabled:opacity-40"
            style={{ ...(ios26Glass ? { glassEffect: 'regular' as const } : { backgroundColor: token('secondary') }), ...mobilePressTransition('icon') }}
            activeStyle={mobilePressActiveStyle('icon')}
          >
            <Icon name="close" size={20} color={palette().label} />
          </Button>
          <Text class="flex-1 min-w-0 text-center font-semibold" style={{ fontSize: 16, lineHeight: 22, color: palette().label, numberOfLines: 1 }}>{props.title}</Text>
          <View class="min-w-10 flex-row justify-end items-center gap-2">{saveButton()}</View>
        </View>
      )}
    >
      <SettingsEditorSheetHeader title={props.title} closeTestID="projects-rename-close" closeDisabled={pending()} onClose={dismiss} actions={saveButton()} />
    </If>
    <View class="flex-col" style={{ paddingHorizontal: nativeDensity().settings.page.paddingHorizontal, paddingTop: renameGap, paddingBottom: renameBottomInset + (android ? safeArea().bottom : 0), gap: renameGap }}>
      <View
        class="flex-row items-center"
        style={{
          minHeight: renameInputHeight,
          paddingLeft: 16,
          paddingRight: 8,
          borderRadius: 16,
          borderWidth: 0.5,
          borderColor: focused() ? palette().insetLine : (android ? palette().androidCardBorder : palette().cardBorder),
          backgroundColor: palette().card,
          ...(android ? {} : { borderCurve: 'continuous' as const }),
        }}
      >
        <Input
          testID="projects-rename-input"
          ref={node => { inputRef = node; }}
          class="flex-1 min-w-0 bg-transparent text-foreground android:placeholder:text-foreground/70"
          style={{
            fontSize: 16,
            lineHeight: 22,
            minHeight: 46,
            paddingVertical: 10,
            paddingHorizontal: 0,
            borderWidth: 0,
            backgroundColor: 'transparent',
            color: palette().label,
            caretColor: palette().label,
          }}
          value={props.value}
          placeholder={props.placeholder ?? t('mobile.sessions.untitled')}
          accessibilityLabel={props.title}
          disabled={pending()}
          autoFocus={props.open}
          returnKeyType="done"
          submitBehavior="submit"
          onFocus={() => focused.set(true)}
          onBlur={() => focused.set(false)}
          onChange={e => props.onChange(e.value)}
          onSubmit={submitSave}
        />
        <If when={props.value.length > 0 && !pending()}>
          <Button
            testID="projects-rename-clear"
            class="size-9 shrink-0 items-center justify-center rounded-full"
            style={mobilePressTransition('icon')}
            activeStyle={mobilePressActiveStyle('icon')}
            accessibilityLabel={t('mobile.sessions.clearSearchAria')}
            onPress={clearInput}
          >
            <View accessible={false} class="size-5 items-center justify-center rounded-full" style={{ backgroundColor: palette().inset }}>
              <Icon name="close" size={12} color={palette().secondaryLabel} />
            </View>
          </Button>
        </If>
      </View>
      <If when={!!props.error}>
        <Text testID="projects-rename-error" class="text-destructive" style={{ fontSize: 12, lineHeight: 16, paddingHorizontal: 4 }}>{props.error}</Text>
      </If>
      <If when={!!props.onSmartTitle}>
        <Button
          testID={props.smartTitleTestID ?? 'projects-rename-smart-title'}
          class="flex-row items-center justify-center disabled:opacity-45"
          style={{
            minHeight: renameSmartTitleHeight,
            paddingHorizontal: 16,
            gap: 8,
            borderRadius: 16,
            backgroundColor: palette().inset,
            ...(android ? {} : { borderCurve: 'continuous' as const }),
            ...mobilePressTransition('row'),
          }}
          activeStyle={mobilePressActiveStyle('row')}
          disabled={pending()}
          onPress={triggerSmartTitle}
        >
          <If when={pending() && activeAction() === 'smart'} else={<Icon name="pencil-ai" size={16} color={palette().label} />}>
            <SettingsSpinner active={props.open} size={16} color={palette().secondaryLabel} />
          </If>
          <Text class="font-medium" style={{ fontSize: 14, lineHeight: 20, color: palette().label, numberOfLines: 1 }}>{t('sessions.sidebar.session.rename.smartTitle')}</Text>
        </Button>
      </If>
    </View>
  </NativeSheet>;
}
