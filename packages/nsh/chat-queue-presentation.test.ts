import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import ts from 'typescript';

const directory = path.dirname(fileURLToPath(import.meta.url));
let temporary: string, fixture: string;
beforeAll(() => {
  temporary = mkdtempSync(path.join(tmpdir(), 'nsh-queue-presentation-'));
  fixture = path.join(temporary, 'App.tsx');
  writeFileSync(fixture, `import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeChatQueue } from ${JSON.stringify(path.join(directory, 'chat-queue.tsx'))};
import { NativeGoalRow } from ${JSON.stringify(path.join(directory, 'chat-goal.tsx'))};
import { language } from ${JSON.stringify(path.join(directory, 'i18n.ts'))};
const inbox = signal([
  { id: 'one', delivery: 'queue', payload: { text: 'First preview line\\nSecond line stays in the full payload' } },
  { id: 'two', delivery: 'queue', payload: { text: 'See [\u2003attachment.txt] next', files: [{name:'attachment.txt'}] } },
  { id: 'three', delivery: 'steer', payload: { text: '[/fixture/upload copy.png] Steering input', files: [{name:'image-1.png', source:{type:'uri', uri:'file:///fixture/upload%20copy.png'}}] } },
]);
const height = signal(0), hasGoal = signal(true), details = signal(false), error = signal(''), draft = signal('');
const compaction = signal(false);
const pending = { id: 'pending', delivery: 'queue', payload: { text: 'Long queue preview '.repeat(25) + '\\r\\nSecond authored line' } };
const pendingInboxAdmission = signal(null);
language.set('en');
const goal = { id:'goal', objective:'A very long first Goal line which must truncate before actions\\nFull second Goal line', status:'active', rounds:1, maxRounds:50 };
const owner = {state:()=>({goal, busy:false, readError:null, actionError:null}),controller:{scope:{sessionID:'fixture'},toggle:async()=> 'acknowledged'}};
const chat = {inbox,pendingInboxAdmission,queueError:error,active:()=>true,queueBusy:()=>'',sending:()=>false,compactionBarrier:compaction,editInbox:async()=>true,steerInbox:async()=>true,cancelInbox:async()=>true};
mount(() => <View class="flex-1 p-3">
  <Button testID="clear-queue" onPress={()=>inbox.set([])}><Text>Clear queue fixture</Text></Button>
  <Button testID="quoted-queue" onPress={()=>inbox.set([
    { id: 'four', delivery: 'queue', payload: { text: 'Quoted from the conversation:\\n\\n> cited line\\n\\nFollow-up body' } },
    { id: 'five', delivery: 'queue', payload: { text: 'Quoted from the conversation:\\n\\n> quote only line' } },
  ])}><Text>Quoted queue fixture</Text></Button>
  <Button testID="hide-goal" onPress={()=>hasGoal.set(false)}><Text>Hide Goal fixture</Text></Button>
  <Button testID="queue-error" onPress={()=>error.set('Synthetic queue failure')}><Text>Queue error fixture</Text></Button>
  <Button testID="queue-compact" onPress={()=>compaction.set(true)}><Text>Start compaction</Text></Button>
  <Button testID="queue-locale" onPress={()=>language.set('zh-CN')}><Text>中文</Text></Button>
 <Button testID="edit-draft" onPress={()=>draft.set(draft()+'x')}><Text>Edit unrelated draft</Text></Button>
 <Button testID="stage-queue" onPress={()=>{inbox.set([]);pendingInboxAdmission.set(pending);}}><Text>Stage queue fixture</Text></Button>
 <Button testID="confirm-queue" onPress={()=>{inbox.set([{...pending}]);pendingInboxAdmission.set(null);}}><Text>Confirm queue fixture</Text></Button>
  <Text testID="fixture-draft">{draft()}</Text>
  <Text>height:{height()}</Text>
  <View onLayout={event=>height.set(event.bounds.size.height)}><NativeChatQueue chat={chat} trailingVisible={hasGoal()} trailing={<NativeGoalRow owner={owner} enabled active open={details()} onOpenChange={details.set} />} /></View>
</View>);
`);
});
afterAll(() => { if (temporary) rmSync(temporary, { recursive: true, force: true }); });

