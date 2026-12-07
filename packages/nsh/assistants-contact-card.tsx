import { cleanup, computed, effect, host, platform, signal, Text, token, untracked, View, type JSX } from 'nsh';
import { getScheduleCardPresentation, resolveScheduleCard } from '../ui/src/components/assistants/scheduleCardPresentation';
import { readSessionChangeSummary, readSessionModelLabel } from '../ui/src/lib/sessionChangeSummary';
import { nativeAgentPaletteTokens, nativeDensity } from './appearance';
import { AssistantAvatar } from './assistants-avatar-live';
import { AssistantBubbleSurface } from './assistants-bubble';
import { Icon } from './Icon';
import { t } from './i18n';
import { nameOf, record, runtimeEventFrom, text, type Row } from './model';
import type { PageOperation } from './page-operations';
import { runtimeScopeFrom, sameRuntimeScope } from './runtime-scope';
import { app, sessionWork } from './state';

const meta = { fontSize: 11, lineHeight: 16, numberOfLines: 1 } as const;
const statusLabels = {
  busy: 'assistants.contact.card.session.status.busy', retry: 'assistants.contact.card.session.status.retry',
  question: 'assistants.contact.card.session.status.question', idle: 'assistants.contact.card.session.status.idle',
  complete: 'assistants.contact.card.session.status.complete', error: 'assistants.contact.card.session.status.error',
  cancelled: 'assistants.contact.card.session.status.cancelled', unknown: 'remoteProjects.unknown',
} as const;

type ContactBranches = ReturnType<typeof createContactCardBranches>;
type BranchEntry = { readers: number; revision: number; refresh: () => void; value: ReturnType<typeof signal<string | null>> };
export function createContactCardBranches(operation: () => PageOperation | null) {
  const scopes = new Map<PageOperation, Map<string, BranchEntry>>();
  const keyOf = (directory: string) => {
    const path = directory.trim().replace(/\\/g, '/');
    return path === '/' ? path : path.replace(/\/+$/, '');
  };
  const stop = host.on('runtime.event', payload => {
    const lane = operation();
    if (!lane?.current()) return;
    const event = runtimeEventFrom(payload);
    if (!event || event.key !== 'global' || !['vcs.branch.updated', 'reconnected'].includes(event.type)) return;
    try { if (!sameRuntimeScope(runtimeScopeFrom(record(payload).expectedHost), lane.scope)) return; } catch { return; }
    const entries = scopes.get(lane);
    if (event.type === 'reconnected') entries?.forEach(entry => entry.refresh());
    else entries?.get(keyOf(event.directory))?.refresh();
  });
  cleanup(stop);
  return (directory: string, lane: PageOperation) => {
    const key = keyOf(directory);
    const entries = scopes.get(lane) ?? new Map<string, BranchEntry>();
    scopes.set(lane, entries);
    let entry = entries.get(key);
    if (!entry) {
      const value = signal<string | null>(null);
      const created: BranchEntry = { readers: 0, revision: 0, value, refresh: () => {
        const revision = ++created.revision;
        void lane.request(`/api/git/branches?directory=${encodeURIComponent(directory)}`).then(raw => {
          if (created.revision !== revision || !lane.current() || entries.get(key) !== created) return;
          const branch = record(raw).current;
          if (branch === null || typeof branch === 'string') value.set(text(branch).trim() || null);
        }).catch(() => {});
      } };
      entry = created;
      entries.set(key, entry);
      entry.refresh();
    }
    const observed = entry;
    observed.readers++;
    return { value: observed.value, release: () => {
      if (--observed.readers !== 0) return;
      entries.delete(key);
      if (!entries.size) scopes.delete(lane);
    } };
  };
}

function ModelLine(props: { value: string }) {
  return <If when={!!props.value}><View class="min-w-0 flex-1 flex-row items-center gap-1.5">
    <Icon name="brain-ai-3" size={14} color={token('muted-foreground')} />
    <Text class="min-w-0 shrink text-muted-foreground" style={meta}>{props.value}</Text>
  </View></If>;
}

