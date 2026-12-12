import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Image,
  Scroll,
  signal,
  Storage,
  Text,
  untracked,
  View,
  type ViewStyle,
} from 'nsh';
import { Button } from 'nsh/base';
import {
  PART_LABEL_KEYS,
  PIECE_ROLE_KEYS,
  itemTag,
  splitPath,
} from '../ui/src/components/layout/contextWindowLabels';
import {
  type ContextFocus,
  type ContextItem,
  type ContextPart,
  type ContextPartKind,
  type ContextPiece,
  type MapTile,
  contextHealth,
  estimateRequestHeadroom,
  formatCompactTokens,
  layoutContextCells,
  layoutContextMap,
} from '../ui/src/components/layout/contextWindowMap';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import {
  buildContextFreeHatchSvg,
  buildContextGridSvg,
  buildContextLookIconSvg,
  buildContextSparklineSvg,
  buildDesktopContextMessagePagePath,
  buildDesktopContextUsageViewModel,
  computeContextGridMetrics,
  countDesktopContextRawPageItems,
  desktopContextChartColors,
  extractDesktopContextNextCursor,
  formatDesktopContextDateTime,
  formatDesktopContextMoney,
  formatDesktopContextNumber,
  hitTestContextGridCell,
  mergeDesktopContextDescPages,
  partColor,
  type DesktopContextChartColors,
  type DesktopContextMessage,
} from './desktop-context-usage-core';
import {
  cacheDesktopCatalog,
  cachedCatalogProvidersFor,
  extractProviderRows,
} from './desktop-model-catalog';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { type DesktopContextTab, useDesktopWindowActions } from './desktop-state';
import {
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { effectiveLocale, t } from './i18n';
import {
  createMutation,
  createQuery,
  createRuntimeEvent,
  createScopeLane,
} from './kit';
import { record, text, type Row } from './model';
import { query, sessionPath } from './runtime';
import { app, run } from './state';

const MAP_MIN_HEIGHT = 132;
const MAP_MAX_HEIGHT = 232;
const MAP_RATIO = 3.1;
const TILE_GAP = 1.5;
const NARROW_WIDTH = 520;
const MINI_BAR_MIN_WIDTH = 420;
const ROWS_COLLAPSED = 8;
const TEXT_STEP = 20000;
const ITEM_STEP = 100;
const MAX_MESSAGE_PAGES = 25;
const MESSAGE_PAGE_LIMIT = 100;
const FALLBACK_MESSAGE_PAGE_LIMIT = 20;
const LOOK_STORAGE_KEY = 'yuri.contextWindowLook';

type ContextWindowLook = 'map' | 'grid';
type ContextTextTarget = { kind: ContextPartKind; itemId: string | null };

type DesktopContextQueryPayload = {
  session: Row | null;
  messages: DesktopContextMessage[];
  providers: Row[];
  messagesError?: string | null;
};

const CONTEXT_LIVE_EVENTS = [
  'session.updated',
  'session.renamed',
  'session.status',
  'session.idle',
  'session.step.finish',
  'yuri:session-work',
  'message.updated',
  'message.part.updated',
  'reconnected',
] as const;

function percentOf(value: number, whole: number): number {
  return Math.round((value / Math.max(1, whole)) * 100);
}

function isFocusedItem(focus: ContextFocus, kind: ContextPartKind, items: readonly ContextItem[]): boolean {
  return focus?.type === 'item' && focus.kind === kind && items.some(item => item.id === focus.id);
}

function tileDimmed(focus: ContextFocus, tile: MapTile): boolean {
  if (!focus) return false;
  if (focus.type === 'part') return tile.kind !== focus.kind;
  if (focus.type === 'tile') return tile.key !== focus.key;
  return tile.kind === 'free' || !isFocusedItem(focus, tile.kind, tile.items);
}

function tileFocused(focus: ContextFocus, tile: MapTile): boolean {
  if (!focus) return false;
  if (focus.type === 'tile') return tile.key === focus.key;
  if (focus.type === 'part') return tile.kind === focus.kind;
  return tile.kind !== 'free' && isFocusedItem(focus, tile.kind, tile.items);
}

function partDisplayLabel(kind: ContextPartKind): string {
  return t(PART_LABEL_KEYS[kind] as I18nKey);
}

function itemDisplayName(item: ContextItem): string {
  if (item.kind === 'baseline') return partDisplayLabel('system');
  if (item.kind === 'turn') return t('contextSidebar.window.turn', { n: item.name });
  return item.name;
}

function stringifyPieceValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

function ContextItemNameView(props: { item: () => ContextItem; fontSize?: number }) {
  const p = () => desktopPalette();
  const size = () => props.fontSize ?? 12;
  const name = () => itemDisplayName(props.item());
  const isPath = () => props.item().kind === 'file' && name().includes('/');
  const parts = () => splitPath(name());

  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'baseline', gap: 5, overflow: 'hidden' }}>
      <If
        when={isPath()}
        else={
          <Text
            style={{
              fontSize: size(),
              fontWeight: '500',
              color: p().foreground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {name()}
          </Text>
        }
      >
        <Text
          style={{
            fontSize: size(),
            fontWeight: '600',
            color: p().foreground,
            flexShrink: 0,
            numberOfLines: 1,
          }}
        >
          {parts().base}
        </Text>
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: size() - 1,
            color: desktopColorWithAlpha(p().mutedForeground, 0.8),
            numberOfLines: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {parts().dir}
        </Text>
      </If>
    </View>
  );
}