function run(steps: string[], native?: { platform: 'ios' | 'android'; device: string }) {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture, ...(native ? ['--target', native.platform, '--device', native.device, '--release'] : [])], { cwd: directory, encoding: 'utf8', timeout: native ? 60_000 : 30_000, input: steps.join('\n') });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

test('the production composer keeps Changes/Tasks above the shared queue/Goal shell, then the single glass editor', () => {
  const source = ts.createSourceFile('chat-page.tsx', readFileSync(path.join(directory, 'chat-page.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const elements: ts.JsxSelfClosingElement[] = [];
  let editor = -1;
  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) && ['NativeComposerChanges', 'NativeComposerTasks', 'NativeChatQueue'].includes(node.tagName.getText(source))) elements.push(node);
    if (ts.isJsxOpeningElement(node) && node.tagName.getText(source) === 'NativeSessionComposer') editor = node.pos;
    ts.forEachChild(node, visit);
  };
  visit(source);
  const sessionElements = elements.filter(node => node.tagName.getText(source) !== 'NativeChatQueue' || node.attributes.properties.some(prop => ts.isJsxAttribute(prop) && prop.name.getText(source) === 'trailing'));
  expect(sessionElements.map(node => node.tagName.getText(source))).toEqual(['NativeComposerChanges', 'NativeComposerTasks', 'NativeChatQueue']);
  expect(sessionElements[0].pos).toBeLessThan(sessionElements[1].pos);
  expect(sessionElements[1].pos).toBeLessThan(sessionElements[2].pos);
  expect(sessionElements[2].pos).toBeLessThan(editor);
  const trailing = sessionElements[2].attributes.properties.find(prop => ts.isJsxAttribute(prop) && prop.name.getText(source) === 'trailing');
  expect(trailing?.getText(source)).toContain('<NativeGoalRow');
});

test('the mobile queue/Goal shell docks behind the composer and always reserves the 16pt overlap spacer', () => {
  const source = readFileSync(path.join(directory, 'chat-queue.tsx'), 'utf8');
  const mobileBranch = source.slice(source.indexOf('  return <If when={hasQueue() || !!props.trailingVisible}>'));
  expect(mobileBranch).toContain('rounded-t-2xl bg-card/85');
  expect(mobileBranch).toContain('border border-b-0 border-border/50');
  expect(mobileBranch).toContain('marginBottom: -16');
  expect(mobileBranch).toContain('<View testID="chat-queue-dock-overlap" accessible={false} style={{ height: 16, pointerEvents: \'none\' }} />');
  expect(mobileBranch).not.toContain('<If when={hasQueue()}><View accessible={false} style={{ height: 16');
});

test.each([320, 375, 402, 768, 1024])('native mobile/iPad queue and Goal share one compact shell at %ipt, with a one-line preview and no extra queue heading', width => {
  run([
    `await app.setViewport(${width},874);`,
    'await app.waitFor("id:chat-queue-shell");',
    'expect(app.count("id:chat-queue-shell >> id:chat-goal-row")).toBe(1);',
    'expect(app.count("id:chat-queue-shell >> id:chat-queue")).toBe(1);',
    'expect(app.count("id:chat-queue-goal-divider")).toBe(1);',
    'await app.setColorScheme("dark");',
    'expect(app.count("id:chat-queue-shell >> id:chat-goal-row")).toBe(1);',
    'expect(app.enabled("id:queue-edit-one")).toBe(true);',
    'await app.setColorScheme("light");',
    'expect(app.count("id:chat-queue-shell >> id:chat-goal-row")).toBe(1);',
    'expect(app.texts()).toContain("First preview line...");',
    'expect(app.texts()).not.toContain("Second line stays in the full payload");',
    'expect(app.shows("id:queue-row-two >> id:queue-reference-attachment")).toBe(true);',
    'expect(app.shows("id:queue-row-three >> id:queue-reference-image")).toBe(true);',
    'expect(app.texts()).toContain("attachment.txt");',
    'expect(app.texts()).toContain("image-1.png");',
    'expect(app.texts().some(text=>text.includes("/fixture/upload"))).toBe(false);',
    'expect(app.shows("id:queue-steering-three")).toBe(true);',
    'expect(app.shows("id:queue-steer-three")).toBe(false);',
    'expect(app.enabled("id:queue-edit-one")).toBe(true);',
    'expect(app.enabled("id:queue-remove-three")).toBe(true);',
    'await app.waitUntil(()=>Number(app.texts().find(text=>text.startsWith("height:")).slice(7))>0);',
    'expect(Number(app.texts().find(text=>text.startsWith("height:")).slice(7)) <= 160).toBe(true);',
    'for(let i=0;i<50;i++) await app.press("id:edit-draft");',
    'expect(app.count("id:chat-queue-shell")).toBe(1);',
    'expect(app.count("id:chat-goal-panel")).toBe(0);',
    'await app.press("id:clear-queue");',
    'expect(app.count("id:chat-queue")).toBe(0);',
    'expect(app.count("id:chat-queue-goal-divider")).toBe(0);',
    'expect(app.count("id:chat-queue-shell >> id:chat-goal-row")).toBe(1);',
    'const goalOnlyOverlap = app.layout("id:chat-queue-dock-overlap"), goalOnlyRow = app.layout("id:chat-goal-row");',
    'expect(goalOnlyOverlap.height).toBe(16);',
    'expect(goalOnlyRow.y + goalOnlyRow.height).toBeLessThanOrEqual(goalOnlyOverlap.y);',
    'await app.press("id:hide-goal");',
    'expect(app.count("id:chat-queue-shell")).toBe(0);',
    'await app.press("id:queue-error");',
    'expect(app.shows("text:Queue operation failed.")).toBe(false);',
    'expect(app.shows("text:Synthetic queue failure")).toBe(false);',
    'expect(app.count("id:chat-queue-shell")).toBe(0);',
  ]);
}, 40_000);

