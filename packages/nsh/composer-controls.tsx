import { computed, effect, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { createActive, createStore } from './kit';
import { t } from './i18n';
import type { Row } from './model';
import type { ReferenceScope } from './composer-references';
import type { NativeReferenceKeyboard } from './composer-reference-keyboard-native';
import { nativeCommandRows, type NativeCommandContext } from './composer-commands-model';
import { nativeAutocompleteSurface } from './composer-surface';
import { androidFloatingSurface } from './glass-surface';
import { referenceDescriptionStyle, referenceTitleStyle } from './composer-references-presentation';
import { NativeAutocompleteList, NativeAutocompleteRowText } from './composer-references-controls';

/** Presence-owned slash list; the input adapter owns trigger, scope, keys, focus and IME. */
export function NativeCommandSuggestions(props: { scope: ReferenceScope; keyboard: NativeReferenceKeyboard; commands: Row[]; loadCommands: () => Promise<void>; maxHeight?: number; context?: NativeCommandContext }) {
  const [status, setStatus] = createStore({ failure: false, loading: false }), retry = signal(0), alive = createActive(() => true, false);
  let attempted = false, flight = false;
  const query = () => props.keyboard.commandTrigger()?.query ?? '';
  effect(() => {
    retry();
    if (attempted || flight) return;
    attempted = flight = true;
    untracked(() => setStatus('loading', true));
    void props.loadCommands().then(() => { if (alive()) setStatus('failure', false); }, () => { if (alive()) setStatus('failure', true); }).finally(() => { flight = false; if (alive()) setStatus('loading', false); });
  });
  const rows = computed(() => nativeCommandRows(props.commands, query(), props.scope, t, props.context));
  effect(() => { props.keyboard.commandCore.rows({ scope: props.scope, query: query() }, rows(), status.loading()); });
  return <View testID="command-suggestions" style={{ ...nativeAutocompleteSurface, ...androidFloatingSurface(), paddingVertical: 4 }}>
    <If when={status.failure()}><Button testID="command-retry" class="min-h-8 px-3 py-1" onPress={() => { if (!flight) { attempted = false; retry.set(retry() + 1); } }}><Text class="text-xs text-muted-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
    <NativeAutocompleteList testID="command-list" rows={rows()} active={() => props.keyboard.commandState()} maxHeight={props.maxHeight} rowTestID={row => `command-${row.command.name}`} onSelect={row => props.keyboard.chooseCommand(row.presentation.id)}>{row => <>
      <View class="flex-row items-center gap-2"><NativeAutocompleteRowText value={row().presentation.title} query={query()} /><Text class="text-muted-foreground" style={{ ...referenceDescriptionStyle, numberOfLines: 1 }}>{row().presentation.badge}</Text></View>
      <If when={!!row().presentation.subtitle}><NativeAutocompleteRowText description value={row().presentation.subtitle!} query={query()} /></If>
    </>}</NativeAutocompleteList>
    <If when={!status.loading() && !rows().length && !status.failure()}><Text class="px-3 py-2 text-muted-foreground" style={referenceTitleStyle}>{t('chat.commandAutocomplete.empty')}</Text></If>
  </View>;
}