function ContextPieceCard(props: { piece: () => ContextPiece }) {
  const p = () => desktopPalette();
  const copied = signal(false);
  const shown = signal(TEXT_STEP);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  cleanup(() => {
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  const bodyText = computed(() => stringifyPieceValue(props.piece().value));
  const visibleText = () => bodyText().slice(0, shown());
  const remaining = () => Math.max(0, bodyText().length - shown());
  const codeFont = () => nativeChatTextStyle('code').fontFamily;

  const copy = () => {
    const content = bodyText();
    if (!content) return;
    void Clipboard.writeText(content).then(
      () => {
        copied.set(true);
        if (copyTimer !== undefined) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => copied.set(false), 2000);
      },
      () => {},
    );
  };

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: 0.5,
        borderColor: p().divider,
        backgroundColor: desktopColorWithAlpha(p().background, p().dark ? 0.52 : 0.72),
        overflow: 'hidden',
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderBottomWidth: 0.5,
          borderBottomColor: p().divider,
          backgroundColor: desktopGlassInsetFill(),
        }}
      >
        <View
          style={{
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: 4,
            backgroundColor: desktopColorWithAlpha(p().foreground, 0.08),
          }}
        >
          <Text style={{ fontSize: 10, fontWeight: '600', color: p().mutedForeground }}>
            {t(PIECE_ROLE_KEYS[props.piece().role] as I18nKey)}
          </Text>
        </View>
        <If when={Boolean(props.piece().name)}>
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 11,
              fontFamily: codeFont(),
              color: p().foreground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {props.piece().name ?? ''}
          </Text>
        </If>
        <View style={{ flex: props.piece().name ? 0 : 1 }} />
        <If when={bodyText().length > 0}>
          <Button
            accessibilityLabel={copied() ? t('contextSidebar.actions.copied') : t('contextSidebar.actions.copy')}
            style={{
              ...desktopIconButtonStyle('ghost', 'sm'),
              width: 24,
              height: 24,
              borderRadius: 6,
            }}
            hoverStyle={desktopIconButtonHoverStyle('ghost')}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={copy}
          >
            <Icon
              name={copied() ? 'check' : 'file-copy'}
              size={13}
              color={copied() ? p().success : p().mutedForeground}
            />
          </Button>
        </If>
      </View>

      <If
        when={bodyText().length > 0}
        else={
          <View style={{ paddingHorizontal: 10, paddingVertical: 8 }}>
            <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
              {t('contextSidebar.window.text.empty')}
            </Text>
          </View>
        }
      >
        <View style={{ padding: 10, gap: 8 }}>
          <Text
            style={{
              fontSize: 11.5,
              lineHeight: 17,
              fontFamily: codeFont(),
              color: p().foreground,
            }}
          >
            {visibleText()}
          </Text>
          <If when={remaining() > 0}>
            <Button
              style={{
                alignSelf: 'flex-start',
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 0.5,
                borderColor: p().border,
                backgroundColor: desktopGlassInsetFill(),
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => shown.update(current => current + TEXT_STEP)}
            >
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
                {t('contextSidebar.window.text.showMore', { count: formatDesktopContextNumber(remaining(), effectiveLocale()) })}
              </Text>
            </Button>
          </If>
        </View>
      </If>
    </View>
  );
}

function ContextInspectorEntry(props: {
  item: () => ContextItem;
  kind: () => ContextPartKind;
  defaultOpen: boolean;
}) {
  const p = () => desktopPalette();
  const open = signal(props.defaultOpen);
  const tag = () => itemTag(props.item());

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: 0.5,
        borderColor: p().divider,
        backgroundColor: p().card,
        overflow: 'hidden',
      }}
    >
      <Button
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          backgroundColor: 'transparent',
          ...DESKTOP_BTN_TRANSITION,
        }}
        hoverStyle={{ backgroundColor: p().hover }}
        onPress={() => open.update(prev => !prev)}
      >
        <Icon
          name={open() ? 'arrow-down-s' : 'arrow-right-s'}
          size={13}
          color={p().mutedForeground}
        />
        <ContextItemNameView item={props.item} fontSize={12} />
        <If when={props.item().count > 1 && props.item().kind !== 'turn'}>
          <Text style={{ fontSize: 11, color: p().mutedForeground, flexShrink: 0 }}>
            ×{props.item().count}
          </Text>
        </If>
        <If when={Boolean(tag())}>
          <View
            style={{
              paddingHorizontal: 5,
              paddingVertical: 1.5,
              borderRadius: 4,
              backgroundColor: desktopColorWithAlpha(p().foreground, 0.07),
              flexShrink: 0,
            }}
          >
            <Text style={{ fontSize: 10, fontFamily: nativeChatTextStyle('code').fontFamily, color: p().mutedForeground }}>
              {tag()}
            </Text>
          </View>
        </If>
        <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground, flexShrink: 0 }}>
          {formatCompactTokens(props.item().tokens)}
        </Text>
      </Button>

      <If when={open()}>
        <View
          style={{
            paddingHorizontal: 10,
            paddingBottom: 10,
            paddingTop: 2,
            gap: 8,
            borderTopWidth: 0.5,
            borderTopColor: p().divider,
          }}
        >
          <If
            when={props.item().pieces.length > 0}
            else={
              <Text style={{ fontSize: 11.5, color: p().mutedForeground, paddingTop: 6 }}>
                {props.kind() === 'system'
                  ? t('contextSidebar.window.text.baselineUnavailable')
                  : t('contextSidebar.window.text.empty')}
              </Text>
            }
          >
            <View style={{ gap: 8, paddingTop: 6 }}>
              <Each of={props.item().pieces} key={(piece, idx) => `${piece.role}:${piece.name ?? ''}:${idx}`}>
                {pieceAccessor => <ContextPieceCard piece={pieceAccessor} />}
              </Each>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

