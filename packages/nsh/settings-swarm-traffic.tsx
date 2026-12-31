import { Canvas, cleanup, computed, effect, signal, Text, View } from 'nsh';
import { t } from './i18n';
import { createInterval } from './kit';
import { SettingsGroup, SettingsRow, settingsPalette, settingsType } from './settings-controls';
import type { SettingsRequestLane } from './settings-protocol';
import { formatSwarmBytes, readTrafficSample, trafficRate, type TrafficRate, type TrafficSample } from './settings-swarm-core';

const historyLength = 30;

/** Keep the one-second signal local. Log snapshots and device discovery have separate lifetimes. */
export function NetworkRates(props: {
  operation: SettingsRequestLane | null;
  active: boolean;
  refreshLog: () => Promise<void>;
}) {
  const sample = signal<TrafficSample | null>(null);
  const history = signal<readonly (TrafficRate & { at: number })[]>([]);
  let reading = false, refreshing = false, ticks = 0, generation = 0;
  const operation = computed(() => props.active && props.operation?.current() ? props.operation : null);
  effect(() => {
    operation();
    cleanup(() => {
      generation++;
      reading = refreshing = false;
      ticks = 0;
      sample.set(null);
      history.set([]);
    });
  });
  async function poll() {
    const op = operation();
    if (!op || reading) return;
    const id = generation;
    reading = true;
    if (++ticks > 5 && !refreshing) {
      ticks = 1;
      refreshing = true;
      void props.refreshLog().finally(() => { if (generation === id) refreshing = false; });
    }
    try {
      const raw = await op.request('/api/yuri/swarm/traffic?sample=1', 'GET').catch(() => null);
      if (generation !== id || !op.current()) return;
      const next = readTrafficSample(raw);
      const rate = next && trafficRate(sample(), next);
      sample.set(next);
      history.set(next && rate ? [...history().filter(row => next.at - row.at < historyLength * 1000), { ...rate, at: next.at }] : []);
    } finally {
      if (generation === id) reading = false;
    }
  }
  createInterval(() => { void poll(); }, 1000, { active: () => !!operation(), immediate: true });

  const p = () => settingsPalette();
  function direction(key: 'up' | 'down') {
    const up = key === 'up';
    const color = () => up ? p().accent : p().onlineText;
    const speed = () => history().at(-1)?.[key];
    const bytes = () => up ? sample()?.sent : sample()?.received;
    return <View class="flex-1 min-w-0" style={{ gap: 6 }}>
      <Text style={{ ...settingsType('label'), color: color(), fontWeight: '600' }}>
        {up ? `↑ ${t('settings.swarm.traffic.up')}` : `↓ ${t('settings.swarm.traffic.down')}`}
      </Text>
      <Text style={{ color: p().label, fontSize: 21, fontWeight: '600', fontVariant: ['tabular-nums'] }}>
        {speed() === undefined ? '—' : `${formatSwarmBytes(speed())}/s`}
      </Text>
      <Canvas accessible={false} style={{ height: 48, width: '100%' }} draw={(cx, { width, height }) => {
        const rows = history();
        cx.clearRect(0, 0, width, height);
        cx.fillStyle = p().divider;
        for (const y of [2, height / 2, height - 2]) cx.fillRect(0, y, width, 1);
        if (!rows.length) return;
        const peak = rows.reduce((max, row) => Math.max(max, row.up, row.down), 1);
        const latest = rows[rows.length - 1]!.at;
        const dx = width / historyLength;
        cx.fillStyle = color();
        rows.forEach(row => {
          if (!row[key]) return;
          const h = Math.max(2, (height - 4) * row[key] / peak);
          cx.fillRect(width - dx * (1 + (latest - row.at) / 1000), height - 1 - h, Math.max(1, dx - 2), h);
        });
      }} />
      <Text style={{ ...settingsType('helper'), color: p().secondaryLabel, fontVariant: ['tabular-nums'] }}>
        {bytes() === undefined ? '—' : formatSwarmBytes(bytes())}
      </Text>
    </View>;
  }
  return <SettingsGroup label={t('settings.swarm.tabs.services')}>
    <SettingsRow testID="swarm-network-rates" layout="stacked">
      <View class="flex-row" style={{ gap: 16, width: '100%' }}>
        {direction('up')}
        <View style={{ width: 1, backgroundColor: p().divider }} />
        {direction('down')}
      </View>
    </SettingsRow>
    <SettingsRow separated label={sample() ? t('settings.swarm.traffic.window') : t('settings.swarm.status.unavailable')}>
      <Text style={{ ...settingsType('helper'), color: p().secondaryLabel }}>
        {sample() ? `${t('settings.swarm.traffic.activeStreams')}  ${sample()!.active}` : ''}
      </Text>
    </SettingsRow>
  </SettingsGroup>;
}