test('a pending queue preview and localized status share one line before and after confirmation', () => {
  const ios = process.env.NSH_QUEUE_IOS_DEVICE, android = process.env.NSH_QUEUE_ANDROID_DEVICE;
  const native = ios ? { platform: 'ios' as const, device: ios } : android ? { platform: 'android' as const, device: android } : undefined;
  run([
    ...(!native ? ['await app.setViewport(320,874);'] : []),
    'await app.press("id:stage-queue");',
    'await app.waitFor("id:queue-queuing-pending");',
    'const row = "id:queue-row-pending", preview = "id:queue-preview-pending";',
    'const height = app.layout(row).height;',
    'expect(app.layout(preview).height).toBeLessThanOrEqual(20);',
    'expect(app.shows("text:Second authored line")).toBe(false);',
    'await app.press("id:queue-locale");',
    'await app.waitFor("text:正在入队…");',
    'await app.press("id:confirm-queue");',
    'await app.waitFor("id:queue-edit-pending");',
    'expect(app.count(row)).toBe(1);',
    'expect(app.layout(row).height).toBe(height);',
    'expect(app.layout(preview).height).toBeLessThanOrEqual(20);',
  ], native);
}, 75_000);

test('pending-compaction and queue failures use the current locale', () => {
  run([
    'await app.waitFor("id:queue-steering-three");',
    'await app.press("id:queue-compact");',
    'await app.waitFor("id:queue-compacting-one");',
    'expect(app.shows("id:queue-steer-one")).toBe(false);',
    'expect(app.texts()).toContain("Waiting for compaction");',
    'await app.press("id:queue-locale");',
    'expect(app.texts()).toContain("等待压缩完成");',
    'expect(app.texts()).not.toContain("Waiting for compaction");',
    'await app.press("id:queue-error");',
    'expect(app.texts()).not.toContain("队列操作失败。");',
    'expect(app.texts()).not.toContain("Queue operation failed.");',
    'expect(app.texts()).not.toContain("Synthetic queue failure");',
  ]);
}, 40_000);

test('quoted queue items unwrap the conversation quote header for preview', () => {
  run([
    'await app.waitFor("id:quoted-queue");',
    'await app.press("id:quoted-queue");',
    'await app.waitFor("id:queue-row-four");',
    'expect(app.texts()).toContain("Follow-up body");',
    'expect(app.texts()).toContain("quote only line");',
    'expect(app.texts().some(text=>text.includes("Quoted from the conversation:"))).toBe(false);',
  ]);
}, 40_000);

