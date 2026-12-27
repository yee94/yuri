import { Popover } from '@base-ui/react/popover';
import { memo, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { terminalForProvider } from '@/lib/opencode/terminal-model';
import type { Agent } from '@/lib/opencode/v2-types';
import { useTerminalModels, visibleModels, type ModelOption } from '@/queries/terminalModels';
import { getAgentDisplayName, isPrimaryMode } from './mobileControlsUtils';
import './TerminalModelPicker.css';

export type TerminalModelPickerProps = {
  directory: string;
  value?: Pick<ModelOption, 'providerID' | 'modelID'> & Partial<Pick<ModelOption, 'name' | 'providerName'>>;
  onChange: (option: ModelOption) => void;
  openCodeValue?: Pick<ModelOption, 'providerID' | 'modelID'>;
  agent?: string;
  agents?: Array<Pick<Agent, 'name'> & Partial<Pick<Agent, 'mode' | 'displayName' | 'hidden'>>>;
  onAgentChange?: (name: string) => void;
  terminalIcons?: Readonly<Record<string, ReactNode>>;
  disabled?: boolean;
};

function terminalIcon(id: string, icons: TerminalModelPickerProps['terminalIcons']) {
  return icons?.[id] ?? <Icon name={id === 'opencode' ? 'robot' : 'terminal'} />;
}

/** The parent owns the draft or session, including its last OpenCode selection. */
export const TerminalModelPicker = memo(function TerminalModelPicker(props: TerminalModelPickerProps) {
  const { directory, value, disabled, agent, agents = [], terminalIcons } = props;
  const { t } = useI18n();
  const [open, setOpen] = useState<'agent' | 'model' | null>(null);
  const label = value?.modelID === '__default__' ? t('chat.modelControls.default') : value?.name || value?.modelID;
  const terminal = terminalForProvider(value?.providerID);
  const agentLabel = terminal !== 'opencode' ? value?.providerName || terminal
    : agent ? agents.find(item => item.name === agent)?.displayName || getAgentDisplayName(agents, agent) : 'OpenCode';
  return <>{(['agent', 'model'] as const).map(kind => {
    const isAgent = kind === 'agent';
    const title = isAgent ? t('chat.modelControls.selectAgent') : t('chat.modelControls.selectModel');
    const text = isAgent ? agentLabel : label;
    return <Popover.Root key={kind} open={open === kind} onOpenChange={next => setOpen(current => next ? kind : current === kind ? null : current)}>
      <Popover.Trigger className="yuri-terminal-trigger" disabled={disabled || !directory} aria-label={text ? `${title} · ${text}` : title} title={text || title}>
        {isAgent && terminalIcon(terminal, terminalIcons)}
        <span>{text || title}</span>
        <Icon name="arrow-down-s" />
      </Popover.Trigger>
      {open === kind && !disabled && directory && <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={8} collisionPadding={10} className="yuri-terminal-positioner">
          <PickerPanel key={directory} {...props} isAgent={isAgent} close={() => setOpen(null)} />
        </Popover.Positioner>
      </Popover.Portal>}
    </Popover.Root>;
  })}</>;
});

function PickerPanel({ directory, value, onChange, isAgent, close, openCodeValue, agent, agents, onAgentChange, terminalIcons }: TerminalModelPickerProps & { isAgent: boolean; close: () => void }) {
  const { t } = useI18n();
  const target = terminalForProvider(value?.providerID);
  const { groups, external, openCode } = useTerminalModels(directory, true, isAgent ? undefined : target);
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const models = useRef<HTMLDivElement>(null);
  const active = groups.find(group => group.id === target && group.available);
  const results = !isAgent && active ? visibleModels([active], target, query) : [];
  const catalog = target === 'opencode' ? openCode : external;
  const needle = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(needle);
  const roles = isAgent && target === 'opencode' && onAgentChange
    ? agents?.filter(item => !item.hidden && isPrimaryMode(item.mode) && matches(`${item.name} ${item.displayName ?? ''}`))
    : undefined;
  const terminals = isAgent ? groups.filter(group => matches(`${group.id} ${group.name}`)) : [];
  const searching = !!needle;
  const pending = isAgent ? external.isPending || openCode.isPending : catalog.isPending;
  const failed = [external, openCode].filter(source => (isAgent || source === catalog) && source.isError);
  const select = (model: ModelOption) => { onChange(model); close(); };
  useLayoutEffect(() => {
    const options = { block: 'nearest', inline: 'nearest' } as const;
    if (!searching) models.current?.querySelector('[aria-pressed=true]')?.scrollIntoView(options);
  }, [active?.id, searching, value?.modelID, value?.providerID, agent]);
  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    const inSearch = event.target === search.current;
    const list = models.current;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = Array.from(list?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? []);
      const index = rows.findIndex(row => row === event.target);
      const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? rows.length - 1 : index - 1;
      event.preventDefault();
      (rows[next] ?? search.current)?.focus();
    } else if (event.key === 'Enter' && inSearch) {
      event.preventDefault();
      list?.querySelector<HTMLButtonElement>('button:not([disabled])')?.click();
    }
  };
  return <Popover.Popup className="yuri-mobile-overlay-surface yuri-popup-surface yuri-terminal-picker" initialFocus={search}
    aria-label={t(isAgent ? 'chat.modelControls.selectAgent' : 'chat.modelControls.selectModel')} onKeyDown={handleKeys}>
    <div className="ytp-search">
      <Icon name="search" />
      <input ref={search} placeholder={t(isAgent ? 'chat.modelControls.searchAgents' : 'chat.modelControls.searchProvidersOrModels')} aria-label={t(isAgent ? 'chat.modelControls.searchAgents' : 'chat.modelControls.searchModels')}
        value={query} onChange={event => setQuery(event.target.value)} />
      {query && <button type="button" aria-label={t('chat.modelControls.clearSearch')} onClick={() => { setQuery(''); search.current?.focus(); }}><Icon name="close" /></button>}
    </div>
    <div className="ytp-columns">
      <div className="ytp-models" ref={models} key={searching ? 'search' : target} role={isAgent ? undefined : 'group'}
        aria-label={isAgent ? undefined : t('multirun.launcher.models.label')}>
        {roles?.map(role => <button key={`role:${role.name}`} type="button" aria-pressed={agent === role.name}
          onClick={() => { onAgentChange?.(role.name); close(); }}>
          <Icon name="robot" /><span>{role.displayName || getAgentDisplayName([], role.name)}</span>
          {agent === role.name && <Icon name="check" />}
        </button>)}
        {isAgent && <div role="group" aria-label={t('layout.mainTab.terminal')}>
          {terminals.map(group => {
            const preferred = group.id === 'opencode'
              ? (openCodeValue && group.models.find(item => item.providerID === openCodeValue.providerID && item.modelID === openCodeValue.modelID)) ?? openCode.data?.defaultModel
              : group.models.find(item => item.modelID === '__default__');
            const model = preferred ?? group.models[0];
            const available = group.available && !!model;
            return <button type="button" key={group.id} disabled={!available} aria-pressed={target === group.id}
              title={group.name} onClick={() => target === group.id ? close() : select(model)}>
              {terminalIcon(group.id, terminalIcons)}<span>{group.name}</span>
              {!available ? <small>{t('common.unavailable')}</small> : target === group.id && <Icon name="check" />}
            </button>;
          })}
        </div>}
        {results.map(model => {
          const current = model.providerID === value?.providerID && model.modelID === value.modelID;
          const name = model.modelID === '__default__' ? t('chat.modelControls.default') : model.name;
          const context = searching || active?.id === 'opencode' ? model.providerName : model.modelID !== '__default__' && model.modelID !== name ? model.modelID : null;
          return <button type="button" key={JSON.stringify([model.providerID, model.modelID])} aria-pressed={current}
            aria-label={`${model.providerName} / ${name}`} title={`${model.providerName} / ${model.modelID === '__default__' ? name : model.modelID}`} onClick={() => select(model)}>
            <span>{name}{context && <small>{context}</small>}</span>
            {current && <Icon name="check" />}
          </button>;
        })}
        {!results.length && !roles?.length && !terminals.length && !failed.length && <p role="status">{pending ? t('common.loading') : t(isAgent ? 'chat.modelControls.emptyAgents' : 'chat.modelControls.noModelsFound')}</p>}
      </div>
    </div>
    {!!failed.length && <div className="ytp-retry" role="status">
      <span>{failed.map(source => source === external ? t('layout.mainTab.terminal') : 'OpenCode').join(' / ')} · {t('common.unavailable')}</span>
      <button type="button" disabled={failed.some(source => source.isRefetching)} onClick={() => {
        for (const source of failed) void source.refetch();
      }}><Icon name="refresh" />{t('chat.history.retry')}</button>
    </div>}
  </Popover.Popup>;
}
