import { Canvas, cleanup, computed, effect, signal, Text, View } from 'nsh';
import { t } from './i18n';
import { createInterval } from './kit';
import { SettingsActionRow, SettingsGroup, SettingsRow, settingsPalette, settingsType } from './settings-controls';
import type { SettingsRequestLane } from './settings-protocol';
import { formatSwarmBytes, readTrafficSample, swarmDiagnosticKey, trafficRate, type SwarmTrafficEntry, type SwarmTrafficSnapshot, type TrafficRate, type TrafficSample } from './settings-swarm-core';

type Step = NonNullable<SwarmTrafficSnapshot['timeline']>[number];

function stepLabel(step: Step) {
  if (step.stalled) return t('settings.swarm.diagnostics.stalled');
  const waitKey = swarmDiagnosticKey('waitReason', step.waitReason);
  if (step.state === 'waiting') return t(waitKey ?? 'settings.swarm.diagnostics.waiting');
  if (waitKey && (step.waitReason === 'storage' || step.waitReason === 'source_lost' || step.waitReason === 'no_source')) return t(waitKey);
  if (step.state === 'completed' || step.state === 'failed') return t(`settings.swarm.traffic.status.${step.state}`);
  switch (step.state) {
    case 'local_ready': return t('settings.swarm.diagnostics.localReady');
    case 'mirror_ready': return t('settings.swarm.diagnostics.mirrorReady');
    case 'verifying': return t('settings.swarm.diagnostics.verify');
    case 'committing': return t('settings.swarm.diagnostics.commit');
    case 'applied': return t('settings.swarm.diagnostics.durable');
    case 'cancelled': return t('chat.statusRow.todo.status.cancelled');
    default: return t('settings.swarm.sync.state.syncing');
  }
}

function scopeLabel(scope: string) {
  if (scope === 'body') return t('settings.swarm.diagnostics.body');
  if (scope === 'catalog' || scope === 'knowledge' || scope === 'config') return t(`settings.swarm.permissions.service.${scope}`);
  return '';
}

export function SyncTimeline(props: { steps: readonly Step[] }) {
  const full = signal(false);
  const rows = computed(() => {
    if (!full()) return props.steps.slice(-1);
    // Keep each run chronological while putting the most recently active run first.
    const runs = new Map<number, Step[]>();
    for (const step of props.steps) {
      const batch = runs.get(step.run) ?? [];
      batch.push(step);
      runs.delete(step.run);
      runs.set(step.run, batch);
    }
    return [...runs.values()].reverse().flat();
  });
  return <SettingsGroup label={t('settings.swarm.diagnostics.timeline')}>
    <Each of={rows()} key={(_, i) => i}>{step => {
      const detail = computed(() => [
          step().source && `${t('settings.swarm.diagnostics.source')} ${step().source}`,
          step().attempt && `${t('settings.swarm.diagnostics.attempt')} ${step().attempt}`,
          step().gaps !== undefined && `${t('settings.swarm.diagnostics.gaps')} ${step().gaps}`,
          step().missingSources !== undefined && `${t('settings.swarm.diagnostics.missing')} ${step().missingSources}`,
          step().pendingAcks !== undefined && `${t('settings.swarm.diagnostics.pending')} ${step().pendingAcks}`,
          step().receivedBytes !== undefined && `${t('settings.swarm.traffic.received')} ${formatSwarmBytes(step().receivedBytes)}`,
          step().inFlightBytes !== undefined && `${t('settings.swarm.diagnostics.inFlight')} ${formatSwarmBytes(step().inFlightBytes)}`,
          step().stagedBytes !== undefined && `${t('settings.swarm.diagnostics.staged')} ${formatSwarmBytes(step().stagedBytes)}`,
          step().duplicateBytes !== undefined && `${t('settings.swarm.diagnostics.duplicate')} ${formatSwarmBytes(step().duplicateBytes)}`,
          step().reassignedBytes !== undefined && `${t('settings.swarm.diagnostics.reassigned')} ${formatSwarmBytes(step().reassignedBytes)}`,
          step().commitMs !== undefined && `${t('settings.swarm.diagnostics.commit')} ${step().commitMs} ms`,
          step().verifyMs !== undefined && `${t('settings.swarm.diagnostics.verify')} ${step().verifyMs} ms`,
          step().appliedOps !== undefined && `${t('settings.swarm.diagnostics.durable')} ${step().appliedOps}`,
          step().lastDurableMs !== undefined && `+${step().lastDurableMs} ms`,
      ].filter(Boolean).join(' · '));
      return <SettingsRow layout="stacked" separated>
        <Text style={{ ...settingsType('label'), color: settingsPalette().label }}>
          {[`#${step().run}.${step().work}`, `+${Math.round(step().elapsedMs)} ms`, scopeLabel(step().scopeClass),
            step().sourceChanged && t('settings.swarm.diagnostics.sourceChange'), stepLabel(step())].filter(Boolean).join(' · ')}
        </Text>
        <If when={!!detail()}>
          <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{detail()}</Text>
        </If>
      </SettingsRow>;
    }}</Each>
    <If when={props.steps.length > 1}>
      <SettingsActionRow testID="swarm-toggle-timeline" separated label={full() ? t('inlineComment.actions.showLess') : t('settings.swarm.diagnostics.more')}
        onPress={() => full.set(!full())} />
    </If>
  </SettingsGroup>;
}

export function RouteDetails(props: { entry: SwarmTrafficEntry }) {
  return <Each of={props.entry.routes ?? []} key={sample => sample.segment}>{sample => {
    const description = () => {
      const row = sample();
      const decision = swarmDiagnosticKey('decision', row.decision);
      const reason = swarmDiagnosticKey('reason', row.reason);
      const confidence = swarmDiagnosticKey('confidence', row.confidence);
      const change = row.segment > 1 ? 'settings.swarm.diagnostics.routeChange' : undefined;
      return [row.attempt && `${t('settings.swarm.diagnostics.attempt')} ${row.attempt}`,
        change && t(change), `#${row.segment}`,
        t(`settings.swarm.transport.${row.transport}`),
        row.relayCount !== undefined && `${t('settings.swarm.diagnostics.relays')} ${row.relayCount}`,
        row.candidateCount !== undefined && `${t('settings.swarm.diagnostics.candidates')} ${row.candidateCount}`,
        decision && decision !== change && t(decision),
        reason && reason !== change && reason !== decision && t(reason),
        row.flapping && t('settings.swarm.diagnostics.flapping'),
        confidence && confidence !== reason && t(confidence),
        row.handshakeMs !== undefined && `${t('settings.swarm.diagnostics.handshake')} ${row.handshakeMs} ms`,
        row.sampleAgeMs !== undefined && `Δt ${row.sampleAgeMs} ms`,
        row.rttMs !== undefined && `RTT ${row.rttMs} ms`,
        row.queueMs !== undefined && `${t('settings.swarm.diagnostics.queued')} ${row.queueMs} ms`,
        row.goodputBps !== undefined && `${row.goodputBps} bps`,
        row.bytesSent !== undefined && `↑ ${formatSwarmBytes(row.bytesSent)}`,
        row.bytesReceived !== undefined && `↓ ${formatSwarmBytes(row.bytesReceived)}`,
      ].filter(Boolean).join(' · ');
    };
    return <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{description()}</Text>;
  }}</Each>;
}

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
