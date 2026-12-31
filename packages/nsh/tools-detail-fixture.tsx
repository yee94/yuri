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
  const executeTool: Row = {
    id: 'code-execute',
    name: 'execute',
    time: { ran: 5000, completed: 8200 },
    state: {
      status: 'completed',
      title: 'Execute',
      input: { code: "return search({ namespace: 'wecom', limit: 20 });" },
      content: [{ type: 'text', text: '{"items":[{"path":"tools.wecom.wecom_send","description":"Send message"}]}' }],
    },
  };
  const skill = { id: 'loaded-skill', name: 'skill', state: { status: 'completed', input: { id: 'fixture-skill' }, content: [{ type: 'text', text: '<skill_content name="fixture-skill">\n# Fixture skill heading\n\nUse **native Markdown** here.\n</skill_content>' }] } };
  const subagent: Row = { id: 'subagent-direct', name: 'subagent', state: { status: 'running', input: { subagent_type: 'platform', description: 'Check release runbook' }, metadata: { sessionID: 'ses_sub_1' } } };
  const failingSubagent: Row = { id: 'subagent-fail', name: 'subagent', state: { status: 'running', input: { subagent_type: 'reviewer', description: 'Trigger host toast only' }, metadata: { sessionID: 'ses_sub_fail' } } };
  const searchTool: Row = {
    id: 'search-files',
    name: 'grep',
    state: {
      status: 'completed',
      input: { pattern: 'openChild', path: '/fixture/packages/nsh', include: '*.tsx' },
      content: [{
        type: 'text',
        text: [
          'Found 3 matches',
          '/fixture/packages/nsh/transcript-tools.tsx:',
          '  Line 42: openChild()',
          '  Line 88: return openChild()',
          '/fixture/packages/nsh/chat-page.tsx:',
          '  Line 120: openChild(target)',
        ].join('\n'),
      }],
    },
  };
  const globTool: Row = {
    id: 'find-files',
    name: 'glob',
    state: {
      status: 'completed',
      input: { pattern: 'packages/nsh/*.tsx', path: '/fixture' },
      content: [{ type: 'text', text: '/fixture/packages/nsh/transcript-tools.tsx\n/fixture/packages/nsh/search-output-inspector.tsx\n' }],
    },
  };
  const listTool: Row = {
    id: 'list-dir',
    name: 'list',
    state: {
      status: 'completed',
      input: { path: '/fixture/packages/nsh' },
      content: [{ type: 'text', text: '/fixture/packages/nsh/\n  ios/\n    App.swift\n  transcript-tools.tsx\n' }],
    },
  };
  const todoTool: Row = { id: 'todo-list', name: 'todowrite', state: { status: 'completed', input: { todos: [
    { id: '1', content: 'Ship fix', status: 'in_progress' },
    { id: '2', content: 'Done item', status: 'completed' },
    { id: '3', content: 'Cancelled item', status: 'cancelled' },
  ] } } };
  const current = signal(true);
  const deferredSkill = signal<Row>({ id: 'deferred', name: 'skill', slim: true, state: { status: 'completed', input: { id: 'fixture-skill' } } });
  let attempts = 0;
  const openedChat = signal('');
  const openedFile = signal('');
  const toastError = signal('');
  const fleetHost = signal('GPU Studio');
  const target = { kind: 'session' as const, id: 'fixture', title: 'Fixture', directory: '/fixture' };
  return <View class="flex-1 bg-background px-3 py-4">
    <NativeToolRow tool={deferredSkill()} target={target} current={current} materializeTool={async () => {
      if (++attempts === 1) throw new Error('fixture unavailable');
      deferredSkill.set({ ...skill, id: 'deferred' });
    }} />
    <NativeToolRow tool={tool()} target={target} current={current} />
    <NativeToolRow tool={{ id: 'fleet-shell', name: 'shell', state: { status: 'completed', input: { command: 'bun /fixture/fleet.mjs binding host-exec', description: 'nvidia-smi' }, output: JSON.stringify({ hostId: fleetHost() ? 'swarm:gpu' : 'self', hostName: fleetHost(), stdout: 'ok' }) } }} target={target} current={current} />
    <NativeToolRow tool={jsonShell} target={target} current={current} />
    <NativeToolRow tool={logShell} target={target} current={current} />
    <NativeToolRow tool={eventShell} target={target} current={current} />
    <NativeToolRow tool={executeTool} target={target} current={current} />
    <NativeToolRow tool={skill} target={target} current={current} />
    <NativeToolRow tool={subagent} target={target} current={current} onOpenChat={next => openedChat.set(`${next.id}:${next.directory}`)} onError={key => toastError.set(key)} />
    <NativeToolRow tool={failingSubagent} target={target} current={current} onOpenChat={() => { throw new Error('synthetic open error'); }} onError={key => toastError.set(key)} />
    <NativeToolRow tool={searchTool} target={target} current={current} onOpenFile={(path, _, line) => openedFile.set(`${path}:${line}`)} onError={key => toastError.set(key)} />
    <NativeToolRow tool={globTool} target={target} current={current} onOpenFile={(path, _, line) => openedFile.set(`${path}:${line}`)} onError={key => toastError.set(key)} />
    <NativeToolRow tool={listTool} target={target} current={current} onOpenFile={(path, _, line) => openedFile.set(`${path}:${line}`)} onError={key => toastError.set(key)} />
    <NativeToolRow tool={todoTool} target={target} current={current} />
    <Text testID="fixture-opened-chat">{`chat:${openedChat()}`}</Text>
    <Text testID="fixture-opened-file">{`file:${openedFile()}`}</Text>
    <Text testID="fixture-toast-error">{`toast:${toastError()}`}</Text>
    <Button testID="replace-tool" onPress={() => tool.set({ id: 'literal-shell', tool: 'shell', state: { status: 'error', input: { command: 'printf replacement' }, metadata: { exitCode: 2 }, error: 'fixture failure' } })}><Text class="text-muted-foreground">Replace fixture tool</Text></Button>
    <Button testID="expire-page" onPress={() => current.set(false)}><Text class="text-muted-foreground">Expire fixture page</Text></Button>
    <Button testID="toggle-host" onPress={() => fleetHost.set(fleetHost() ? '' : 'GPU Studio long device name for training')}><Text>Toggle host</Text></Button>
  </View>;
}
mount(Fixture);