export function AssistantContactCard(props: { card: Row; disabled: boolean; onOpen: () => void; branches?: ContactBranches; operation?: () => PageOperation | null }) {
  const kind = () => props.card.cardType === 'assistant' ? 'assistant' : props.card.cardType === 'schedule' ? 'schedule' : 'session';
  const remote = () => props.card.target != null;
  const bot = computed(() => app.bots().find(item => item.id === props.card.assistantID));
  const session = computed(() => remote() ? undefined : app.sessions().find(item => item.id === props.card.sessionID));
  const directory = computed(() => session()?.directory || text(props.card.directory));
  const branchSource = signal<ReturnType<ContactBranches> | null>(null);
  if (props.branches) effect(() => {
    const lane = props.operation?.(), path = directory();
    const source = lane?.current() && kind() === 'session' && !remote() && path ? untracked(() => props.branches!(path, lane)) : null;
    branchSource.set(source);
    return source?.release;
  });
  const branch = () => branchSource()?.value();
  const title = () => kind() === 'session' ? session()?.title || text(props.card.title) || t('assistants.contact.card.session.untitled') : text(props.card.name) || text(props.card.title);
  const status = () => {
    const saved = text(props.card.status);
    if (remote() && !['error', 'complete', 'cancelled'].includes(saved)) return 'unknown';
    if (!remote() && saved !== 'cancelled' && sessionWork().executing.has(text(props.card.sessionID))) return 'busy';
    return saved || 'busy';
  };
  const statusLabel = () => Object.hasOwn(statusLabels, status()) ? t(statusLabels[status() as keyof typeof statusLabels]) : '';
  const statusColor = () => {
    const palette = nativeAgentPaletteTokens(), value = status();
    if (['idle', 'complete'].includes(value)) return palette['--status-success'] || String(token('success'));
    if (value === 'error') return palette['--status-error'] || String(token('destructive'));
    if (value === 'busy') return palette['--status-info'] || String(token('primary'));
    if (['retry', 'question'].includes(value)) return palette['--status-warning'] || String(token('muted-foreground'));
    return String(token('muted-foreground'));
  };
  const changes = computed(() => ['idle', 'complete'].includes(status()) ? readSessionChangeSummary(session()) ?? readSessionChangeSummary(props.card) : null);
  const task = () => record(app.tasks().find(item => item.projectId === props.card.projectID && record(item.task).id === props.card.taskID)?.task);
  const schedule = computed(() => {
    const { kind, time, timezone, cron, date, times, weekdays } = props.card;
    return getScheduleCardPresentation(resolveScheduleCard({ kind: text(kind) || null, time: text(time) || null, timezone: text(timezone) || null,
      cron: cron == null ? cron : text(cron), date: date == null ? date : text(date),
      times: Array.isArray(times) ? times.filter((value): value is string => typeof value === 'string') : times === null ? null : undefined,
      weekdays: Array.isArray(weekdays) ? weekdays.filter((value): value is number => typeof value === 'number') : weekdays === null ? null : undefined,
    }, task()), t);
  });
  const model = () => text(props.card.providerID) && text(props.card.modelID) ? `${props.card.providerID}/${props.card.modelID}` : '';
  const label = () => t(`assistants.contact.card.${kind()}.label`);
  const aria = () => kind() === 'session' ? t('assistants.contact.card.session.aria', { title: title() }) : t(`assistants.contact.card.${kind() === 'assistant' ? 'assistant' : 'schedule'}.aria`, { name: title() });
  const scale = () => nativeDensity().scale;
  const arrow = (): JSX.Element => <Icon name="arrow-right-s" size={16} color={token('muted-foreground')} />;
  const desktop = platform?.desktop === true;
  return <View testID={`assistant-contact-card-${kind()}`} role="button" accessible focusable={!props.disabled} disabled={props.disabled}
    accessibilityLabel={aria()} accessibilityState={{ disabled: props.disabled }} onPress={props.onOpen}
    hoverStyle={desktop && !props.disabled ? { opacity: 0.92, transform: [{ translateY: -1 }] } : undefined}
    activeStyle={desktop ? { opacity: 0.86, transform: [{ scale: 0.99 }] } : { opacity: .94 }}
    style={{ overflow: 'visible',
      width: 304, maxWidth: '100%', height: 148 * scale(), paddingHorizontal: 16 * scale(), paddingVertical: 10 * scale(),
      ...(desktop ? {
        cursor: props.disabled ? 'default' : 'pointer',
        transitionProperty: 'opacity, transform',
        transitionDuration: '150ms',
        transitionTimingFunction: 'ease-out',
      } : {}),
    }}>
    <AssistantBubbleSurface variant="card" />
    <View class="flex-row items-center gap-2" style={{ height: 32 * scale(), marginBottom: 8 * scale() }}>
      <If when={kind() === 'assistant'} else={<Icon name={kind() === 'session' ? 'chat-thread' : 'calendar'} size={16} color={token('muted-foreground')} />}>
        <AssistantAvatar bot={bot() ?? { id: props.card.assistantID }} size={32} active />
      </If>
      <Text class="flex-1 min-w-0 text-muted-foreground" style={meta}>{label()}</Text>
      <If when={kind() === 'session'} else={arrow()}><If when={!!statusLabel()}><View class="flex-row items-center gap-1.5">
        <View class="size-1.5 rounded-full" style={{ backgroundColor: statusColor() }} /><Text style={{ ...meta, color: statusColor() }}>{statusLabel()}</Text>
      </View></If></If>
    </View>
    <View class="justify-center" style={{ height: (kind() === 'assistant' ? 40 : 20) * scale() }}><Text class="font-medium text-foreground" style={{ fontSize: 14, lineHeight: 20, numberOfLines: 1 }}>{title()}</Text></View>
    <If when={kind() === 'session'}><View class="flex-1 min-w-0 gap-1.5 py-1">
      <View class="flex-row items-center gap-2" style={{ height: 16 }}>
        <View class="flex-row items-center gap-1.5 shrink" style={{ maxWidth: branch() ? '45%' : '100%' }}><Icon name="folder" size={14} color={token('muted-foreground')} /><Text class="text-foreground shrink" style={meta}>{nameOf(directory())}</Text></View>
        <If when={!!branch()}><View class="flex-row items-center gap-1 flex-1 min-w-0"><Icon name="git-branch" size={12} color={token('muted-foreground')} /><Text class="text-muted-foreground shrink" style={meta}>{branch()}</Text></View></If>
      </View>
      <If when={changes()}>{(stats) => <View class="flex-row items-center gap-1.5" style={{ height: 16 }}><Icon name="code" size={14} color={token('muted-foreground')} />
        <If when={stats().additions !== undefined}><Text class="text-success" style={meta}>+{stats().additions}</Text></If>
        <If when={stats().deletions !== undefined}><Text class="text-destructive" style={meta}>−{stats().deletions}</Text></If>
        <If when={stats().files !== undefined}><Text class="text-muted-foreground" style={meta}>{t(stats().files === 1 ? 'assistants.contact.card.session.changes.filesSingle' : 'assistants.contact.card.session.changes.filesPlural', { count: stats().files! })}</Text></If>
      </View>}</If>
      <View class="mt-auto min-w-0 flex-row items-center justify-end gap-2" style={{ height: 16 }}><ModelLine value={readSessionModelLabel(session()) ?? readSessionModelLabel(props.card) ?? model()} />{arrow()}</View>
    </View></If>
    <If when={kind() === 'assistant'}><View class="flex-1 flex-row items-end pb-1"><ModelLine value={model()} /></View></If>
    <If when={kind() === 'schedule'}><Text class="text-muted-foreground pt-1" style={{ ...meta, height: 20 * scale() }}>{text(props.card.prompt)}</Text>
      <View class="flex-1 min-w-0 flex-row items-end gap-1.5"><If when={!!schedule().cadence}><Text class="text-muted-foreground shrink" style={{ ...meta, maxWidth: '36%' }}>{schedule().cadence}</Text></If>
        <Text class="text-foreground shrink" style={{ ...meta, fontSize: schedule().clock ? 18 : 12, lineHeight: 22 }}>{schedule().value}</Text></View>
    </If>
  </View>;
}
