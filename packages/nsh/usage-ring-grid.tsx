import { colorScheme, Image, lifecycle, reduceMotion, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import type { UsageWindow } from '../ui/src/types/quota';
import { Icon } from './Icon';
import {
  buildUsageRingSections,
  MOBILE_MAX_RINGS,
  RING_SIZE,
  usageRingResetSummary,
  usageRingSvgDataUri,
  type UsageRingInput,
  type UsageRingSection,
} from './usage-ring-core';

export function UsageRingGrid(props: {
  items: readonly UsageRingInput[];
  displayMode: 'usage' | 'remaining';
  formatReset: (window: UsageWindow) => string;
  resetsAt: (when: string) => string;
  staleLabel: string;
  maxRings?: number;
  now?: number;
  testIDPrefix?: string;
  layout?: 'chat-header';
  canRefreshSection?: (section: UsageRingSection) => boolean;
  isSectionRefreshing?: (section: UsageRingSection) => boolean;
  sectionRefreshLabel?: (section: UsageRingSection) => string;
  onRefreshSection?: (section: UsageRingSection) => void;
  active?: boolean;
}) {
  const sections = () => buildUsageRingSections(props.items, props.displayMode, props.maxRings ?? MOBILE_MAX_RINGS);
  const chatHeader = () => props.layout === 'chat-header';
  const warningColor = () => (colorScheme() === 'dark' ? yuriDark : yuriLight).colors.status.warning;
  const trackColor = () => String(token('border'));
  const arcColor = () => String(token('foreground'));
  return (
    <View testID={props.testIDPrefix ? `${props.testIDPrefix}-rings` : undefined} class="gap-3">
      <Each of={sections()} key={(_, index) => String(index)}>{(section, sectionIndex) => {
        const resetLine = () => usageRingResetSummary(section().rings, props.formatReset, props.resetsAt, props.now);
        const divided = () => !chatHeader() && sectionIndex() > 0 && !!section().heading;
        const valueRows = () => chatHeader()
          ? [...section().rings.flatMap(({ item, percent }) => {
            const valueLabel = item.window.valueLabel;
            return valueLabel && valueLabel !== '-' && valueLabel !== `${percent}%` ? [{ item, percent, valueLabel }] : [];
          }), ...section().overflowRows]
          : section().overflowRows;
        return (
          <View class={divided() ? 'gap-2 pt-2 border-t border-border' : 'gap-2'}>
            <View class={chatHeader() ? 'flex-row items-center justify-between gap-3' : 'flex-row items-start justify-between gap-3'}
              style={{ display: chatHeader() && !section().heading && !resetLine() && !section().rings.length ? 'none' : 'flex' }}>
              <View class={chatHeader() ? 'flex-1 min-w-0 gap-1.5' : 'flex-1 min-w-0 gap-1'}>
                <If when={!!section().heading}>
                  <View class="flex-row items-center gap-1" style={{ minWidth: 0 }}>
                    <Text class="text-xs text-foreground" style={{ flexShrink: 1, numberOfLines: 1 }}>
                      {section().heading}
                    </Text>
                    <If when={!!props.onRefreshSection && (props.canRefreshSection?.(section()) ?? false)}>
                      <Button
                        testID={props.testIDPrefix ? `${props.testIDPrefix}-refresh-${sectionIndex()}` : undefined}
                        class="items-center justify-center rounded-full active:bg-accent disabled:opacity-45"
                        style={{ width: 22, height: 22, flexShrink: 0 }}
                        disabled={props.isSectionRefreshing?.(section()) ?? false}
                        accessibilityLabel={props.sectionRefreshLabel?.(section()) ?? section().heading ?? ''}
                        onPress={() => props.onRefreshSection?.(section())}
                      >
                        <View class={(props.isSectionRefreshing?.(section()) ?? false) && props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}>
                          <Icon name={(props.isSectionRefreshing?.(section()) ?? false) ? 'loader-4' : 'refresh'} size={12.5} color={token('muted-foreground')} />
                        </View>
                      </Button>
                    </If>
                  </View>
                </If>
                <If when={!!resetLine()}>
                  <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 2, ...(chatHeader() ? { fontSize: 11.2, lineHeight: 15.4 } : {}) }}>{resetLine()}</Text>
                </If>
              </View>
              <If when={section().rings.length > 0}>
                <View class={chatHeader() ? 'flex-row items-start gap-3' : 'flex-row items-start gap-2.5'}>
                  <Each of={section().rings} key={ring => ring.item.key}>{ring => (
                    <View class="items-center" style={{ width: 48, gap: chatHeader() ? 3 : 4 }}>
                      <View
                        accessible
                        role="progressbar"
                        accessibilityLabel={ring().item.fullLabel ?? ring().item.label}
                        accessibilityValue={{ min: 0, max: 100, now: ring().percent }}
                        style={{ width: RING_SIZE, height: RING_SIZE, position: 'relative', alignItems: 'center', justifyContent: 'center' }}
                      >
                        <Image
                          src={usageRingSvgDataUri({
                            percent: ring().percent,
                            full: ring().full,
                            trackColor: trackColor(),
                            arcColor: arcColor(),
                            warningColor: warningColor(),
                            arcOpacity: chatHeader() ? 0.6 : undefined,
                          })}
                          accessible={false}
                          style={{ width: RING_SIZE, height: RING_SIZE }}
                        />
                        <Text
                          class="font-semibold text-foreground"
                          style={{ position: 'absolute', fontSize: chatHeader() ? 8.32 : 9, lineHeight: 11, opacity: ring().full ? 1 : chatHeader() ? 0.7 : 0.78 }}
                        >
                          {ring().percent}%
                        </Text>
                      </View>
                      <Text class="text-muted-foreground text-center" style={{ width: chatHeader() ? '100%' : undefined, fontSize: chatHeader() ? 9.6 : 10, lineHeight: 12, numberOfLines: 2 }}>
                        {ring().ringName}
                      </Text>
                    </View>
                  )}</Each>
                </View>
              </If>
            </View>
            <If when={!!section().accountError}><Text class="text-xs text-destructive">{section().accountError}</Text></If>
            <If when={section().stale}><Text class="text-xs text-muted-foreground">{props.staleLabel}</Text></If>
            <Each of={valueRows()} key={row => row.item.key}>{row => (
              <View class={chatHeader() ? 'flex-row items-baseline justify-between gap-3' : 'flex-row items-baseline justify-between gap-2'}>
                <Text class="text-xs text-muted-foreground flex-1" style={{ numberOfLines: 1, ...(chatHeader() ? { fontSize: 11.2, lineHeight: 16 } : {}) }}>
                  {row().item.subtitle ? `${row().item.subtitle} · ${row().item.label}` : row().item.label}
                </Text>
                <Text
                  class={chatHeader() ? 'text-xs font-medium text-foreground' : 'text-xs font-semibold text-foreground'}
                  style={{
                    maxWidth: chatHeader() ? '55%' : '60%',
                    numberOfLines: chatHeader() ? 2 : 1,
                    ...(chatHeader() ? { fontSize: 11.2, lineHeight: 16, opacity: 0.8 } : {}),
                  }}
                >
                  {chatHeader() && row().item.window.valueLabel == null && row().percent === null ? '' : row().valueLabel}
                </Text>
              </View>
            )}</Each>
          </View>
        );
      }}</Each>
    </View>
  );
}