test('desktop queue renders a tucked Liquid Glass tray behind the composer by default and supports undocked mode', () => {
  type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  const transpile = (file: string) => ts.transpileModule(readFileSync(path.join(directory, file), 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' },
  }).outputText;
  const loadDesktopQueue = (os: 'macos' | 'windows' | 'ios', scheme: 'dark' | 'light', opts?: { desktop?: boolean }) => {
    const plat = { os, desktop: opts?.desktop ?? os !== 'ios' };
    const cleanups: Array<() => void> = [];
    const hapticsImpact = vi.fn();
    const makeSignal = <T,>(initial: T) => {
      let value = initial;
      return Object.assign(() => value, { set(next: T) { value = next; } });
    };
    const nshStub = {
      batch: (fn: () => void) => fn(),
      cleanup: (fn: () => void) => { cleanups.push(fn); },
      colorScheme: () => scheme,
      computed: <T,>(fn: () => T) => fn,
      effect: (fn: () => void) => fn(),
      lifecycle: () => 'active',
      Overlay: 'Overlay',
      platform: plat,
      reduceMotion: () => false,
      Scroll: 'Scroll',
      setColorScheme: () => {},
      signal: makeSignal,
      Text: 'Text',
      token: (name: string) => `token:${name}`,
      untracked: <T,>(fn: () => T) => fn(),
      View: 'View',
    };
    const themeExports = {} as Record<string, unknown>;
    vm.runInNewContext(transpile('desktop-theme.ts'), {
      exports: themeExports,
      module: { exports: themeExports },
      require(id: string) {
        if (id === 'nsh') return nshStub;
        if (id === './glass-surface') return { hasMacGlass: () => plat.os === 'macos' };
        if (id === '../ui/src/lib/theme/baseTextColors') return { withBaseTextFloor: (c: string) => c };
        if (id === './appearance') return { nativeAgentPaletteTokens: () => ({}), nativeAppearance: { current: () => null } };
        throw new Error(`Unexpected desktop-theme import: ${id}`);
      },
    });
    const dragExports = {} as Record<string, unknown>;
    vm.runInNewContext(transpile('projects-order-touch.ts'), {
      exports: dragExports,
      module: { exports: dragExports },
      setTimeout,
      clearTimeout,
      require(id: string) {
        throw new Error(`Unexpected projects-order-touch import: ${id}`);
      },
    });
    const queueExports = {} as typeof import('./chat-queue');
    vm.runInNewContext(transpile('chat-queue.tsx'), {
      exports: queueExports,
      module: { exports: queueExports },
      jsx,
      Fragment: 'Fragment',
      If: 'If',
      Each: 'Each',
      require(id: string) {
        if (id === './glass-surface') return { hasMacGlass: () => plat.os === 'macos' };
        if (id === 'nsh' || id === './appearance-colors') return nshStub;
        if (id === 'nsh/base') return { Button: 'Button' };
        if (id === 'nsh/mobile') return { Haptics: { impact: hapticsImpact } };
        if (id === '../ui/src/lib/messages/references/detect') return { buildMessageReferenceParts: () => null };
        if (id === '../ui/src/stores/composerQuotes') return { splitQuotedConversationMessage: () => null };
        if (id === './appearance') return { nativeAppearance: { current: () => null } };
        if (id === './attachment-presentation') return { nativeAttachmentImage: () => false, nativeAttachmentName: () => '' };
        if (id === './composer-attachments') return { restoreAttachmentCitations: (s: string) => s };
        if (id === './composer-inline-chips') return { referenceChipColors: () => ({ primary: '#4C9DF3', skill: '#A3BE8C' }) };
        if (id === './desktop-theme') return themeExports;
        if (id === './i18n') return { t: (key: string) => key };
        if (id === './model') return {
          list: (v: unknown) => (Array.isArray(v) ? v : []),
          record: (v: unknown) => (v && typeof v === 'object' ? v : {}),
          text: (v: unknown) => (typeof v === 'string' ? v : ''),
        };
        if (id === './message-references') return {
          nativeReferenceLabel: () => '',
          stripNativeSessionMentionInstruction: (s: string) => s,
          nativeSessionMentionsFromText: () => ({}),
          nativeMessageReferenceContext: () => ({}),
        };
        if (id === './projects-order-touch') return dragExports;
        if (id === './Icon') return { Icon: 'Icon' };
        if (id === './agent-avatar') return { NativeAgentAvatar: 'NativeAgentAvatar' };
        throw new Error(`Unexpected chat-queue import: ${id}`);
      },
    });
    return { ...queueExports, hapticsImpact, dispose: () => { for (const fn of cleanups) fn(); } };
  };
  const collect = (value: unknown): Node[] => {
    if (Array.isArray(value)) return value.flatMap(collect);
    if (!value || typeof value !== 'object' || !('props' in value)) return [];
    const node = value as Node;
    if (node.type === 'If') return node.props.when ? collect(node.children) : collect(node.props.else);
    if (node.type === 'Each') {
      const ofList = Array.isArray(node.props.of) ? node.props.of : [];
      const render = node.children[0];
      return typeof render === 'function' ? ofList.flatMap((item, i) => collect((render as (v: () => unknown, idx: () => number) => unknown)(() => item, () => i))) : [];
    }
    if (typeof node.type === 'function') return collect((node.type as (p: Record<string, unknown>) => unknown)(node.props));
    return [node, ...collect(node.children)];
  };
  const chat = {
    inbox: () => [{ id: 'q1', delivery: 'queue', payload: { text: '排队' } }],
    pendingInboxAdmission: () => null,
    queueError: () => '',
    active: () => true,
    queueBusy: () => '',
    sending: () => false,
    compactionBarrier: () => false,
    queueEdit: () => ({ id: 'q1' }),
    editInbox: async () => true,
    steerInbox: async () => true,
    cancelInbox: async () => true,
  };

  const macQueue = loadDesktopQueue('macos', 'dark');
  const macNodes = collect(macQueue.NativeChatQueue({ chat }));
  const shell = macNodes.find(n => n.props.testID === 'chat-queue-shell')!;
  const overlap = macNodes.find(n => n.props.testID === 'chat-queue-dock-overlap')!;
  const row = macNodes.find(n => n.props.testID === 'queue-row-q1')!;
  const editBtn = macNodes.find(n => n.props.testID === 'queue-edit-q1')!;
  const steerBtn = macNodes.find(n => n.props.testID === 'queue-steer-q1')!;
  expect(shell).toBeDefined();
  expect(shell.props.class).toBeUndefined();
  expect(shell.props.style).toMatchObject({
    marginHorizontal: 14,
    marginBottom: -20,
    zIndex: 0,
    borderRadius: 16,
    borderCurve: 'continuous',
    glassEffect: 'regular',
    paddingHorizontal: 6,
    paddingTop: 5,
  });
  expect(overlap.props.style).toMatchObject({ height: 20, pointerEvents: 'none' });
  const lightQueue = loadDesktopQueue('macos', 'light');
  const lightShell = collect(lightQueue.NativeChatQueue({ chat })).find(n => n.props.testID === 'chat-queue-shell')!;
  expect(lightShell.props.style).toMatchObject({ glassEffect: 'regular', glassTintColor: expect.any(String) });
  expect((lightShell.props.style as Record<string, unknown>).glassTintColor).not.toBe((shell.props.style as Record<string, unknown>).glassTintColor);
  expect(row.props.style).toMatchObject({ paddingHorizontal: 8, borderRadius: 10, minHeight: 30, alignItems: 'center' });
  expect(editBtn.props.style).toMatchObject({ height: 26, borderRadius: 999 });
  expect(steerBtn.props.style).toMatchObject({ height: 26, borderRadius: 999 });

  const undockedNodes = collect(macQueue.NativeChatQueue({ chat, docked: false }));
  const undockedShell = undockedNodes.find(n => n.props.testID === 'chat-queue-shell')!;
  expect(undockedShell.props.style).toMatchObject({ width: '100%', borderRadius: 16, glassEffect: 'regular' });
  expect(undockedNodes.some(n => n.props.testID === 'chat-queue-dock-overlap')).toBe(false);

  const winQueue = loadDesktopQueue('windows', 'light');
  const winShell = collect(winQueue.NativeChatQueue({ chat })).find(n => n.props.testID === 'chat-queue-shell')!;
  expect(winShell.props.style).toMatchObject({
    marginHorizontal: 14,
    marginBottom: -20,
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
    backdropFilter: 'blur(20px) saturate(1.35)',
  });
  expect((winShell.props.style as Record<string, unknown>).glassEffect).toBeUndefined();
});
