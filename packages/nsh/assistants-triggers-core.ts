import { t } from './i18n';
import { list, record, text, type Row } from './model';
import { isRun, scheduledStatusLabel, type ScheduledTaskRun } from './schedules-state';

export type TriggerStatusFilter = 'complete' | 'error' | 'cancelled' | 'any';
export type TriggerOverlap = 'queue' | 'skip';
export type TriggerOrigin = 'trigger' | 'session_watch' | 'project_watch';

export type AssistantTriggerItem = {
  id: string;
  assistantId: string;
  name: string;
  enabled: boolean;
  kind: string;
  origin: TriggerOrigin;
  readonly: boolean;
  config: {
    projectId?: string;
    directory?: string;
    sessionId?: string;
    status?: TriggerStatusFilter;
    includeSystemSessions?: boolean;
  };
  source: string;
  once: boolean;
  overlap: TriggerOverlap;
  state: {
    lastRunAt: number | null;
    lastStatus: string | null;
    lastError: string | null;
    lastRunId: string | null;
  };
  missingDependencies?: unknown[];
  createdAt: number;
  updatedAt: number;
};

export function readAssistantTriggers(body: unknown): AssistantTriggerItem[] {
  const raw = record(body);
  if (!Array.isArray(raw.triggers)) throw new Error('invalid_response');
  return list(raw.triggers)
    .map((entry): AssistantTriggerItem | null => {
      const id = text(entry.id);
      const name = text(entry.name);
      const kind = text(entry.kind);
      const source = typeof entry.source === 'string' ? entry.source : '';
      if (!id || !name || !kind || !source) return null;
      const cfg = record(entry.config);
      const st = record(entry.state);
      const statusRaw = text(cfg.status);
      const status: TriggerStatusFilter = ['complete', 'error', 'cancelled', 'any'].includes(statusRaw)
        ? (statusRaw as TriggerStatusFilter)
        : 'complete';
      const originRaw = text(entry.origin);
      const origin: TriggerOrigin = originRaw === 'session_watch' || originRaw === 'project_watch' ? originRaw : 'trigger';
      return {
        id,
        assistantId: text(entry.assistantId),
        name,
        enabled: entry.enabled !== false,
        kind,
        origin,
        readonly: entry.readonly === true || origin !== 'trigger',
        config: {
          ...(text(cfg.projectId) ? { projectId: text(cfg.projectId) } : {}),
          ...(text(cfg.directory) ? { directory: text(cfg.directory) } : {}),
          ...(text(cfg.sessionId) ? { sessionId: text(cfg.sessionId) } : {}),
          status,
          ...(cfg.includeSystemSessions === true ? { includeSystemSessions: true } : {}),
        },
        source,
        once: entry.once === true,
        overlap: entry.overlap === 'skip' ? 'skip' : 'queue',
        state: {
          lastRunAt: typeof st.lastRunAt === 'number' ? st.lastRunAt : null,
          lastStatus: typeof st.lastStatus === 'string' ? st.lastStatus : null,
          lastError: typeof st.lastError === 'string' ? st.lastError : null,
          lastRunId: typeof st.lastRunId === 'string' ? st.lastRunId : null,
        },
        ...(Array.isArray(entry.missingDependencies) ? { missingDependencies: entry.missingDependencies } : {}),
        createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
      };
    })
    .filter((item): item is AssistantTriggerItem => item !== null)
    .sort((a, b) => (a.enabled !== b.enabled ? (a.enabled ? -1 : 1) : b.createdAt - a.createdAt || a.name.localeCompare(b.name)));
}

export function readTriggerRuns(body: unknown): ScheduledTaskRun[] {
  const raw = record(body);
  if (!Array.isArray(raw.runs)) return [];
  return raw.runs.filter(isRun);
}

export function triggerEventLabel(trigger: AssistantTriggerItem): string {
  return trigger.kind === 'session.settled'
    ? t('assistants.settings.automation.trigger.kind.sessionSettled')
    : trigger.kind;
}

export function triggerScopeLabel(trigger: AssistantTriggerItem, projects: ReadonlyArray<Row> = []): string {
  if (trigger.config.sessionId) {
    return `${t('assistants.settings.automation.trigger.scope.session')} · ${trigger.config.sessionId}`;
  }
  if (trigger.config.projectId) {
    const matched = projects.find(p => text(p.id) === trigger.config.projectId);
    const label = matched ? text(matched.label) || text(matched.name) || text(matched.path) || trigger.config.projectId : trigger.config.projectId;
    return `${t('assistants.settings.automation.trigger.scope.project')} · ${label}`;
  }
  if (trigger.config.directory) {
    return trigger.config.directory;
  }
  return t('assistants.settings.automation.trigger.scope.all');
}

export function triggerStatusText(trigger: AssistantTriggerItem): string {
  if (!trigger.enabled) return t('sessions.scheduledTasks.dialog.taskToggle.paused');
  if (trigger.state.lastStatus) return scheduledStatusLabel(trigger.state.lastStatus);
  return t('sessions.scheduledTasks.dialog.taskToggle.enabled');
}

export function triggerDisplayName(trigger: AssistantTriggerItem, projects: ReadonlyArray<Row> = []): string {
  if (trigger.origin === 'session_watch') {
    return `${t('assistants.settings.automation.trigger.kind.sessionSettled')} · ${trigger.config.sessionId || trigger.name}`;
  }
  if (trigger.origin === 'project_watch') {
    const matched = projects.find(p => text(p.id) === trigger.config.projectId);
    const label = matched ? text(matched.label) || text(matched.name) || trigger.name : trigger.name;
    return `${t('assistants.settings.automation.trigger.kind.sessionSettled')} · ${label}`;
  }
  return trigger.name;
}

export function triggerSummary(trigger: AssistantTriggerItem, projects: ReadonlyArray<Row> = []): string {
  const parts: string[] = [
    t('assistants.settings.automation.kind.trigger'),
    triggerEventLabel(trigger),
    triggerScopeLabel(trigger, projects),
  ];
  if (trigger.once) parts.push(t('assistants.settings.automation.trigger.onceBadge'));
  parts.push(triggerStatusText(trigger));
  return parts.join(' · ');
}
