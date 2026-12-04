import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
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

test.each([320, 375, 402])('native queue/Goal share one compact shell at %ipt, with a one-line preview and no extra queue heading', width => {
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
    'await app.press("id:hide-goal");',
    'expect(app.count("id:chat-queue-shell")).toBe(0);',
    'await app.press("id:queue-error");',
    'expect(app.shows("text:Queue operation failed.")).toBe(true);',
    'expect(app.shows("text:Synthetic queue failure")).toBe(false);',
    'expect(app.count("id:chat-queue-shell")).toBe(1);',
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
    'expect(app.texts()).toContain("队列操作失败。");',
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
