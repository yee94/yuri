import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeToolRow } from './transcript-tools';
import { language } from './i18n';
import type { Row } from './model';

language.set('en-US');
function Fixture() {
  const tool = signal<Row>({ id: 'literal-shell', name: 'shell', time: { ran: 1000, completed: 12400 }, state: { status: 'completed', input: { command: 'printf **literal**', timeout: 5000 }, content: [{ type: 'text', text: '**literal output**\n' }] } });
  const jsonShell: Row = {
    id: 'json-shell',
    name: 'shell',
    time: { ran: 2000, completed: 2400 },
    state: {
      status: 'completed',
      input: { command: 'curl -sS \\\n  https://example.invalid/status' },
      content: [{ type: 'text', text: '{"state":"running","tmux":"opencode-123","pid":42819,"ok":false}\n\nExit code: 75\n' }],
    },
  };
  const logShell: Row = {
    id: 'log-shell',
    name: 'bash',
    time: { ran: 3000, completed: 4800 },
    state: {
      status: 'completed',
      metadata: { exitCode: 1 },
      input: { command: 'bun run test:ui' },
      content: [{
        type: 'text',
        text: [
          `RUN  v4.1.11 /fixture/${'long-directory/'.repeat(16)}end-of-line`,
          '✓ src/alpha.test.ts (3 tests) 12ms',
          '✓ src/beta.test.ts (2 tests) 8ms',
          '❯ src/gamma.test.ts (1 test)',
          'stdout | gamma setup complete',
          '× src/gamma.test.ts > renders shell badge',
          'AssertionError: expected 75 to equal 0',
          ...Array.from({ length: 20 }, (_, index) => `stdout | fixture line ${index + 1}`),
          'Tests  1 failed | 5 passed (6)',
        ].join('\n'),
      }],
    },
  };
  const eventShell: Row = {
    id: 'event-shell',
    name: 'shell',
    state: {
      status: 'completed',
      input: { command: 'tail build-events.jsonl' },
      content: [{ type: 'text', text: [
        'Latest build events',
        '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","tool_name":"load_fixture"}}',
        '{"event":"step_update","step_update":{"step_index":2,"state":"ERROR","tool_name":"run_tests"}}',
      ].join('\n') }],
    },
  };
  const skill = { id: 'loaded-skill', name: 'skill', state: { status: 'completed', input: { id: 'fixture-skill' }, content: [{ type: 'text', text: '<skill_content name="fixture-skill">\n# Fixture skill heading\n\nUse **native Markdown** here.\n</skill_content>' }] } };
  const current = signal(true);
  return <View class="flex-1 bg-background px-3 py-4">
    <NativeToolRow tool={tool()} target={{ kind: 'session', id: 'fixture', title: 'Fixture', directory: '/fixture' }} current={current} />
    <NativeToolRow tool={jsonShell} target={{ kind: 'session', id: 'fixture', title: 'Fixture', directory: '/fixture' }} current={current} />
    <NativeToolRow tool={logShell} target={{ kind: 'session', id: 'fixture', title: 'Fixture', directory: '/fixture' }} current={current} />
    <NativeToolRow tool={eventShell} target={{ kind: 'session', id: 'fixture', title: 'Fixture', directory: '/fixture' }} current={current} />
    <NativeToolRow tool={skill} target={{ kind: 'session', id: 'fixture', title: 'Fixture', directory: '/fixture' }} current={current} />
    <Button testID="replace-tool" onPress={() => tool.set({ id: 'literal-shell', tool: 'shell', state: { status: 'error', input: { command: 'printf replacement' }, metadata: { exitCode: 2 }, error: 'fixture failure' } })}><Text class="text-muted-foreground">Replace fixture tool</Text></Button>
    <Button testID="expire-page" onPress={() => current.set(false)}><Text class="text-muted-foreground">Expire fixture page</Text></Button>
  </View>;
}
mount(Fixture);
