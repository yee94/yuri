import { effect, List, Scroll, Text, untracked, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { createScopeLane, createStore } from './kit';
import {
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { desktopShowToast } from './desktop-state';
import {
  AGENT_HOST_ACCESS_LEVELS,
  ALIAS_MAX_LENGTH,
  DESCRIPTION_MAX_LENGTH,
  HostProfileRequestError,
  SELF_HOST_ID,
  TAGS_MAX_COUNT,
  TAG_MAX_LENGTH,
  WORKDIR_MAX_LENGTH,
  fetchHostModels,
  formatGpuSummary,
  formatHardwareSummary,
  formatOsName,
  formatTagsInput,
  parseTagsInput,
  probeHostProfile,
  saveHostMetadata,
  summarizeFleetNodeChips,
  validateHostProfileDraft,
  type AgentHostAccess,
  type FleetHostNode,
  type FleetHostSource,
  type HostAnnotations,
  type HostProfileValidationCode,
  type MachineProfile,
} from './desktop-host-profile-core';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';

export type DesktopHostProfileTarget = {
  hostId: string;
  label: string;
  source: FleetHostSource;
  node?: FleetHostNode;
};

const SOURCE_LABEL = {
  local: 'settings.remoteInstances.agentProfile.source.local',
  ssh: 'settings.remoteInstances.agentProfile.source.ssh',
  relay: 'settings.remoteInstances.agentProfile.source.relay',
  direct: 'settings.remoteInstances.agentProfile.source.direct',
} as const;

const ACCESS_LABEL = {
  off: 'settings.remoteInstances.agentProfile.access.off',
  'read-only': 'settings.remoteInstances.agentProfile.access.readOnly',
  delegate: 'settings.remoteInstances.agentProfile.access.delegate',
  full: 'settings.remoteInstances.agentProfile.access.full',
} as const;

const ACCESS_HINT = {
  off: 'settings.remoteInstances.agentProfile.access.hint.off',
  'read-only': 'settings.remoteInstances.agentProfile.access.hint.readOnly',
  delegate: 'settings.remoteInstances.agentProfile.access.hint.delegate',
  full: 'settings.remoteInstances.agentProfile.access.hint.full',
} as const;

export function hostAccessLabel(access: AgentHostAccess): string {
  return t(ACCESS_LABEL[access]);
}

function validationMessage(code: HostProfileValidationCode): string {
  switch (code) {
    case 'alias_invalid':
      return t('settings.remoteInstances.agentProfile.error.aliasInvalid');
    case 'alias_too_long':
      return t('settings.remoteInstances.agentProfile.error.aliasTooLong', { max: ALIAS_MAX_LENGTH });
    case 'tags_too_many':
      return t('settings.remoteInstances.agentProfile.error.tagsTooMany', { max: TAGS_MAX_COUNT });
    case 'tag_too_long':
      return t('settings.remoteInstances.agentProfile.error.tagTooLong', { max: TAG_MAX_LENGTH });
    case 'description_too_long':
      return t('settings.remoteInstances.agentProfile.error.descriptionTooLong', { max: DESCRIPTION_MAX_LENGTH });
    case 'description_invalid':
      return t('settings.remoteInstances.agentProfile.error.descriptionInvalid');
    case 'workdir_too_long':
      return t('settings.remoteInstances.agentProfile.error.workdirTooLong', { max: WORKDIR_MAX_LENGTH });
    case 'workdir_invalid':
      return t('settings.remoteInstances.agentProfile.error.workdirInvalid');
    case 'model_invalid':
      return t('settings.remoteInstances.agentProfile.error.modelInvalid');
    default:
      return t('settings.remoteInstances.agentProfile.error.saveFailed');
  }
}

function requestErrorMessage(err: unknown, fallback: 'saveFailed' | 'probeFailed'): string {
  const code = err instanceof HostProfileRequestError ? err.code : '';
  if (code === 'alias_conflict') return t('settings.remoteInstances.agentProfile.error.aliasConflict');
  if (code === 'unauthorized') return t('settings.remoteInstances.agentProfile.error.unauthorized');
  if (code === 'host_not_found') return t('settings.remoteInstances.agentProfile.error.hostNotFound');
  return fallback === 'probeFailed'
    ? t('settings.remoteInstances.agentProfile.error.probeFailed')
    : t('settings.remoteInstances.agentProfile.error.saveFailed');
}

function machineRows(machine: MachineProfile | null): Array<{ label: string; value: string }> {
  if (!machine) return [];
  const system = [formatOsName(machine.os), machine.osVersion, machine.arch].map(part => part.trim()).filter(Boolean).join(' · ');
  const hardware = formatHardwareSummary({ ...machine, os: '', arch: '', gpus: undefined });
  const rows = [
    { label: t('settings.remoteInstances.agentProfile.machine.os'), value: system },
    { label: t('settings.remoteInstances.agentProfile.machine.hostname'), value: machine.hostname },
    { label: t('settings.remoteInstances.agentProfile.machine.hardware'), value: hardware },
    { label: t('settings.remoteInstances.agentProfile.machine.gpu'), value: formatGpuSummary(machine.gpus) },
    { label: t('settings.remoteInstances.agentProfile.machine.tools'), value: (machine.tools ?? []).join(', ') },
  ];
  return rows.filter(row => row.value.trim().length > 0);
}

/** Single-line, wrap-safe chip row summarizing a host's hardware, alias, tags and non-default access. */
export function DesktopHostProfileChips(props: { node: () => FleetHostNode | undefined; testID?: string }) {
  const p = () => desktopPalette();
  const chips = () => summarizeFleetNodeChips(props.node(), { access: hostAccessLabel });
  return (
    <If when={chips().length > 0}>
      <View testID={props.testID} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
        <Each of={chips()} key={chip => chip}>
          {chip => (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 5,
                backgroundColor: desktopGlassInsetFill(),
                borderWidth: 0.5,
                borderColor: desktopGlassDividerColor(),
              }}
            >
              <Text style={{ fontSize: 10, color: p().mutedForeground, numberOfLines: 1 }}>{chip()}</Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

export function DesktopHostProfileModal(props: {
  accessManagedSeparately?: boolean;
  target: () => DesktopHostProfileTarget | null;
  onClose: () => void;
  onSaved: (hostId: string, annotations: HostAnnotations) => void;
  onProbed?: (hostId: string, machine: MachineProfile | undefined) => void;
}) {
  const p = () => desktopPalette();
  const scopeLane = createScopeLane({ active: () => props.target() !== null, requireLifecycleActive: false });
  const [st, setSt] = createStore({
    access: 'delegate' as AgentHostAccess,
    alias: '',
    tags: '',
    description: '',
    workdir: '',
    model: '',
    models: null as string[] | null,
    loadingModels: false,
    modelsFailed: false,
    machine: null as MachineProfile | null,
    saving: false,
    probing: false,
    error: '',
  });

  effect(() => {
    const target = props.target();
    if (!target) return;
    untracked(() => {
      const node = target.node;
      const defaultAccess: AgentHostAccess = target.hostId === SELF_HOST_ID ? 'full' : 'delegate';
      setSt({
        access: node?.annotations.agentAccess ?? defaultAccess,
        alias: node?.annotations.alias ?? '',
        tags: formatTagsInput(node?.annotations.tags ?? []),
        description: node?.annotations.description ?? '',
        workdir: node?.annotations.defaultWorkdir ?? '',
        model: node?.annotations.defaultModel ?? '',
        models: null,
        loadingModels: false,
        modelsFailed: false,
        machine: node?.machine ?? null,
        saving: false,
        probing: false,
        error: '',
      });
    });
  });

  const busy = () => st.saving() || st.probing();
  const parsedTags = () => parseTagsInput(st.tags());
  const rows = () => machineRows(st.machine());

  async function toggleModels() {
    const target = props.target();
    const lane = scopeLane.lane();
    if (!target || !lane || st.loadingModels()) return;
    if (st.models() !== null) {
      setSt('models', null);
      return;
    }
    setSt({ loadingModels: true, modelsFailed: false });
    try {
      const models = await fetchHostModels(lane.request, target.hostId);
      if (lane.current() && props.target() === target) setSt({ models, loadingModels: false });
    } catch {
      if (lane.current() && props.target() === target) setSt({ modelsFailed: true, loadingModels: false });
    }
  }

  async function save() {
    const target = props.target();
    const lane = scopeLane.lane();
    if (!target || !lane || busy()) return;
    const validation = validateHostProfileDraft({
      alias: st.alias(),
      tags: parsedTags(),
      description: st.description(),
      agentAccess: st.access(),
      defaultWorkdir: st.workdir(),
      defaultModel: st.model(),
    }, target.node?.annotations);
    if (!validation.ok) {
      setSt('error', validationMessage(validation.code));
      return;
    }
    setSt({ saving: true, error: '' });
    try {
      const patch = { ...validation.patch };
      if (props.accessManagedSeparately) delete patch.agentAccess;
      const saved = await saveHostMetadata(lane.request, target.hostId, patch);
      if (!lane.current()) return;
      setSt('saving', false);
      props.onSaved(saved.hostId, saved.annotations);
      desktopShowToast(t('settings.remoteInstances.agentProfile.toast.saved'), 'success');
      props.onClose();
    } catch (err) {
      if (!lane.current()) return;
      setSt({ saving: false, error: requestErrorMessage(err, 'saveFailed') });
    }
  }

  async function reprobe() {
    const target = props.target();
    const lane = scopeLane.lane();
    if (!target || !lane || busy()) return;
    setSt({ probing: true, error: '' });
    try {
      const result = await probeHostProfile(lane.request, target.hostId);
      if (!lane.current()) return;
      setSt({ probing: false, machine: result.machine ?? st.machine() });
      props.onProbed?.(result.hostId, result.machine);
      desktopShowToast(t('settings.remoteInstances.agentProfile.toast.probed'), 'success');
    } catch (err) {
      if (!lane.current()) return;
      setSt({ probing: false, error: requestErrorMessage(err, 'probeFailed') });
    }
  }

  const inputBoxStyle = (height: number) => ({
    minHeight: height,
    borderRadius: 8,
    borderWidth: 0.5,
    borderColor: desktopGlassDividerColor(),
    backgroundColor: desktopGlassInsetFill(),
    paddingHorizontal: 10,
    justifyContent: 'center' as const,
  });

  const fieldLabel = (label: string) => (
    <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground }}>{label}</Text>
  );
  const fieldHint = (hint: string) => (
    <Text style={{ fontSize: 11, color: p().mutedForeground }}>{hint}</Text>
  );

  return (
    <DesktopModalOverlay
      testID="desktop-host-profile-dialog"
      open={() => props.target() !== null}
      onClose={() => { if (!busy()) props.onClose(); }}
      zIndex={96}
      padding={28}
    >
      {() => (
        <View
          style={{
            ...desktopGlassModalStyle(18),
            width: 520,
            maxWidth: '94%',
            maxHeight: '92%',
            overflow: 'hidden',
            flexDirection: 'column',
          }}
        >
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              paddingHorizontal: 20,
              paddingTop: 16,
              paddingBottom: 10,
              flexShrink: 0,
            }}
          >
            <Text
              style={{
                fontSize: 15,
                fontWeight: '600',
                color: p().foreground,
                flexShrink: 1,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {props.target()?.label ?? ''}
            </Text>
            <If when={props.target() !== null}>
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1,
                  borderRadius: 5,
                  backgroundColor: desktopGlassActiveFill(),
                  flexShrink: 0,
                }}
              >
                <Text style={{ fontSize: 10, fontWeight: '500', color: p().foreground }}>
                  {t(SOURCE_LABEL[props.target()?.source ?? 'direct'])}
                </Text>
              </View>
            </If>
            <View style={{ flex: 1 }} />
            <Button
              testID="desktop-host-profile-close"
              accessibilityLabel={t('mobile.surface.closeAria')}
              disabled={busy()}
              style={{ ...desktopIconButtonStyle('ghost', 'sm'), ...desktopSpringTransition() }}
              hoverStyle={desktopCloseButtonHoverStyle(true)}
              activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
              onPress={props.onClose}
            >
              <Icon name="close" size={14} color={p().mutedForeground} />
            </Button>
          </View>

          <Scroll
            style={{ flexShrink: 1, maxHeight: 560 }}
            contentStyle={{ paddingHorizontal: 20, paddingBottom: 16, gap: 14 }}
          >
            <View
              testID="desktop-host-profile-machine"
              style={{
                borderRadius: 10,
                borderWidth: 0.5,
                borderColor: desktopGlassDividerColor(),
                backgroundColor: desktopGlassInsetFill(),
                paddingHorizontal: 12,
                paddingVertical: 10,
                gap: 8,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Text style={{ fontSize: 12.5, fontWeight: '600', color: p().foreground }}>
                  {t('settings.remoteInstances.agentProfile.machine.title')}
                </Text>
                <Button
                  testID="desktop-host-profile-reprobe"
                  disabled={busy()}
                  style={{ ...desktopButtonStyle('secondary', 'sm'), opacity: busy() ? 0.45 : 1 }}
                  hoverStyle={busy() ? undefined : desktopButtonHoverStyle('secondary')}
                  activeStyle={busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={() => { void reprobe(); }}
                >
                  <If
                    when={st.probing()}
                    else={() => <Icon name="refresh" size={12} color={p().mutedForeground} />}
                  >
                    <DesktopSpinner name="refresh" size={12} color={p().mutedForeground} spinning />
                  </If>
                  <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground }}>
                    {st.probing()
                      ? t('settings.remoteInstances.agentProfile.machine.probing')
                      : t('settings.remoteInstances.agentProfile.machine.reprobe')}
                  </Text>
                </Button>
              </View>
              <If
                when={rows().length > 0}
                else={() => (
                  <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                    {t('settings.remoteInstances.agentProfile.machine.empty')}
                  </Text>
                )}
              >
                <View style={{ gap: 5 }}>
                  <Each of={rows()} key={row => row.label}>
                    {row => (
                      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
                        <Text style={{ width: 92, fontSize: 11.5, color: p().mutedForeground, flexShrink: 0 }}>
                          {row().label}
                        </Text>
                        <Text style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: p().foreground }}>
                          {row().value}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>

            <If when={!props.accessManagedSeparately}>
              <View style={{ gap: 6 }}>
                {fieldLabel(t('settings.remoteInstances.agentProfile.access.label'))}
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  <Each of={AGENT_HOST_ACCESS_LEVELS} key={level => level}>
                    {level => {
                      const selected = () => st.access() === level();
                      return (
                        <Button
                          testID={`desktop-host-profile-access-${level()}`}
                          role="radio"
                          accessibilityState={{ checked: selected() }}
                          disabled={st.saving()}
                          style={{
                            ...desktopButtonStyle(selected() ? 'solid' : 'secondary', 'sm'),
                            flex: 1,
                            justifyContent: 'center',
                            opacity: st.saving() ? 0.45 : 1,
                          }}
                          hoverStyle={st.saving() ? undefined : desktopButtonHoverStyle(selected() ? 'solid' : 'secondary')}
                          activeStyle={st.saving() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                          onPress={() => setSt({ access: level(), error: '' })}
                        >
                          <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().foreground, numberOfLines: 1 }}>
                            {t(ACCESS_LABEL[level()])}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
                {fieldHint(t(ACCESS_HINT[st.access()]))}
              </View>
            </If>

            <View style={{ gap: 4 }}>
              {fieldLabel(t('settings.remoteInstances.agentProfile.alias.label'))}
              <View style={inputBoxStyle(32)}>
                <Input
                  testID="desktop-host-profile-alias"
                  value={st.alias()}
                  disabled={st.saving()}
                  onChange={e => setSt({ alias: e.value, error: '' })}
                  onSubmit={() => { void save(); }}
                  placeholder={t('settings.remoteInstances.agentProfile.alias.placeholder')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  accessibilityLabel={t('settings.remoteInstances.agentProfile.alias.label')}
                  style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                />
              </View>
              {fieldHint(t('settings.remoteInstances.agentProfile.alias.hint'))}
            </View>

            <View style={{ gap: 4 }}>
              {fieldLabel(t('settings.remoteInstances.agentProfile.tags.label'))}
              <View style={inputBoxStyle(32)}>
                <Input
                  testID="desktop-host-profile-tags"
                  value={st.tags()}
                  disabled={st.saving()}
                  onChange={e => setSt({ tags: e.value, error: '' })}
                  onSubmit={() => { void save(); }}
                  placeholder={t('settings.remoteInstances.agentProfile.tags.placeholder')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  accessibilityLabel={t('settings.remoteInstances.agentProfile.tags.label')}
                  style={{ fontSize: 12.5, color: p().foreground }}
                />
              </View>
              <If
                when={parsedTags().length > 0}
                else={() => fieldHint(t('settings.remoteInstances.agentProfile.tags.hint'))}
              >
                <View testID="desktop-host-profile-tags-preview" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5 }}>
                  <Each of={parsedTags()} key={tag => tag}>
                    {tag => (
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                          borderRadius: 5,
                          backgroundColor: desktopGlassActiveFill(),
                        }}
                      >
                        <Text style={{ fontSize: 10.5, fontWeight: '500', color: p().foreground }}>{tag()}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>

            <View style={{ gap: 4 }}>
              {fieldLabel(t('settings.remoteInstances.agentProfile.description.label'))}
              <View style={{ ...inputBoxStyle(76), justifyContent: 'flex-start', paddingVertical: 6 }}>
                <Input
                  testID="desktop-host-profile-description"
                  multiline
                  value={st.description()}
                  disabled={st.saving()}
                  onChange={e => setSt({ description: e.value, error: '' })}
                  placeholder={t('settings.remoteInstances.agentProfile.description.placeholder')}
                  accessibilityLabel={t('settings.remoteInstances.agentProfile.description.label')}
                  style={{ fontSize: 12.5, color: p().foreground, minHeight: 60 }}
                />
              </View>
            </View>

            <View style={{ gap: 4 }}>
              {fieldLabel(t('settings.remoteInstances.agentProfile.workdir.label'))}
              <View style={inputBoxStyle(32)}>
                <Input
                  testID="desktop-host-profile-workdir"
                  value={st.workdir()}
                  disabled={st.saving()}
                  onChange={e => setSt({ workdir: e.value, error: '' })}
                  onSubmit={() => { void save(); }}
                  placeholder={t('settings.remoteInstances.agentProfile.workdir.placeholder')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  accessibilityLabel={t('settings.remoteInstances.agentProfile.workdir.label')}
                  style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                />
              </View>
              {fieldHint(t('settings.remoteInstances.agentProfile.workdir.hint'))}
            </View>

            <View style={{ gap: 4 }}>
              {fieldLabel(t('settings.remoteInstances.agentProfile.model.label'))}
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <View style={{ ...inputBoxStyle(32), flex: 1, minWidth: 0 }}>
                  <Input
                    testID="desktop-host-profile-model"
                    value={st.model()}
                    disabled={st.saving()}
                    onChange={e => setSt({ model: e.value, error: '' })}
                    onSubmit={() => { void save(); }}
                    placeholder="providerID/modelID"
                    autoCapitalize="none"
                    autoCorrect={false}
                    accessibilityLabel={t('settings.remoteInstances.agentProfile.model.label')}
                    style={{ fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                  />
                </View>
                <Button
                  testID="desktop-host-profile-model-select"
                  disabled={st.saving() || st.loadingModels()}
                  style={desktopButtonStyle('secondary', 'sm')}
                  hoverStyle={desktopButtonHoverStyle('secondary')}
                  onPress={() => { void toggleModels(); }}
                >
                  <If when={st.loadingModels()}><DesktopSpinner name="refresh" size={12} color={p().mutedForeground} spinning /></If>
                  <Text style={{ fontSize: 11.5, color: p().foreground }}>
                    {st.models() === null ? t('chat.modelControls.selectModel') : t('mobile.surface.closeAria')}
                  </Text>
                </Button>
              </View>
              {fieldHint(t('settings.remoteInstances.agentProfile.model.hint'))}
              <If when={st.modelsFailed()}>{fieldHint(t('chat.modelControls.loadFailed'))}</If>
              <If when={st.models()?.length === 0}>{fieldHint(t('chat.modelControls.emptyCatalog'))}</If>
              <If when={(st.models()?.length ?? 0) > 0}>
                <List each={st.models() ?? []} keyExtractor={model => model} style={{ height: Math.min(st.models()?.length ?? 0, 5) * 30 }}>
                  {model => (
                    <Button
                      disabled={st.saving()}
                      style={{ ...desktopButtonStyle('ghost', 'sm'), height: 30, justifyContent: 'flex-start' }}
                      hoverStyle={desktopButtonHoverStyle('ghost')}
                      onPress={() => setSt({ model: model(), models: null, error: '' })}
                    >
                      <Text style={{ fontSize: 12, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>{model()}</Text>
                    </Button>
                  )}
                </List>
              </If>
            </View>

            <If when={st.error().length > 0}>
              <Text testID="desktop-host-profile-error" style={{ fontSize: 11.5, color: p().error }}>
                {st.error()}
              </Text>
            </If>
          </Scroll>

          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 8,
              paddingHorizontal: 20,
              paddingVertical: 12,
              borderTopWidth: 0.5,
              borderTopColor: desktopGlassDividerColor(),
              flexShrink: 0,
            }}
          >
            <Button
              testID="desktop-host-profile-cancel"
              disabled={busy()}
              style={{ ...desktopButtonStyle('secondary', 'sm'), opacity: busy() ? 0.45 : 1 }}
              hoverStyle={busy() ? undefined : desktopButtonHoverStyle('secondary')}
              activeStyle={busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={props.onClose}
            >
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('settings.common.actions.cancel')}
              </Text>
            </Button>
            <Button
              testID="desktop-host-profile-save"
              disabled={busy()}
              style={{ ...desktopButtonStyle('solid', 'sm'), opacity: busy() ? 0.45 : 1 }}
              hoverStyle={busy() ? undefined : desktopButtonHoverStyle('solid')}
              activeStyle={busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={() => { void save(); }}
            >
              <If when={st.saving()}>
                <DesktopSpinner name="refresh" size={12} color={p().foreground} spinning />
              </If>
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('desktopHostSwitcher.actions.save')}
              </Text>
            </Button>
          </View>
        </View>
      )}
    </DesktopModalOverlay>
  );
}
