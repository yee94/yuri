import { colorScheme, computed, Image, safeArea, Scroll, Text, token, View, windowSize } from 'nsh';
import { Button } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import type { MobileMenuItem } from '../ui/src/mobile/sessionMenuModel';
import { tasksAllDoneArtwork as artwork } from '../ui/src/lib/tasksAllDoneArtwork';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeSheet } from './native-sheet';

function allDoneArtworkSource() {
  const foreground = token('muted-foreground'), background = token('background');
  const node = (tag: string, properties: Record<string, string | number>) => {
    const attrs = Object.entries(properties).map(([key, value]) =>
      `${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}="${value === 'currentColor' ? foreground : value}"`);
    return `<${tag} ${attrs.join(' ')}/>`;
  };
  return 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${artwork.size}" height="${artwork.size}" viewBox="0 0 ${artwork.size} ${artwork.size}" fill="none" stroke="${foreground}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">`
    + node('circle', artwork.backdrop)
    + `<g transform="${artwork.paperTransform}">` + artwork.paper.map(([tag, properties]) => node(tag, properties)).join('') + '</g>'
    + node('circle', artwork.seal) + node('path', { ...artwork.check, stroke: background })
    + artwork.accents.map(([tag, properties]) => node(tag, properties)).join('') + '</svg>',
  );
}

export function ProjectsTasksEmpty(props: { filtered?: boolean; onNewSession?: () => void; disabled?: boolean }) {
  const id = () => props.filtered ? 'projects-task-filtered-empty' : 'projects-task-all-done';
  return <View testID={id()} class="items-center" style={{ paddingHorizontal: 24, paddingVertical: 64 }}>
    <Image testID={`${id()}-artwork`} accessible={false} src={allDoneArtworkSource()} style={{ width: 112, height: 112 }} />
    <Text class="text-center text-muted-foreground" style={{ marginTop: 12, fontSize: 14, lineHeight: 20 }}>
      {t(props.filtered ? 'mobile.tasks.empty.filtered' : 'mobile.tasks.empty.allDone')}
    </Text>
    <If when={!!props.onNewSession}>
      <Button testID="projects-task-new-session" class="relative flex-row items-center justify-center gap-2 rounded-full overflow-hidden active:bg-accent"
        style={{ marginTop: 20, minHeight: 40, paddingHorizontal: 20 }} accessibilityLabel={t('mobile.projects.menu.newChat')} disabled={props.disabled}
        onPress={() => { if (!props.disabled) props.onNewSession?.(); }}>
        <View class="absolute inset-0 rounded-full bg-foreground" style={{ opacity: .14, pointerEvents: 'none' }} />
        <Icon name="chat-new" size={16} />
        <Text class="text-foreground font-medium" style={{ fontSize: 14, lineHeight: 20 }}>{t('mobile.projects.menu.newChat')}</Text>
      </Button>
    </If>
  </View>;
}

const rowHeight = 56, sectionGap = 20, inset = 12, headerHeight = 36, grabberSpace = 16, headerGap = 4;

export type ProjectsRowMenuItem = MobileMenuItem & { label?: string };
type MenuKind = 'task' | 'session' | 'project';
const menuIDs = {
  task: { sheet: 'projects-task-actions-sheet', close: 'projects-task-options-close', group: 'projects-task-actions', option: 'projects-task-option' },
  session: { sheet: 'projects-session-actions-sheet', close: 'projects-session-options-close', group: 'projects-session-actions', option: 'projects-session-option' },
  project: { sheet: 'projects-action-options', close: 'projects-action-options-close', group: 'projects-project-actions', option: 'projects-option' },
};

function groupsFor(items: readonly ProjectsRowMenuItem[], project: boolean) {
  if (project) return items.length ? [items] : [];
  const groups: ProjectsRowMenuItem[][] = [];
  for (const item of items) {
    const previous = groups.at(-1);
    if (previous && Boolean(previous[0]?.separated) === Boolean(item.separated)) previous.push(item);
    else groups.push([item]);
  }
  return groups;
}

