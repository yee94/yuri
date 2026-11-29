import { colorScheme, Image, Text, token, View } from 'nsh';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import type { UsageWindow } from '../ui/src/types/quota';
import {
  buildUsageRingSections,
  MOBILE_MAX_RINGS,
  RING_SIZE,
  usageRingResetSummary,
  usageRingSvgDataUri,
  type UsageRingInput,
} from './usage-ring-core';

export function UsageRingGrid(props: {
  items: readonly UsageRingInput[];
  displayMode: 'usage' | 'remaining';
  formatReset: (window: UsageWindow) => string;
  resetsAt: (when: string) => string;
  staleLabel: string;
  maxRings?: number;
  now?: number;
  valueColor?: (usedPercent: number | null) => string;
  testIDPrefix?: string;
}) {
  const sections = () => buildUsageRingSections(props.items, props.displayMode, props.maxRings ?? MOBILE_MAX_RINGS);
  const warningColor = () => (colorScheme() === 'dark' ? yuriDark : yuriLight).colors.status.warning;
  const trackColor = () => String(token('border'));
  const arcColor = () => String(token('foreground'));
  return (
    <View testID={props.testIDPrefix ? `${props.testIDPrefix}-rings` : undefined} class="gap-3">
      <Each of={sections()} key={(_, index) => String(index)}>{(section, sectionIndex) => {
        const resetLine = () => usageRingResetSummary(section().rings, props.formatReset, props.resetsAt, props.now);
        return (
          <View class={sectionIndex() > 0 && section().heading ? 'gap-2 pt-2 border-t border-border' : 'gap-2'}>
            <View class="flex-row items-start justify-between gap-3">
              <View class="flex-1 min-w-0 gap-1">
                <If when={!!section().heading}>
                  <Text class="text-xs font-semibold text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {section().heading!.toLocaleUpperCase()}
                  </Text>
                </If>
                <If when={!!resetLine()}>
                  <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>{resetLine()}</Text>
                </If>
              </View>
              <If when={section().rings.length > 0}>
                <View class="flex-row items-start gap-2.5">
                  <Each of={section().rings} key={ring => ring.item.key}>{ring => (
                    <View class="items-center gap-1" style={{ width: 48 }}>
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
                          })}
                          accessible={false}
                          style={{ width: RING_SIZE, height: RING_SIZE }}
                        />
                        <Text
                          class="font-semibold text-foreground"
                          style={{ position: 'absolute', fontSize: 9, lineHeight: 11, opacity: ring().full ? 1 : 0.78 }}
                        >
                          {ring().percent}%
                        </Text>
                      </View>
                      <Text class="text-muted-foreground text-center" style={{ fontSize: 10, lineHeight: 12, numberOfLines: 2 }}>
                        {ring().ringName}
                      </Text>
                    </View>
                  )}</Each>
                </View>
              </If>
            </View>
            <If when={!!section().accountError}><Text class="text-xs text-destructive">{section().accountError}</Text></If>
            <If when={section().stale}><Text class="text-xs text-muted-foreground">{props.staleLabel}</Text></If>
            <Each of={section().overflowRows} key={row => row.item.key}>{row => (
              <View class="flex-row items-baseline justify-between gap-2">
                <Text class="text-xs text-muted-foreground flex-1" style={{ numberOfLines: 1 }}>
                  {row().item.subtitle ? `${row().item.subtitle} · ${row().item.label}` : row().item.label}
                </Text>
                <Text
                  class="text-xs font-semibold"
                  style={{
                    maxWidth: '60%',
                    numberOfLines: 1,
                    color: props.valueColor ? props.valueColor(row().item.window.usedPercent) : String(token('foreground')),
                  }}
                >
                  {row().valueLabel}
                </Text>
              </View>
            )}</Each>
          </View>
        );
      }}</Each>
    </View>
  );
}