function DesktopContextTextModal(props: {
  target: () => ContextTextTarget | null;
  parts: () => ContextPart[];
  colors: () => DesktopContextChartColors;
  onClose: () => void;
}) {
  const p = () => desktopPalette();
  const showAllFor = signal<string | null>(null);
  const shown = signal(ITEM_STEP);

  const targetKey = () => {
    const cur = props.target();
    return cur ? `${cur.kind}:${cur.itemId ?? ''}` : null;
  };

  effect(() => {
    targetKey();
    shown.set(ITEM_STEP);
  });

  const part = computed(() => {
    const cur = props.target();
    if (!cur) return null;
    return props.parts().find(entry => entry.kind === cur.kind) ?? null;
  });

  const picked = computed(() => {
    const cur = props.target();
    const curPart = part();
    if (!curPart || !cur?.itemId || showAllFor() === targetKey()) return null;
    return curPart.items.find(item => item.id === cur.itemId) ?? null;
  });

  const items = () => part()?.items ?? [];
  const displayedItems = computed(() => {
    const selected = picked();
    if (selected) return [selected];
    return items().slice(0, shown());
  });

  const title = () => {
    const curPart = part();
    if (!curPart) return '';
    const selected = picked();
    return selected
      ? `${partDisplayLabel(curPart.kind)} · ${itemDisplayName(selected)}`
      : partDisplayLabel(curPart.kind);
  };

  const totalTokens = () => {
    const selected = picked();
    if (selected) return selected.tokens;
    return items().reduce((sum, item) => sum + item.tokens, 0);
  };

  const handleClose = () => {
    showAllFor.set(null);
    shown.set(ITEM_STEP);
    props.onClose();
  };

  return (
    <DesktopModalOverlay
      open={() => props.target() !== null}
      onClose={handleClose}
      testID="desktop-context-text-modal"
      zIndex={90}
      padding={24}
    >
      <View
        style={{
          ...desktopGlassModalStyle(18),
          width: '100%',
          maxWidth: 820,
          maxHeight: '84%',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingHorizontal: 18,
            paddingVertical: 13,
            borderBottomWidth: 0.5,
            borderBottomColor: desktopGlassDividerColor(),
          }}
        >
          <If when={part() !== null}>
            <View
              style={{
                width: 9,
                height: 9,
                borderRadius: 3,
                backgroundColor: part() ? partColor(props.colors(), part()!.kind) : p().primary,
                flexShrink: 0,
              }}
            />
          </If>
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
            {title()}
          </Text>
          <Text style={{ fontSize: 12, color: p().mutedForeground, flexShrink: 0 }}>
            {formatCompactTokens(totalTokens())} {t('contextSidebar.window.tokens')}
          </Text>
          <Button
            accessibilityLabel={t('contextPanel.actions.closePanel')}
            style={{
              ...desktopIconButtonStyle('ghost', 'sm'),
              width: 26,
              height: 26,
              borderRadius: 7,
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopCloseButtonHoverStyle(true)}
            activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
            onPress={handleClose}
          >
            <Icon name="close" size={14} color={p().mutedForeground} />
          </Button>
        </View>

        {/* Body */}
        <Scroll style={{ flex: 1 }}>
          <View style={{ padding: 16, gap: 10 }}>
          <Text style={{ fontSize: 11.5, color: p().mutedForeground, lineHeight: 16 }}>
            {t('contextSidebar.window.text.note')}
          </Text>
          <If when={part() !== null}>
            <Each of={displayedItems()} key={item => `${targetKey() ?? ''}:${item.id}`}>
              {itemAccessor => (
                <ContextInspectorEntry
                  item={itemAccessor}
                  kind={() => part()!.kind}
                  defaultOpen={picked() !== null || items().length === 1}
                />
              )}
            </Each>
          </If>
          <If when={part() !== null && picked() === null && items().length > shown()}>
            <Button
              style={{
                alignSelf: 'flex-start',
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                borderWidth: 0.5,
                borderColor: p().border,
                backgroundColor: desktopGlassInsetFill(),
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => shown.update(current => current + ITEM_STEP)}
            >
              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                {t('contextSidebar.window.text.showMoreItems', { count: items().length - shown() })}
              </Text>
            </Button>
          </If>
          </View>
        </Scroll>

        {/* Footer when viewing a single item out of multiple */}
        <If when={picked() !== null && items().length > 1}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'flex-end',
              paddingHorizontal: 18,
              paddingVertical: 11,
              borderTopWidth: 0.5,
              borderTopColor: desktopGlassDividerColor(),
            }}
          >
            <Button
              style={{
                height: 28,
                paddingHorizontal: 12,
                borderRadius: 7,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => showAllFor.set(targetKey())}
            >
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('contextSidebar.window.text.allOf', {
                  part: part() ? partDisplayLabel(part()!.kind) : '',
                  count: items().length,
                })}
              </Text>
            </Button>
          </View>
        </If>
      </View>
    </DesktopModalOverlay>
  );
}