/** Fixed for a single presentation: live permission changes must not reselect its detent. */
export function rowMenuContentHeight(items: readonly ProjectsRowMenuItem[], kind: MenuKind = 'task') {
  return grabberSpace + headerHeight + headerGap + items.length * rowHeight + Math.max(0, groupsFor(items, kind === 'project').length - 1) * sectionGap + inset;
}

export function ProjectsRowMenu(props: {
  open: boolean; title: string; items: readonly ProjectsRowMenuItem[]; contentHeight: number; kind?: MenuKind;
  onDismiss: () => void; onClose: () => void; onPick: (item: ProjectsRowMenuItem) => void;
}) {
  const project = () => props.kind === 'project';
  const dark = () => colorScheme() === 'dark';
  const ids = () => menuIDs[props.kind ?? 'task'];
  const groups = computed(() => groupsFor(props.items, project()));
  const collapsed = () => Math.min(.72, (props.contentHeight + safeArea().bottom) / Math.max(1, windowSize().height));
  const detents = () => [collapsed(), .98];
  return <NativeSheet testID={ids().sheet} open={props.open} detents={detents()} viewportDetents closeOnSwipe
    accessibilityLabel={props.title} grabber grabberClass="w-11 h-1.5 self-center rounded-full bg-muted-foreground/40" grabberAccessibilityLabel={t('mobile.sessions.sheet.resizeAria')}
    onOpenChange={event => { if (!event.open && props.open) props.onDismiss(); }}
    onCancel={props.onDismiss} onClose={props.onClose} popupClass="bg-background rounded-t-2xl overflow-hidden"
    popupStyle={{ paddingTop: grabberSpace }} backdropStyle={{ backgroundColor: 'rgb(0 0 0 / 0.45)' }}>
    <View class="flex-row items-center justify-between shrink-0" style={{ height: headerHeight, marginBottom: headerGap, paddingHorizontal: 16 }}>
      <Text class="flex-1 font-semibold text-foreground" style={{ fontSize: 14, lineHeight: 20, numberOfLines: 1 }}>{props.title}</Text>
      <Button testID={ids().close} class="size-9 items-center justify-center rounded-full active:bg-accent"
        accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.onDismiss}><Icon name="close" size={20} color={token('muted-foreground')} /></Button>
    </View>
    <Scroll class="flex-1" contentClass="flex-col" contentStyle={{ gap: sectionGap, paddingHorizontal: inset, paddingBottom: inset + safeArea().bottom }}>
      <Each of={groups()} key={group => group[0]?.id}>{group =>
        <View class="flex-col rounded-2xl overflow-hidden bg-muted" testID={`${ids().group}-${!project() && group()[0]?.separated ? 'separated' : 'standard'}`}>
          <Each of={group()} key={item => item.id}>{(item, index) =>
            <Button testID={`${ids().option}-${item().id}`} class={`relative flex-row items-center gap-3 px-4 active:bg-accent disabled:opacity-50 ${item().destructive && !dark() ? 'bg-background' : ''}`}
              style={{ height: rowHeight }} disabled={item().disabled} onPress={() => { Haptics.impact('light'); props.onPick(item()); }}>
              <If when={item().destructive}>
                <View class="absolute inset-0 bg-destructive" style={{ opacity: dark() ? .09 : .07, pointerEvents: 'none' }} />
              </If>
              <View testID={project() ? `projects-option-icon-${item().icon}` : undefined}>
                <Icon name={item().icon} size={20} color={token(item().destructive ? 'destructive' : 'foreground')} />
              </View>
              <Text class={item().destructive ? 'flex-1 text-destructive' : 'flex-1 text-foreground'} style={{ fontSize: 14, lineHeight: 24, numberOfLines: 1 }}>{item().label ?? t(item().labelKey)}</Text>
              <If when={project() ? index() > 0 && item().separated : index() < group().length - 1}>
                <View class={`absolute left-0 right-0 bg-foreground ${project() ? 'top-0' : 'bottom-0'}`} style={{ height: .5, opacity: dark() ? .08 : .06, pointerEvents: 'none' }} />
              </If>
            </Button>
          }</Each>
        </View>
      }</Each>
    </Scroll>
  </NativeSheet>;
}
