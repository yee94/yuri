import { cleanup, effect, keymap, mount, signal, Text, View } from 'nsh';
import { Input, Popover } from 'nsh/base';
import { ChatModels } from '../chat-models';
import { desktopGlassPopoverStyle, DESKTOP_GLASS_POPOVER_TRANSITION, DESKTOP_GLASS_POPOVER_FADE_CLASS } from '../desktop-theme';

// The native host has no web-host bridge. Supply the catalog directly so this
// exercises the actual AppKit panel and search editor without a live account.
mount(() => {
  const active = signal(false), leader = signal(false), draft = signal('');
  const providers = [{ id: 'test', name: 'Test', models: { gpt: { id: 'gpt', name: 'GPT' } } }];
  const source = {
    providers: () => providers,
    selected: () => ({ providerID: 'test', modelID: 'gpt' }),
    request: async () => ({}),
    onSelect: () => active.set(false),
  };
  cleanup(keymap.bind('ctrl+x', () => leader.set(true), { when: 'always', overFocused: true }));
  effect(() => {
    if (!leader()) return;
    cleanup(keymap.bind('m', () => {
      leader.set(false);
      setTimeout(() => active.set(true), 0);
    }, { when: 'always', overFocused: true }));
  });
  return (
    <View style={{ flex: 1, justifyContent: 'flex-end', padding: 60 }}>
      <Input testID="composer" multiline autoFocus value={draft()} onChange={e => draft.set(e.value)} style={{ height: 48 }} />
      <If when={leader()}><View focusable ref={node => node?.focus()} style={{ height: 30 }}><Text>Leader</Text></View></If>
      <Popover
        placement="top" align="end" open={active()} onOpenChange={e => active.set(e.open)}
        popupStyle={{ ...desktopGlassPopoverStyle(18), width: 388, height: 390, ...DESKTOP_GLASS_POPOVER_TRANSITION }}
        popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS} popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
        trigger={<View style={{ width: 120, height: 32 }}><Text>Models</Text></View>}
      >
        <View style={{ flex: 1 }}>
          <ChatModels active={active} controlled={source} embedded onDone={() => active.set(false)} />
        </View>
      </Popover>
    </View>
  );
});