function DesktopContextWindowCard(props: {
  used: () => number;
  limit: () => number | null;
  parts: () => ContextPart[];
  requestTotals: () => number[];
  cache: () => { read: number; total: number } | null;
  colors: () => DesktopContextChartColors;
  onInspect: (target: ContextTextTarget) => void;
}) {
  const p = () => desktopPalette();
  const vizWidth = signal(0);
  const sparkWidth = signal(240);
  const focus = signal<ContextFocus>(null);
  const filterTab = signal<'all' | ContextPartKind>('all');
  const expandedRows = signal(false);
  const look = signal<ContextWindowLook>('map');

  // Hydrate persisted map/grid preference.
  let lookHydrated = false;
  effect(() => {
    if (lookHydrated) return;
    lookHydrated = true;
    void Storage.getItem(LOOK_STORAGE_KEY).then(
      raw => {
        if (raw === 'grid' || raw === 'map') look.set(raw);
      },
      () => {},
    );
  });

  const setLook = (next: ContextWindowLook) => {
    focus.set(null);
    look.set(next);
    void Storage.setItem(LOOK_STORAGE_KEY, next).catch(() => {});
  };

  const colors = () => props.colors();

  const narrow = () => vizWidth() > 0 && vizWidth() <= NARROW_WIDTH;
  const showMiniBar = () => vizWidth() === 0 || vizWidth() >= MINI_BAR_MIN_WIDTH;
  const mapHeight = () => {
    const w = vizWidth();
    if (w <= 0) return 172;
    const ratio = narrow() ? 2 : MAP_RATIO;
    return Math.round(Math.max(MAP_MIN_HEIGHT, Math.min(MAP_MAX_HEIGHT, w / ratio)));
  };

  const tiles = computed(() => {
    const w = vizWidth();
    if (w <= 0 || props.used() <= 0) return [];
    return layoutContextMap(props.parts(), props.used(), props.limit(), w, mapHeight());
  });

  const cells = computed(() => {
    if (props.used() <= 0) return [];
    return layoutContextCells(props.parts(), props.used(), props.limit());
  });

  const gridMetrics = computed(() => computeContextGridMetrics(vizWidth() || 460, narrow()));
  const gridSvgUri = computed(() =>
    buildContextGridSvg(cells(), props.parts(), focus(), colors(), gridMetrics()),
  );

  const sparkSvgUri = computed(() => {
    const series = props.requestTotals();
    if (series.length <= 1) return '';
    const c = colors();
    return buildContextSparklineSvg(
      series,
      props.limit(),
      {
        line: c.primary,
        area: c.primaryFill,
        limitLine: c.limitLine,
        dotStroke: c.dotStroke,
      },
      Math.max(80, sparkWidth()),
      34,
    );
  });

  const freeTokens = () => {
    const lim = props.limit();
    return lim && lim > props.used() ? lim - props.used() : 0;
  };
  const fill = () => {
    const lim = props.limit();
    return lim && lim > 0 ? props.used() / lim : 0;
  };
  const health = () => (props.limit() ? contextHealth(fill()) : null);
  const headroom = () => {
    const free = freeTokens();
    return free > 0 ? estimateRequestHeadroom(props.requestTotals(), free) : null;
  };

  const healthToneColor = () => {
    const h = health();
    if (h === 'bad') return p().error;
    if (h === 'warn') return p().warning;
    return p().success;
  };

  const usedSubline = () => {
    const lim = props.limit();
    if (!lim) return t('contextSidebar.window.limitUnknown');
    const hr = headroom();
    const segments = [
      t('contextSidebar.context.percentUsed', { percent: Math.round(fill() * 100) }),
      hr === null
        ? null
        : hr >= 999
          ? t('contextSidebar.window.headroomPlenty')
          : hr > 1
            ? t('contextSidebar.window.headroom', { count: hr })
            : null,
    ].filter((s): s is string => Boolean(s));
    return segments.join(' · ');
  };

  const legend = computed(() => {
    const lim = props.limit();
    const free = lim ? Math.max(0, lim - props.used()) : 0;
    const entries: Array<{ kind: ContextPartKind | 'free'; label: string; tokens: number }> =
      props.parts()
        .filter(part => part.tokens > 0)
        .map(part => ({
          kind: part.kind,
          label: partDisplayLabel(part.kind),
          tokens: part.tokens,
        }));
    if (free > 0) {
      entries.push({ kind: 'free', label: t('contextSidebar.window.freeSpace'), tokens: free });
    }
    return entries;
  });

  const filterTabs = computed(() => [
    { id: 'all' as const, label: t('contextSidebar.window.tab.all') },
    ...props.parts()
      .filter(part => part.items.length > 0)
      .map(part => ({ id: part.kind, label: partDisplayLabel(part.kind) })),
  ]);

  const activeFilterTab = () => {
    const cur = filterTab();
    return filterTabs().some(entry => entry.id === cur) ? cur : 'all';
  };

  const rows = computed(() => {
    const active = activeFilterTab();
    const out: Array<{ item: ContextItem; kind: ContextPartKind }> = [];
    for (const part of props.parts()) {
      if (active !== 'all' && part.kind !== active) continue;
      for (const item of part.items) {
        out.push({ item, kind: part.kind });
      }
    }
    out.sort((a, b) => b.item.tokens - a.item.tokens);
    return out;
  });

  const visibleRows = computed(() => (expandedRows() ? rows() : rows().slice(0, ROWS_COLLAPSED)));
  const mostTokens = () => rows()[0]?.item.tokens || 1;

  const tileLabel = (tile: MapTile): string => {
    if (tile.kind === 'free') return t('contextSidebar.window.freeSpace');
    if (!tile.item) {
      return tile.key !== tile.kind
        ? t('contextSidebar.window.more', { count: tile.items.length })
        : partDisplayLabel(tile.kind);
    }
    const { item } = tile;
    const name = item.kind === 'file' ? splitPath(item.name).base : itemDisplayName(item);
    return item.count > 1 && item.kind !== 'turn' ? `${name} ×${item.count}` : name;
  };

  const tileSubValue = (tile: MapTile): string => {
    if (tile.kind === 'free') {
      return `${formatCompactTokens(tile.tokens)} · ${percentOf(tile.tokens, Math.max(props.limit() ?? 0, props.used()))}%`;
    }
    if (!tile.item && tile.key === tile.kind) return formatCompactTokens(tile.tokens);
    return `${formatCompactTokens(tile.tokens)} · ${partDisplayLabel(tile.kind)}`;
  };

  const handleGridPointer = (x: number, y: number, openModal: boolean) => {
    const hit = hitTestContextGridCell(x, y, gridMetrics(), cells());
    if (!hit) {
      if (!openModal) focus.set(null);
      return;
    }
    const cell = hit.cell;
    if (!cell) {
      if (!openModal) focus.set({ type: 'part', kind: 'free' });
      return;
    }
    const item = props.parts().find(part => part.kind === cell.kind)?.items[cell.item] ?? null;
    if (openModal) {
      props.onInspect({ kind: cell.kind, itemId: item?.id ?? null });
    } else {
      focus.set(item ? { type: 'item', kind: cell.kind, id: item.id } : { type: 'part', kind: cell.kind });
    }
  };

  const mapIconSvg = computed(() =>
    buildContextLookIconSvg('map', look() === 'map' ? p().foreground : desktopColorWithAlpha(p().mutedForeground, 0.72)),
  );
  const gridIconSvg = computed(() =>
    buildContextLookIconSvg('grid', look() === 'grid' ? p().foreground : desktopColorWithAlpha(p().mutedForeground, 0.72)),
  );

  return (
    <View
      testID="desktop-context-window-card"
      style={{
        borderRadius: 12,
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: 13,
        backgroundColor: p().card,
        borderWidth: 0.5,
        borderColor: p().border,
        gap: 14,
      }}
    >
      {/* Card title */}
      <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
        {t('contextSidebar.window.title')}
      </Text>

      {/* Top 2-column stats: Used + Prompt Cache */}
      <View
        style={{
          flexDirection: narrow() ? 'column' : 'row',
          gap: narrow() ? 16 : 24,
        }}
      >
        {/* Used tokens stat */}
        <View style={{ flex: narrow() ? undefined : 1.35, minWidth: 0, gap: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: '600',
                letterSpacing: 0.4,
                color: p().mutedForeground,
              }}
            >
              {t('contextSidebar.window.used').toUpperCase()}
            </Text>
            <If when={health() !== null}>
              <View
                style={{
                  paddingHorizontal: 7,
                  height: 17,
                  borderRadius: 9,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: desktopColorWithAlpha(healthToneColor(), 0.14),
                }}
              >
                <Text style={{ fontSize: 10, fontWeight: '600', color: healthToneColor() }}>
                  {health() ? t(`contextSidebar.window.health.${health()!}` as I18nKey) : ''}
                </Text>
              </View>
            </If>
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
            <Text
              style={{
                fontSize: 28,
                lineHeight: 31,
                fontWeight: '600',
                letterSpacing: -0.6,
                color: p().foreground,
              }}
            >
              {formatCompactTokens(props.used())}
            </Text>
            <Text style={{ fontSize: 13, color: p().mutedForeground }}>
              {props.limit()
                ? `/ ${formatCompactTokens(props.limit()!)} ${t('contextSidebar.window.tokens')}`
                : t('contextSidebar.window.tokens')}
            </Text>
          </View>

          <Text
            style={{
              fontSize: 11,
              color: p().mutedForeground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {usedSubline()}
          </Text>
        </View>

        {/* Prompt cache stat */}
        <If when={props.cache() !== null}>
          <View style={{ flex: narrow() ? undefined : 1, minWidth: 0, gap: 4 }}>
            <Text
              style={{
                fontSize: 10.5,
                fontWeight: '600',
                letterSpacing: 0.4,
                color: p().mutedForeground,
              }}
            >
              {t('contextSidebar.window.cache.title').toUpperCase()}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
              <Text
                style={{
                  fontSize: 28,
                  lineHeight: 31,
                  fontWeight: '600',
                  letterSpacing: -0.6,
                  color: p().foreground,
                }}
              >
                {percentOf(props.cache()!.read, props.cache()!.total)}%
              </Text>
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                {t('contextSidebar.window.cache.hit')}
              </Text>
            </View>
            <View
              style={{
                height: 6,
                borderRadius: 3,
                backgroundColor: colors().free,
                overflow: 'hidden',
                marginVertical: 2,
              }}
            >
              <View
                style={{
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: p().success,
                  width: `${Math.min(100, Math.round((props.cache()!.read / Math.max(1, props.cache()!.total)) * 100))}%`,
                }}
              />
            </View>
            <Text
              style={{
                fontSize: 11,
                color: p().mutedForeground,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {t('contextSidebar.window.cache.detail', {
                cached: formatCompactTokens(props.cache()!.read),
                fresh: formatCompactTokens(Math.max(0, props.cache()!.total - props.cache()!.read)),
              })}
            </Text>
          </View>
        </If>
      </View>

      {/* Treemap / Grid Visualization */}
      <View
        style={{ width: '100%' }}
        onLayout={event => {
          const nextW = Math.round(event.bounds.size.width);
          if (nextW > 0 && Math.abs(nextW - untracked(vizWidth)) >= 2) {
            vizWidth.set(nextW);
          }
        }}
      >
        <If
          when={look() === 'map'}
          else={
            <View
              style={{
                width: '100%',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <View
                testID="desktop-context-grid-view"
                style={{
                  width: gridMetrics().totalWidth,
                  height: gridMetrics().totalHeight,
                }}
                onMouseMove={event => handleGridPointer(event.position.x, event.position.y, false)}
                onMouseLeave={() => focus.set(null)}
                onPress={event => handleGridPointer(event.position.x, event.position.y, true)}
              >
                <Image
                  src={gridSvgUri()}
                  fadeDuration={0}
                  style={{
                    width: gridMetrics().totalWidth,
                    height: gridMetrics().totalHeight,
                  }}
                />
              </View>
            </View>
          }
        >
          <View
            testID="desktop-context-map-view"
            style={{
              position: 'relative',
              width: '100%',
              height: mapHeight(),
            }}
            onMouseLeave={() => focus.set(null)}
          >
            <Each of={tiles()} key={tile => tile.key}>
              {tileAccessor => {
                const tile = () => tileAccessor();
                const isFree = () => tile().kind === 'free';
                const bare = () => tile().w < 54 || tile().h < 30;
                const low = () => !bare() && tile().h < 46;
                const dimmed = () => tileDimmed(focus(), tile());
                const active = () => tileFocused(focus(), tile());
                const kColor = () => partColor(colors(), tile().kind);

                const tileStyle = (): ViewStyle => {
                  const base: ViewStyle = {
                    position: 'absolute',
                    left: tile().x + TILE_GAP,
                    top: tile().y + TILE_GAP,
                    width: Math.max(0, tile().w - TILE_GAP * 2),
                    height: Math.max(0, tile().h - TILE_GAP * 2),
                    borderRadius: 7,
                    overflow: 'hidden',
                    paddingHorizontal: bare() ? 0 : 9,
                    paddingVertical: bare() ? 0 : low() ? 5 : 7,
                    gap: 1,
                    opacity: dimmed() ? 0.32 : 1,
                    ...DESKTOP_BTN_TRANSITION,
                  };
                  if (isFree()) {
                    return {
                      ...base,
                      backgroundColor: colors().free,
                      borderWidth: 1,
                      borderColor: colors().freeBorder,
                    };
                  }
                  return {
                    ...base,
                    backgroundColor: desktopColorWithAlpha(kColor(), active() ? 0.22 : 0.13),
                    borderWidth: 1,
                    borderColor: desktopColorWithAlpha(kColor(), active() ? 0.54 : 0.28),
                  };
                };

                const nameColor = () =>
                  isFree() ? p().mutedForeground : kColor();
                const valColor = () =>
                  isFree()
                    ? desktopColorWithAlpha(p().mutedForeground, 0.78)
                    : desktopColorWithAlpha(p().foreground, 0.72);

                const content = (
                  <>
                    <If when={isFree()}>
                      <Image
                        src={buildContextFreeHatchSvg(
                          colors().freeHatch,
                          Math.max(1, tile().w - TILE_GAP * 2),
                          Math.max(1, tile().h - TILE_GAP * 2),
                        )}
                        fadeDuration={0}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: Math.max(0, tile().w - TILE_GAP * 2),
                          height: Math.max(0, tile().h - TILE_GAP * 2),
                        }}
                      />
                    </If>
                    <If when={!bare()}>
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontWeight: isFree() ? '500' : '600',
                          lineHeight: 14,
                          color: nameColor(),
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {tileLabel(tile())}
                      </Text>
                    </If>
                    <If when={!bare() && !low()}>
                      <Text
                        style={{
                          fontSize: 10.5,
                          lineHeight: 13,
                          color: valColor(),
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {tileSubValue(tile())}
                      </Text>
                    </If>
                  </>
                );

                return (
                  <If
                    when={isFree()}
                    else={
                      <Button
                        style={tileStyle()}
                        onMouseEnter={() => focus.set({ type: 'tile', key: tile().key })}
                        onPress={() => {
                          const cur = tile();
                          if (cur.kind !== 'free') {
                            props.onInspect({ kind: cur.kind, itemId: cur.item?.id ?? null });
                          }
                        }}
                      >
                        {content}
                      </Button>
                    }
                  >
                    <View
                      style={tileStyle()}
                      onMouseEnter={() => focus.set({ type: 'tile', key: tile().key })}
                    >
                      {content}
                    </View>
                  </If>
                );
              }}
            </Each>
          </View>
        </If>
      </View>

      {/* Legend + Map/Grid look toggle */}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <Each of={legend()} key={entry => entry.kind}>
          {entryAccessor => {
            const entry = () => entryAccessor();
            const isFree = () => entry().kind === 'free';
            const dotStyle = (): ViewStyle => ({
              width: 8,
              height: 8,
              borderRadius: 2.5,
              backgroundColor: partColor(colors(), entry().kind),
              ...(isFree()
                ? { borderWidth: 1, borderColor: colors().freeBorder }
                : {}),
              flexShrink: 0,
            });
            const rowContent = (
              <>
                <View style={dotStyle()} />
                <Text style={{ fontSize: 11.5, color: desktopColorWithAlpha(p().foreground, 0.86) }}>
                  {entry().label}
                </Text>
                <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                  {formatCompactTokens(entry().tokens)}
                </Text>
              </>
            );
            return (
              <If
                when={isFree()}
                else={
                  <Button
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      paddingHorizontal: 5,
                      paddingVertical: 2.5,
                      borderRadius: 5,
                      backgroundColor: 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    onMouseEnter={() => {
                      const k = entry().kind;
                      if (k !== 'free') focus.set({ type: 'part', kind: k });
                    }}
                    onMouseLeave={() => focus.set(null)}
                    onPress={() => {
                      const k = entry().kind;
                      if (k !== 'free') props.onInspect({ kind: k, itemId: null });
                    }}
                  >
                    {rowContent}
                  </Button>
                }
              >
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    paddingHorizontal: 5,
                    paddingVertical: 2.5,
                    borderRadius: 5,
                  }}
                  onMouseEnter={() => focus.set({ type: 'part', kind: 'free' })}
                  onMouseLeave={() => focus.set(null)}
                >
                  {rowContent}
                </View>
              </If>
            );
          }}
        </Each>

        {/* Map / Grid switcher */}
        <View
          style={{
            marginLeft: 'auto',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
            padding: 2,
            borderRadius: 7,
            backgroundColor: desktopColorWithAlpha(p().foreground, 0.06),
          }}
        >
          {(
            [
              ['map', 'contextSidebar.window.look.map', mapIconSvg],
              ['grid', 'contextSidebar.window.look.grid', gridIconSvg],
            ] as const
          ).map(([id, labelKey, iconSvg]) => (
            <Button
              testID={`desktop-context-look-${id}`}
              accessibilityLabel={t(labelKey)}
              style={{
                width: 26,
                height: 21,
                borderRadius: 5,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: look() === id ? p().elevated : 'transparent',
                ...(look() === id
                  ? {
                      borderWidth: 0.5,
                      borderColor: p().border,
                    }
                  : {}),
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={look() === id ? undefined : { backgroundColor: p().hover }}
              onPress={() => setLook(id)}
            >
              <Image src={iconSvg()} fadeDuration={0} style={{ width: 13, height: 13 }} />
            </Button>
          ))}
        </View>
      </View>

      {/* Contents Breakdown List */}
      <View
        style={{
          borderTopWidth: 0.5,
          borderTopColor: p().divider,
          paddingTop: 12,
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <Text
            style={{
              fontSize: 10.5,
              fontWeight: '600',
              letterSpacing: 0.4,
              color: p().mutedForeground,
            }}
          >
            {t('contextSidebar.window.contents').toUpperCase()}
          </Text>

          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 3 }}>
            <Each of={filterTabs()} key={entry => entry.id}>
              {entryAccessor => {
                const entry = () => entryAccessor();
                const selected = () => activeFilterTab() === entry().id;
                return (
                  <Button
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                      borderRadius: 6,
                      backgroundColor: selected()
                        ? desktopColorWithAlpha(p().foreground, p().dark ? 0.12 : 0.08)
                        : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={selected() ? undefined : { backgroundColor: p().hover }}
                    onPress={() => {
                      filterTab.set(entry().id);
                      expandedRows.set(false);
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: selected() ? '600' : '500',
                        color: selected() ? p().foreground : p().mutedForeground,
                      }}
                    >
                      {entry().label}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>

        <View style={{ gap: 2 }}>
          <Each of={visibleRows()} key={entry => entry.item.id}>
            {rowAccessor => {
              const entry = () => rowAccessor();
              const item = () => entry().item;
              const kind = () => entry().kind;
              const tag = () => itemTag(item());
              const isHighlighted = () => {
                const cur = focus();
                return cur?.type === 'item' && cur.id === item().id;
              };
              const barPct = () => Math.max(2, (item().tokens / mostTokens()) * 100);

              return (
                <Button
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    paddingHorizontal: 7,
                    paddingVertical: 5,
                    borderRadius: 6,
                    backgroundColor: isHighlighted() ? p().hover : 'transparent',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  onMouseEnter={() => focus.set({ type: 'item', kind: kind(), id: item().id })}
                  onMouseLeave={() => focus.set(null)}
                  onPress={() => props.onInspect({ kind: kind(), itemId: item().id })}
                >
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 2.5,
                      backgroundColor: partColor(colors(), kind()),
                      flexShrink: 0,
                    }}
                  />
                  <ContextItemNameView item={item} fontSize={12} />
                  <If when={item().count > 1 && item().kind !== 'turn'}>
                    <Text style={{ fontSize: 11, color: p().mutedForeground, flexShrink: 0 }}>
                      ×{item().count}
                    </Text>
                  </If>
                  <If when={Boolean(tag())}>
                    <View
                      style={{
                        paddingHorizontal: 5,
                        paddingVertical: 1,
                        borderRadius: 4,
                        backgroundColor: desktopColorWithAlpha(p().foreground, 0.06),
                        flexShrink: 0,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 10,
                          fontFamily: nativeChatTextStyle('code').fontFamily,
                          color: p().mutedForeground,
                        }}
                      >
                        {tag()}
                      </Text>
                    </View>
                  </If>
                  <If when={showMiniBar()}>
                    <View
                      style={{
                        width: 60,
                        height: 4,
                        borderRadius: 2,
                        backgroundColor: colors().free,
                        overflow: 'hidden',
                        flexShrink: 0,
                      }}
                    >
                      <View
                        style={{
                          height: 4,
                          borderRadius: 2,
                          backgroundColor: partColor(colors(), kind()),
                          width: `${Math.round(barPct())}%`,
                        }}
                      />
                    </View>
                  </If>
                  <Text
                    style={{
                      minWidth: 44,
                      textAlign: 'right',
                      fontSize: 11.5,
                      fontWeight: '500',
                      color: p().mutedForeground,
                      flexShrink: 0,
                    }}
                  >
                    {formatCompactTokens(item().tokens)}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        <If when={rows().length > ROWS_COLLAPSED}>
          <Button
            style={{
              alignSelf: 'flex-start',
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: 'transparent',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            onPress={() => expandedRows.update(prev => !prev)}
          >
            <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground }}>
              {expandedRows()
                ? t('contextSidebar.window.showFewer')
                : t('contextSidebar.window.showAll', { count: rows().length })}
            </Text>
          </Button>
        </If>
      </View>

      {/* Session growth sparkline */}
      <If when={props.requestTotals().length > 1}>
        <View
          style={{
            borderTopWidth: 0.5,
            borderTopColor: p().divider,
            paddingTop: 10,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <Text
            style={{
              fontSize: 10.5,
              fontWeight: '600',
              letterSpacing: 0.4,
              color: p().mutedForeground,
              flexShrink: 0,
            }}
          >
            {t('contextSidebar.window.session').toUpperCase()}
          </Text>
          <View
            style={{ flex: 1, minWidth: 80, height: 34 }}
            onLayout={event => {
              const nextW = Math.round(event.bounds.size.width);
              if (nextW > 0 && Math.abs(nextW - untracked(sparkWidth)) >= 2) {
                sparkWidth.set(nextW);
              }
            }}
          >
            <Image
              src={sparkSvgUri()}
              fadeDuration={0}
              style={{ width: Math.max(80, sparkWidth()), height: 34 }}
            />
          </View>
          <Text style={{ fontSize: 11, color: p().mutedForeground, flexShrink: 0 }}>
            {props.requestTotals().length === 1
              ? t('contextSidebar.window.requests.one')
              : t('contextSidebar.window.requests.other', { count: props.requestTotals().length })}
          </Text>
        </View>
      </If>

      {/* Estimate note */}
      <Text style={{ fontSize: 10.5, color: desktopColorWithAlpha(p().mutedForeground, 0.72), lineHeight: 15 }}>
        {t('contextSidebar.window.estimateNote')}
      </Text>
    </View>
  );
}

export function DesktopContextUsagePane(props: {
  tab: Extract<DesktopContextTab, { kind: 'context' }>;
  active?: () => boolean;
}) {
  const { desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const lane = createScopeLane({ requireLifecycleActive: false });
  const isActive = () => (props.active ? props.active() : true);
  const syncRev = () => desktopState.sessionSyncRevision()[props.tab.sessionId] ?? 0;

  const contextQuery = createQuery<DesktopContextQueryPayload>({
    lane,
    key: () =>
      props.tab.sessionId
        ? ['desktop-context-usage', props.tab.directory, props.tab.sessionId, syncRev()]
        : null,
    keepPreviousData: true,
    staleTime: 0,
    queryFn: async ({ request }) => {
      const sessionId = props.tab.sessionId;
      const dir = props.tab.directory;
      const dirQuery = dir ? `?${query(dir)}` : '';
      const conn = untracked(app.connection);
      const scopeKey = conn ? `${conn.id}:${conn.authorizationID ?? ''}` : '';

      const fetchSession = async (): Promise<Row | null> => {
        try {
          const raw = record(await request(`/api/session/${encodeURIComponent(sessionId)}${dirQuery}`));
          return record(raw.data ?? raw);
        } catch {
          return null;
        }
      };

      const fetchAllMessages = async (): Promise<{ messages: DesktopContextMessage[]; error: string | null }> => {
        const pages: unknown[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | null = null;
        let pageLimit = MESSAGE_PAGE_LIMIT;
        let pageError: string | null = null;

        for (let pageIndex = 0; pageIndex < MAX_MESSAGE_PAGES; pageIndex += 1) {
          let payload: unknown;
          try {
            payload = await request(
              buildDesktopContextMessagePagePath(sessionId, dir, { limit: pageLimit, cursor }),
            );
          } catch (firstErr) {
            if (pageIndex === 0 && pageLimit !== FALLBACK_MESSAGE_PAGE_LIMIT) {
              pageLimit = FALLBACK_MESSAGE_PAGE_LIMIT;
              try {
                payload = await request(
                  buildDesktopContextMessagePagePath(sessionId, dir, { limit: pageLimit, cursor: null }),
                );
              } catch (fallbackErr) {
                pageError = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
                break;
              }
            } else {
              if (pageIndex === 0) {
                pageError = firstErr instanceof Error ? firstErr.message : String(firstErr);
              }
              break;
            }
          }

          pages.push(payload);
          const rawCount = countDesktopContextRawPageItems(payload);
          const nextCursor = extractDesktopContextNextCursor(payload);
          if (rawCount === 0 || rawCount < pageLimit || !nextCursor || seenCursors.has(nextCursor)) {
            break;
          }
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        }

        return {
          messages: mergeDesktopContextDescPages(sessionId, pages),
          error: pageError,
        };
      };

      const fetchProviders = async (): Promise<Row[]> => {
        const cached = cachedCatalogProvidersFor(scopeKey, dir);
        if (cached && cached.length > 0) return cached;
        try {
          const raw = await request(`/api/config/catalog/providers${dirQuery}`);
          const rows = extractProviderRows(raw);
          if (rows.length > 0) {
            cacheDesktopCatalog(scopeKey, dir, raw);
          }
          return rows;
        } catch {
          return [];
        }
      };

      const [session, messageResult, providers] = await Promise.all([
        fetchSession(),
        fetchAllMessages(),
        fetchProviders(),
      ]);
      if (!session && messageResult.messages.length === 0 && messageResult.error) {
        throw new Error(messageResult.error);
      }
      return {
        session,
        messages: messageResult.messages,
        providers,
        messagesError: messageResult.error,
      };
    },
  });

  createRuntimeEvent(
    {
      events: [...CONTEXT_LIVE_EVENTS],
      debounceMs: 500,
      active: () => Boolean(props.tab.sessionId) && isActive(),
    },
    events => {
      const sid = props.tab.sessionId;
      const relevant = events.some(event => {
        if (event.type === 'reconnected') return true;
        const body = record(event.body);
        const info = record(body.info);
        const eventSid = text(body.sessionID ?? info.sessionID ?? body.id);
        return !eventSid || eventSid === sid;
      });
      if (relevant) {
        void contextQuery.refetch(true);
      }
    },
  );

  const compactMutation = createMutation<void, void>({
    lane,
    mutationFn: async (_input, { request }) => {
      if (!props.tab.sessionId) return;
      await run(async () => {
        await request(`${sessionPath(props.tab.sessionId, 'compact')}?${query(props.tab.directory)}`, 'POST', {
          delivery: 'queue',
        });
      });
    },
    onSuccess: () => {
      void contextQuery.refetch(true);
    },
  });

  const payload = () => contextQuery.data() ?? null;
  const loading = () => contextQuery.isFetching();
  const error = () => contextQuery.error() || payload()?.messagesError || '';
  const compacting = () => compactMutation.isPending();
  const showAssistantTps = () => nativeAppearance.current()?.showAssistantTps === true;
  const timeFormatPref = () => nativeAppearance.current()?.timeFormatPreference ?? 'auto';

  const viewModel = computed(() => {
    const data = payload();
    return buildDesktopContextUsageViewModel({
      session: data?.session ?? null,
      messages: data?.messages ?? [],
      providers: data?.providers ?? [],
      showAssistantTps: showAssistantTps(),
      untitledLabel: t('contextSidebar.session.untitled'),
    });
  });

  const textTarget = signal<ContextTextTarget | null>(null);
  const colors = computed(() => desktopContextChartColors(p().dark, p().primary, p().card));

  const createdLabel = () =>
    formatDesktopContextDateTime(viewModel().createdAt, effectiveLocale(), timeFormatPref());

  const providerModelLine = () => {
    const pm = viewModel().providerModel;
    return `${pm.providerName} / ${pm.modelName}`;
  };

  const sessionHeading = () =>
    payload() ? viewModel().sessionTitle : (props.tab.title || viewModel().sessionTitle);

  return (
    <View style={{ flex: 1, position: 'relative' }}>
    <Scroll testID="desktop-context-usage-pane" style={{ flex: 1 }}>
      <View
        style={{
          width: '100%',
          maxWidth: 832,
          alignSelf: 'center',
          paddingHorizontal: 20,
          paddingVertical: 20,
          gap: 16,
        }}
      >
        {/* Session Header */}
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <Text
              style={{
                fontSize: 16,
                fontWeight: '600',
                color: p().foreground,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {sessionHeading()}
            </Text>
            <If when={payload() !== null}>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                <Text
                  style={{
                    fontSize: 12,
                    color: desktopColorWithAlpha(p().mutedForeground, 0.85),
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {providerModelLine()}
                </Text>
                <If when={Boolean(createdLabel())}>
                  <Text style={{ fontSize: 12, color: desktopColorWithAlpha(p().mutedForeground, 0.65) }}>
                    ·
                  </Text>
                  <Text style={{ fontSize: 12, color: desktopColorWithAlpha(p().mutedForeground, 0.85) }}>
                    {createdLabel() ?? ''}
                  </Text>
                </If>
              </View>
            </If>
          </View>

          <Button
            testID="desktop-context-refresh-button"
            accessibilityLabel={t('filesView.tree.actions.refreshTitle')}
            style={{
              ...desktopIconButtonStyle('ghost', 'sm'),
              ...desktopSpringTransition(),
            }}
            hoverStyle={desktopIconSpringHoverStyle()}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={() => {
              void contextQuery.refetch(true);
            }}
          >
            <DesktopSpinner name="refresh" size={13} color={p().mutedForeground} spinning={loading()} />
          </Button>
        </View>

        {/* Error state */}
        <If when={Boolean(error())}>
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 0.5,
              borderColor: desktopColorWithAlpha(p().error, 0.35),
              backgroundColor: desktopColorWithAlpha(p().error, 0.08),
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <Text style={{ flex: 1, fontSize: 12, color: p().error }}>
              {error() || t('native.feedback.operation')}
            </Text>
            <Button
              style={{
                height: 26,
                paddingHorizontal: 10,
                borderRadius: 6,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                void contextQuery.refetch(true);
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                {t('chat.questionDelegate.retry')}
              </Text>
            </Button>
          </View>
        </If>

        {/* Initial loading state */}
        <If when={loading() && payload() === null}>
          <View
            style={{
              paddingVertical: 28,
              alignItems: 'center',
              justifyContent: 'center',
              flexDirection: 'row',
              gap: 8,
            }}
          >
            <DesktopSpinner size={14} color={p().mutedForeground} />
            <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
              {t('common.loading')}
            </Text>
          </View>
        </If>

        {/* Context Window Card (treemap / grid / cache / contents / sparkline) */}
        <If when={viewModel().window.used > 0}>
          <DesktopContextWindowCard
            used={() => viewModel().window.used}
            limit={() => viewModel().contextLimit}
            parts={() => viewModel().window.parts}
            requestTotals={() => viewModel().window.requestTotals}
            cache={() => viewModel().window.cache}
            colors={colors}
            onInspect={target => textTarget.set(target)}
          />
        </If>

        {/* Stat Grid (Messages / User / Assistant + Cost / Session TPS) */}
        <If when={payload() !== null}>
          <View style={{ gap: 8 }}>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {(
                [
                  [t('contextSidebar.stats.messages'), () => formatDesktopContextNumber(viewModel().messagesCount, effectiveLocale())],
                  [t('contextSidebar.stats.user'), () => formatDesktopContextNumber(viewModel().userMessagesCount, effectiveLocale())],
                  [t('contextSidebar.stats.assistant'), () => formatDesktopContextNumber(viewModel().assistantMessagesCount, effectiveLocale())],
                ] as const
              ).map(([label, readVal]) => (
                <View
                  style={{
                    flex: 1,
                    minWidth: 0,
                    borderRadius: 10,
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    backgroundColor: p().card,
                    borderWidth: 0.5,
                    borderColor: p().divider,
                    gap: 3,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      color: desktopColorWithAlpha(p().mutedForeground, 0.8),
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {label}
                  </Text>
                  <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
                    {readVal()}
                  </Text>
                </View>
              ))}
            </View>

            <View style={{ flexDirection: 'row', gap: 8 }}>
              <View
                style={{
                  flex: 1,
                  minWidth: 0,
                  borderRadius: 10,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  backgroundColor: p().card,
                  borderWidth: 0.5,
                  borderColor: p().divider,
                  gap: 3,
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    color: desktopColorWithAlpha(p().mutedForeground, 0.8),
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {t('contextSidebar.stats.cost')}
                </Text>
                <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
                  {formatDesktopContextMoney(viewModel().totalAssistantCost, effectiveLocale())}
                </Text>
              </View>

              <If when={showAssistantTps()}>
                <View
                  style={{
                    flex: 1,
                    minWidth: 0,
                    borderRadius: 10,
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    backgroundColor: p().card,
                    borderWidth: 0.5,
                    borderColor: p().divider,
                    gap: 3,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      color: desktopColorWithAlpha(p().mutedForeground, 0.8),
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {t('contextSidebar.stats.sessionTps')}
                  </Text>
                  <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground }}>
                    {viewModel().sessionTpsLabel ?? '—'}
                  </Text>
                </View>
              </If>
            </View>
          </View>
        </If>

        {/* Compaction action card */}
        <If when={payload() !== null}>
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 0.5,
              borderColor: p().divider,
              backgroundColor: p().card,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <Text style={{ flex: 1, fontSize: 12, color: p().mutedForeground, lineHeight: 17 }}>
              {t('chat.commandAutocomplete.command.compactDescription')}
            </Text>
            <Button
              testID="desktop-context-compact-button"
              disabled={compacting() || loading()}
              style={{
                height: 28,
                paddingHorizontal: 10,
                borderRadius: 7,
                backgroundColor: p().buttonSolid,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                flexShrink: 0,
                opacity: compacting() || loading() ? 0.55 : 1,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                if (!compacting()) compactMutation.mutate(undefined);
              }}
            >
              <If
                when={compacting()}
                else={<Icon name="contract-up-down" size={13} color={p().foreground} />}
              >
                <DesktopSpinner size={12} color={p().foreground} />
              </If>
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {compacting() ? t('chat.activity.compacting') : t('chat.leaderKey.action.compact')}
              </Text>
            </Button>
          </View>
        </If>
      </View>
    </Scroll>
    <DesktopContextTextModal
      target={textTarget}
      parts={() => viewModel().window.parts}
      colors={colors}
      onClose={() => textTarget.set(null)}
    />
    </View>
  );
}
