import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createHost } from './tests/transcript-host.js';
import { createNativeAppearanceSync, type AppliedNativeAppearance } from './appearance-core';
import { nativeAssistantTps } from './chat-preferences-core';
import { messagesFrom } from './model';
import { nativeBodyRows } from './transcript-body-model';
import { nativeTurnHeaderMessage, nativeTurnPresentation } from './transcript-tools-turn-model';

const directory = path.dirname(fileURLToPath(import.meta.url));
let temporary: string, fixture: string, engineDirectory: string;
beforeAll(() => {
  temporary = mkdtempSync(path.join(tmpdir(), 'nsh-transcript-'));
  fixture = path.join(temporary, 'host.js');
  engineDirectory = mkdtempSync(path.join(directory, 'tests', '.transcript-engine-'));
  const result = spawnSync('bun', ['build', 'tests/transcript-host.js', '--target=browser', '--outfile', fixture], { cwd: directory, encoding: 'utf8' });
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
afterAll(() => {
  if (temporary) rmSync(temporary, { recursive: true, force: true });
  if (engineDirectory) rmSync(engineDirectory, { recursive: true, force: true });
});
function run(steps: string[], host = fixture, manualClock = false, platform = 'macos') {
  const engineTest = path.join(engineDirectory, 'transcript-engine.test.tsx');
  writeFileSync(engineTest, [
    'import { expect, open, test } from "nsh/test";',
    'test("production transcript callbacks on the headless non-iOS surface", async () => {',
    `const app = await open(${JSON.stringify(path.join(directory, 'App.tsx'))}, { platform: ${JSON.stringify(platform)}, storage: {}, network: {}${manualClock ? ', clock: {}' : ''} });`,
    'try {',
    'await app.waitFor("text:Native conversation");', 'await app.press("text:Native conversation");', 'await app.waitFor("id:history-edit-history-user");',
    ...steps,
    '} finally { app.dispose(); }',
    '});',
  ].join('\n'));
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', engineTest, '--web-host', host], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

function appearanceFixture(host = createHost()) {
  let current: AppliedNativeAppearance | null = null, error = '';
  const read = async (path: string) => {
    const result = host.call('runtime.request', { path, method: 'GET' });
    if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
    return result.body;
  };
  const sync = createNativeAppearanceSync({
    readSettings: () => read('/api/config/settings'), readThemes: () => read('/api/config/themes'),
    reset: async scope => host.call('appearance.reset', { hostID: scope?.hostID ?? null }).revision,
    apply: async (scope, revision, appearance) => host.call('appearance.apply', { hostID: scope.hostID, revision, mode: appearance.mode, cssVars: appearance.cssVars, fonts: appearance.fonts }),
    changed: value => { current = value; }, failed: message => { error = message; },
  });
  sync.setScope({ hostID: 'fixture', url: 'https://host.example', generation: 1 });
  return { host, sync, snapshot: (): AppliedNativeAppearance | null => current, error: () => error };
}

test('the transcript Host rejects stale and missing write scopes before changing history', () => {
  const host = createHost();
  const scope = host.call('connection.list', {}).runtimeScope;
  const path = '/api/session/ses_1/revert/stage?directory=%2Fworkspace%2Fproject';
  const body = { messageID: 'history-user', files: false };
  expect(() => host.call('runtime.request', { path, method: 'POST', body })).toThrow('Missing synthetic chat scope');
  expect(() => host.call('runtime.request', { path, method: 'POST', body, expectedHost: { ...scope, lease: 'retired' } })).toThrow('Stale synthetic chat scope');
  expect(host.call('runtime.request', { path: '/api/session/ses_1/message?', method: 'GET' }).body.data).toHaveLength(3);
  expect(host.call('runtime.request', { path, method: 'POST', body, expectedHost: scope }).status).toBe(200);
  expect(() => host.call('runtime.request', { path: '/api/session/ses_1/revert?', method: 'DELETE' })).toThrow('Missing synthetic chat scope');
  expect(host.call('runtime.request', { path: '/api/session/ses_1/message?', method: 'GET' }).body.data).toEqual([]);
  expect(host.call('runtime.request', { path: '/api/git/remotes?directory=%2Fworkspace%2Fproject', method: 'GET' }).body).toEqual([]);
});

test('transcript fixture authorizes the exact historical TPS through the real root appearance protocol (pure)', async () => {
  const { host, sync, snapshot, error } = appearanceFixture();
  const history = messagesFrom(host.call('runtime.request', { path: '/api/session/ses_1/message?', method: 'GET' }).body, false).messages;
  const footer = nativeTurnPresentation(history).get('history-final-answer')!;
  expect(footer).toEqual({ header: false, footer: true, tps: '7.5 tok/s', duration: '4.3s', startedAt: 1000 });
  expect(nativeAssistantTps(footer.tps, snapshot()?.showAssistantTps)).toBeUndefined();
  await sync.refresh();
  expect(nativeAssistantTps(footer.tps, snapshot()?.showAssistantTps), error()).toBe('7.5 tok/s');
  expect(error()).toBe('');
  expect(snapshot()).toMatchObject({ mode: 'system', themeIDs: { light: 'jetbrains-light', dark: 'jetbrains-dark' },
    fontSize: 100, timeFormatPreference: 'auto', chatRenderMode: 'sorted', activityRenderMode: 'collapsed',
    collapsibleUserMessages: true, sessionGoalEnabled: true,
    showAssistantTps: true, collapsibleThinkingBlocks: true, followUpBehavior: 'queue',
    uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'JetBrains Mono', dark: 'JetBrains Mono' }, unsupportedFonts: [],
  });
});

test.each([false, true])('transcript fixture keeps TPS=%s authority and historical identity/timing through failed refreshes (pure)', async enabled => {
  const settings = { showAssistantTps: enabled };
  let offline = false;
  const h = appearanceFixture(createHost({ settings, failSettings: () => offline }));
  const historyPath = '/api/session/ses_1/message?';
  const history = messagesFrom(h.host.call('runtime.request', { path: historyPath, method: 'GET' }).body, false).messages;
  const original = JSON.stringify(history);
  const row = nativeBodyRows(history).find(row => row.head.id === 'history-answer')!;
  const assertHistory = () => {
    const session = h.host.call('runtime.request', { path: '/api/session/ses_1?', method: 'GET' }).body;
    expect(session).toMatchObject({ model: { id: 'current-other', providerID: 'fixture', variant: 'low' }, agent: 'plan' });
    expect(nativeTurnHeaderMessage(row, { active: true, composer: { providerId: 'fixture', modelId: 'current-other' }, agent: 'plan' }))
      .toMatchObject({ modelID: 'gpt-6.1-sol', providerID: 'fixture', variant: 'high', agent: 'build' });
    expect(nativeTurnPresentation(history).get('history-final-answer')).toEqual({ header: false, footer: true, tps: '7.5 tok/s', duration: '4.3s', startedAt: 1000 });
    expect(JSON.stringify(history)).toBe(original);
    expect(messagesFrom(h.host.call('runtime.request', { path: historyPath, method: 'GET' }).body, false).messages).toEqual(history);
  };
  await h.sync.refresh();
  expect(h.snapshot()?.showAssistantTps).toBe(enabled);
  expect(nativeAssistantTps('7.5 tok/s', h.snapshot()?.showAssistantTps)).toBe(enabled ? '7.5 tok/s' : undefined);
  assertHistory();
  const previous = h.snapshot();
  settings.showAssistantTps = !enabled; offline = true;
  await h.sync.refresh();
  expect(h.error()).toBe('HTTP 503');
  expect(h.snapshot()).toBe(previous);
  expect(nativeAssistantTps('7.5 tok/s', h.snapshot()?.showAssistantTps)).toBe(enabled ? '7.5 tok/s' : undefined);
  assertHistory();
  offline = false; await h.sync.refresh();
  expect(h.error()).toBe('');
  expect(h.snapshot()?.showAssistantTps).toBe(!enabled);
  expect(nativeAssistantTps('7.5 tok/s', h.snapshot()?.showAssistantTps)).toBe(enabled ? undefined : '7.5 tok/s');
  assertHistory();
});

test('transcript fixture never treats failed initial settings as defaults and applies the Web default only after success (pure)', async () => {
  let offline = true;
  const h = appearanceFixture(createHost({ settings: { showAssistantTps: undefined }, failSettings: () => offline }));
  await h.sync.refresh();
  expect(h.error()).toBe('HTTP 503'); expect(h.snapshot()).toBeNull();
  expect(nativeAssistantTps('7.5 tok/s', h.snapshot()?.showAssistantTps)).toBeUndefined();
  offline = false; await h.sync.refresh();
  expect(h.error()).toBe(''); expect(h.snapshot()?.showAssistantTps).toBe(true);
  expect(nativeAssistantTps('7.5 tok/s', h.snapshot()?.showAssistantTps)).toBe('7.5 tok/s');
});

test('transcript fixture rejects unknown appearance calls, writes and stale revisions (pure)', async () => {
  const host = createHost();
  expect(() => host.call('appearance.unknown', {})).toThrow('Unexpected native call');
  expect(() => host.call('runtime.request', { path: '/api/config/unknown', method: 'GET' })).toThrow('Unexpected request');
  const expectedHost = host.call('connection.list', {}).runtimeScope;
  for (const path of ['/api/config/settings', '/api/config/themes']) {
    for (const method of ['PUT', 'POST', 'DELETE']) expect(() => host.call('runtime.request', { path, method, body: {}, expectedHost })).toThrow('Unsafe transcript appearance request');
  }
  expect(() => host.call('appearance.reset', { hostID: 'other' })).toThrow('Unsafe transcript appearance reset');
  expect(() => host.call('appearance.reset', { hostID: 'fixture', unknown: true })).toThrow('Unsafe transcript appearance reset');
  const revision = host.call('appearance.reset', { hostID: 'fixture' }).revision;
  expect(host.call('appearance.reset', { hostID: null }).revision).toBe(revision + 1);
  const h = appearanceFixture(host); await h.sync.refresh(); expect(h.error()).toBe('');
  expect(() => host.call('appearance.apply', { hostID: 'fixture', revision, mode: h.snapshot()!.mode, cssVars: h.snapshot()!.cssVars, fonts: h.snapshot()!.fonts })).toThrow('Unsafe transcript appearance apply');
});

test('production transcript uses forward reading order with initialScrollAtEnd and maintainVisibleContentPosition (wiring)', () => {
  const page = readFileSync(path.join(directory, 'chat-page.tsx'), 'utf8');
  const scrollSource = readFileSync(path.join(directory, 'chat-scroll-controller.ts'), 'utf8');
  const dispatchSource = readFileSync(path.join(directory, 'chat-dispatch-controller.ts'), 'utf8');
  const list = page.slice(page.indexOf('testID="transcript"'), page.indexOf('keyboardDismissMode="interactive"'));
  const headerStart = list.indexOf('header={() =>');
  const footerStart = list.indexOf('footer={() =>');
  const header = list.slice(headerStart, footerStart);
  const footer = list.slice(footerStart);
  expect(/\binverted\b/.test(list), 'native transcript must use forward reading order').toBe(false);
  expect(/\binitialScrollAtEnd\b/.test(list), 'forward transcript must start at the latest end').toBe(true);
  expect(list).toContain('maintainVisibleContentPosition={scroll.followBottomConfig()}');
  expect(page).toMatch(/const\s+projectHistoryRows\s*=\s*createNativeHistoryRows\(\s*mode\.isAssistant\s*\?\s*props\.target\.id\s*:\s*undefined(?:\s*[,)]|\s*;)/);
  expect(page).toContain('projectHistoryRows(dispatch.displayedMessages()');
  expect(page).not.toContain('previousBodyRows.slice().reverse()');
  for (const event of ['onScrollDragStart', 'onScroll', 'onScrollEnd', 'onLoadMore', 'onLoadMoreAtStart']) expect(list).toContain(`${event}={scroll.listHistoryEvents().${event}}`);
  expect(scrollSource).toMatch(/historyScroll\.onScrollDragStart\(\w+\);/);
  expect(page).toContain("loadLatestMessages: () => chat.load(false, ['messages']),");
  expect(scrollSource).toContain("!deps.hasGap() && deps.streamState() === 'live' ? Promise.resolve() : deps.loadLatestMessages()");
  expect(scrollSource).toContain('gen === footerState().eventGeneration');
  expect(header).toMatch(/scroll\.bindHistoryOlderEdge\(\w+\)/);
  expect(scrollSource).toContain('historyOlderEdge = node ?? undefined');
  expect(footer).toContain('testID="transcript-composer-inset"');
  expect(page).toMatch(/loadOlder: (\w+) => chat\.loadOlder\(\1\),/);
  expect(scrollSource).toContain('await deps.loadOlder(automatic);');
  const send = dispatchSource.slice(dispatchSource.indexOf('function sendDraft()'), dispatchSource.indexOf('\n  }\n', dispatchSource.indexOf('function sendDraft()')));
  expect(send).toContain('if (!isAssistant && (!deps.atLatest() || !deps.following())) deps.resumeLatest();');
  expect(send).not.toMatch(/scrollToIndex\(/);
  expect(list).not.toContain('NativeHistoryLoading');
  // Only an admitted edge request paints the fixed indicator.
  expect(page).toMatch(/<If when=\{!openingHistory\(\) && scroll\.historyLoadingVisible\(\) && chat\.olderLoading\(\)[^\n]*\}>\s*<NativeHistoryLoading topInset=\{mode\.headerBottom\(\)\}/);
  expect(scrollSource).toMatch(/onLoadingVisible: (\w+) => historyLoadingVisible\.set\(\1\)/);
  expect(page).toContain('beforeOlderHistoryCommit: () => scroll.holdReadingPosition()');
  expect(scrollSource).toMatch(/const rest = historyScroll\.waitForRest\(\);\s*if \(rest\) await rest;\s*const afterCommit = await readingHold\.prepare\(\);\s*if \(historyScroll\.idle\(\)\) return afterCommit;/);
  // Load more is silent to the touch.
  expect(scrollSource).not.toMatch(/onOlderRequested:[^\n]*Haptics/);
  expect(page).not.toMatch(/onOlderRequested:[^\n]*Haptics/);
  expect(page).toContain('testID="history-initial-loading"');
  expect(page.slice(page.indexOf('export function Chat('), page.indexOf('testID="transcript"')).includes('<If when={chat.more()}>')).toBe(false);
});

test('production transcript keeps redo outside the removed history and preserves draft attachments for recovery (fixture headless only)', () => {
  run([
    'await app.type("id:composer", "Original unsent draft");',
    'await app.press("id:history-edit-history-user");',
    'await app.waitFor("id:history-revert-indicator");',
    'await app.waitUntil(() => app.value("id:composer") === "Editable historical input");',
    'expect(app.texts()).toContain("upload.txt");',
    'await app.waitUntil(() => !app.shows("id:history-edit-history-user"));',
    'await app.press("id:history-redo");',
    'await app.waitFor("id:history-edit-history-user");',
    'expect(app.value("id:composer")).toBe("Editable historical input");',
    'await app.press("id:history-draft-recover");',
    'await app.waitUntil(() => app.value("id:composer") === "Original unsent draft");',
    'await app.press("id:history-draft-recover");',
    'await app.waitUntil(() => app.value("id:composer") === "Editable historical input");',
    'expect(app.texts()).toContain("upload.txt");',
  ]);
}, 75_000);

test.each(['macos', 'android'])('production session keeps the transcript readable during parallel OpenCode failures (%s)', platform => {
  const entry = path.join(temporary, 'unavailable-host-entry.js');
  const host = path.join(temporary, 'unavailable-host.js');
  writeFileSync(entry, `import { createHost as createTranscriptHost } from ${JSON.stringify(path.join(directory, 'tests/transcript-host.js'))};\nexport const createHost = () => createTranscriptHost({ openCodeUnavailable: true });\n`);
  const result = spawnSync('bun', ['build', entry, '--target=browser', '--outfile', host], { cwd: directory, encoding: 'utf8' });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  run([
    'await app.waitFor("text:Historical answer");',
    'await app.clock.runFor(1000);',
    'expect(app.texts().join("\\n")).not.toMatch(/HTTP 503|OpenCode service unavailable/);',
    'expect(app.shows("id:turn-error-history-answer")).toBe(true);',
    'expect(app.texts().join("\\n")).toContain("Provider authentication failed");',
    'expect(app.texts().join("\\n")).toContain("Fixture provider diagnostic");',
    'expect(app.shows("text:Historical answer")).toBe(true);',
    'expect(app.shows("id:composer")).toBe(true);',
  ], host, true, platform);
}, 75_000);

test('production workspace Changes opens the native sheet and restores the same unsent composer (fixture only)', () => {
  run([
    'await app.type("id:composer", "Unsent workspace changes draft");',
    'await app.press("id:chat-header-root >> id:chat-header-options");',
    'await app.press("id:chat-menu-changes");',
    'await app.waitFor("id:native-changes-sheet");',
    'await app.waitFor("text:Working tree clean, no changes to display");',
    'await app.press("id:changes-close");',
    'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
    'expect(app.value("id:composer")).toBe("Unsent workspace changes draft");',
    'expect(app.shows("id:history-edit-history-user")).toBe(true);',
  ]);
}, 75_000);

test('production native tools show output instead of JSON and open the authoritative child session (fixture headless only)', () => {
  run([
    'await app.press("id:body-activity-history-answer");',
    'await app.press("id:body-process:history-answer:shell-fixture");',
    'await app.press("id:tool-expand-shell-fixture");',
    'await app.waitFor("text:Neutral shell result");',
    'expect(app.texts().join("\\n")).not.toContain("\\\"state\\\":");',
    'await app.press("id:tool-session-child-session");',
    'await app.waitFor("text:Authoritative child content");',
    'expect(app.shows("text:Historical answer")).toBe(false);',
  ]);
}, 75_000);

test('production turn identity and footer use historical model/agent/variant/timing, not the current selection (fixture headless only)', () => {
  run([
    'await app.waitFor("id:turn-header-history-answer");',
    'await app.waitFor("text:GPT-6.1 Sol");',
    'expect(app.texts()).toContain("High");',
    'expect(app.texts()).toContain("Build");',
    'await app.waitFor("text:7.5 tok/s");',
    'expect(app.texts()).toContain("7.5 tok/s");',
    'expect(app.texts()).toContain("4.3s");',
    'const start = new Date(1000);',
    'const startTime = [start.getHours(), start.getMinutes()].map(value => String(value).padStart(2, "0")).join(":");',
    'await app.press("id:history-time-history-final-answer");',
    'await app.waitFor(`text:${startTime}`);',
    'expect(app.texts()).not.toContain("4.3s");',
    'await app.press("id:history-time-history-final-answer");',
    'await app.waitFor("text:4.3s");',
    'expect(app.shows("id:appearance-feedback")).toBe(false);',
    'expect(app.texts()).not.toContain("Copy message");',
    'expect(app.texts()).not.toContain("Fork from here");',
  ]);
}, 75_000);

test('production session clears the composer during dispatch, keeps sending feedback in the turn and removes it on final reply', () => {
  run([
    'await app.type("id:composer", "A delayed session prompt");',
    'await app.press("id:send");',
    'await app.waitFor("text:Sending message");',
    'await app.waitUntil(() => app.value("id:composer") === "");',
    'expect(app.shows("id:chat-send-retry")).toBe(false);',
    'await app.waitFor("text:The final reply");',
    'expect(app.shows("id:session-reply-status")).toBe(false);',
    'expect(app.texts().filter(text => text === "A delayed session prompt").length).toBe(1);',
  ]);
}, 75_000);

function liveStatusHost(sessionReadDelay = 0, rejectPrompt = false, promptResponseDelay = 0, executionFailure = false) {
  const entry = path.join(temporary, 'live-status-host.ts'), host = path.join(temporary, 'live-status-host.js');
  writeFileSync(entry, `import { createHost as createTranscriptHost } from ${JSON.stringify(path.join(directory, 'tests/transcript-host.js'))};
export function createHost(player) {
  const base = createTranscriptHost({ liveStatus: true, executionFailure: ${executionFailure} }, player);
  let initialReads = 2, dispatched = false;
  return { call(name, input) {
    if (${rejectPrompt} && name === 'runtime.request' && input.method === 'POST' && input.path.startsWith('/api/session/ses_1/prompt?')) {
      return new Promise(resolve => setTimeout(() => resolve({ status: 422, body: { error: 'Fixture rejected prompt' } }), 1200));
    }
    if (${sessionReadDelay} && name === 'runtime.request') {
      if (input.method === 'POST' && input.path.startsWith('/api/session/ses_1/prompt?')) dispatched = true;
      if (input.method === 'GET' && input.path.startsWith('/api/session/ses_1?')) {
        if (initialReads-- <= 0 && !dispatched) return new Promise(resolve => setTimeout(() => resolve(base.call(name, input)), ${sessionReadDelay}));
      }
    }
    if (${promptResponseDelay} && name === 'runtime.request' && input.method === 'POST' && input.path.startsWith('/api/session/ses_1/prompt?')) {
      return new Promise(resolve => setTimeout(() => resolve(base.call(name, input)), ${promptResponseDelay}));
    }
    return base.call(name, input);
  } };
}
`);
  const build = spawnSync('bun', ['build', entry, '--target=browser', '--outfile', host], { encoding: 'utf8' });
  expect(build.status, build.stdout + build.stderr).toBe(0);
  return host;
}

test.each(['macos', 'android'])('production Composer moves the outgoing bubble into chat before prompt acknowledgement without a button spinner (%s)', platform => {
  run([
    'await app.type("id:composer", "Show this before preflight completes");',
    'await app.press("id:send");',
    'expect(app.value("id:composer")).toBe("");',
    'expect(app.shows("id:send-loading")).toBe(false);',
    'await app.clock.runFor(750);',
    'const outgoing = "id:session-user-text-bubble >> text:Show this before preflight completes";',
    'expect(app.shows(outgoing)).toBe(true);',
    'const model = "id:transcript >> text:Different current model";',
    'const status = "id:session-reply-status-label";',
    'expect(app.texts()).toContain("Sending message");',
    'expect(app.layout(model).y).toBeLessThan(app.layout(status).y);',
    'await app.clock.runFor(18000);',
    'await app.waitFor("text:The final reply");',
    'expect(app.texts().filter(text => text === "Show this before preflight completes").length).toBe(1);',
    'expect(app.shows(status)).toBe(false);',
  ], liveStatusHost(12000, false, 2200), true, platform);
}, 75_000);

test('production transcript rolls back the optimistic bubble and restores the unedited draft on rejection', () => {
  run([
    'const body = "Restore this rejected draft";',
    'await app.type("id:composer", body);',
    'await app.press("id:send");',
    'await app.clock.runFor(750);',
    'expect(app.shows("id:transcript >> text:" + body)).toBe(true);',
    'expect(app.value("id:composer")).toBe("");',
    'await app.clock.runFor(1200);',
    'expect(app.shows("id:transcript >> text:" + body)).toBe(false);',
    'expect(app.value("id:composer")).toBe(body);',
    'expect(app.shows("id:session-reply-status-label")).toBe(false);',
  ], liveStatusHost(0, true), true);
}, 75_000);

test('production Composer accepts the next draft during the outgoing bubble handoff', () => {
  run([
    'await app.type("id:composer", "HandoffOldAudit");',
    'await app.press("id:send");',
    'expect(app.value("id:composer")).toBe("");',
    'expect(app.texts().filter(text => text === "HandoffOldAudit").length).toBe(1);',
    // Hardware keys keep the current focus. app.type would focus the editor again.
    ...['shift+n', 'e', 'w', 'shift+a', 'u', 'd', 'i', 't'].map(key => `await app.keyboard.press(${JSON.stringify(key)});`),
    'expect(app.value("id:composer")).toBe("NewAudit");',
    'expect(app.shows("id:composer-editor >> text:HandoffOldAudit")).toBe(false);',
    'await app.clock.runFor(12000);',
    'await app.waitFor("text:The final reply");',
    'expect(app.texts().filter(text => text === "HandoffOldAudit").length).toBe(1);',
    'expect(app.value("id:composer")).toBe("NewAudit");',
  ], liveStatusHost(12000), true);
}, 75_000);

test('production transcript status follows reasoning, tool, retry, resumed text and settlement', () => {
  run([
    'await app.type("id:composer", "Follow the fixture status");',
    'await app.press("id:send");',
    'await app.waitFor("text:Thinking");',
    'await app.waitFor("text:Reading file");',
    'await app.waitUntil(() => app.texts().some(text => text.startsWith("Retrying") && text.includes("attempt 1")));',
    'expect(app.texts().join("\\n")).not.toMatch(/Fixture rate limit/);',
    'await app.waitFor("text:Composing");',
    'await app.waitFor("text:The final reply");',
    'expect(app.shows("id:session-reply-status")).toBe(false);',
  ], liveStatusHost());
}, 75_000);

test('production session settles a live OpenCode failure and surfaces the execution error inline and via toast (android)', () => {
  run([
    'await app.type("id:composer", "Fail during model execution");',
    'await app.press("id:send");',
    'await app.waitFor("id:turn-error-submitted-reply");',
    'await app.waitUntil(() => !app.shows("id:session-reply-status"));',
    'expect(app.shows("id:chat-toast")).toBe(true);',
    'expect(app.texts().join("\\n")).toContain("Execution failed");',
    'expect(app.texts().join("\\n")).toContain("Fixture live execution diagnostic");',
    'expect(app.shows("text:Fail during model execution")).toBe(true);',
    'expect(app.shows("id:chat-send-retry")).toBe(false);',
  ], liveStatusHost(0, false, 0, true), false, 'android');
}, 75_000);

test('opening a production session with an assistant-only tail automatically loads its user message', () => {
  const entry = path.join(temporary, 'split-host.ts'), host = path.join(temporary, 'split-host.js');
  writeFileSync(entry, `import { createHost as createTranscriptHost } from ${JSON.stringify(path.join(directory, 'tests/transcript-host.js'))};\nexport const createHost = () => createTranscriptHost({ splitTurn: true });\n`);
  const build = spawnSync('bun', ['build', entry, '--target=browser', '--outfile', host], { encoding: 'utf8' });
  expect(build.status, build.stdout + build.stderr).toBe(0);
  run(['expect(app.texts()).toContain("Editable historical input");'], host);
}, 75_000);

test('a failed background notification settings read leaves the home and conversation free of a retry banner', () => {
  const entry = path.join(temporary, 'notification-offline-host.ts'), host = path.join(temporary, 'notification-offline-host.js');
  writeFileSync(entry, `import { createHost as createTranscriptHost } from ${JSON.stringify(path.join(directory, 'tests/transcript-host.js'))};\nexport const createHost = () => createTranscriptHost({ settings: { nativeNotificationsEnabled: 'invalid' } });\n`);
  const build = spawnSync('bun', ['build', entry, '--target=browser', '--outfile', host], { encoding: 'utf8' });
  expect(build.status, build.stdout + build.stderr).toBe(0);
  const noBanner = 'expect(app.shows("id:notification-root-feedback")).toBe(false); expect(app.texts().join("\\n")).not.toContain("Could not read notification settings");';
  run([
    'await app.waitFor("text:Historical answer");',
    noBanner,
    'await app.back();',
    'await app.waitFor("text:Native conversation");',
    noBanner,
  ], host);
}, 75_000);

test('transcript stays anchored above growing composer/keyboard and SDK patches prevent negative anchor_end overshoot (wiring)', () => {
  const scrollSource = readFileSync(path.join(directory, 'chat-scroll-controller.ts'), 'utf8');
  const dispatchSource = readFileSync(path.join(directory, 'chat-dispatch-controller.ts'), 'utf8');
  const followBlock = scrollSource.slice(scrollSource.indexOf('const followBottom = computed('), scrollSource.indexOf('const followBottomConfig ='));
  expect(followBlock).toContain('deps.editorFocused()');
  expect(followBlock).toContain('keyboardFrame().height > 0');
  const growthEffect = scrollSource.slice(scrollSource.indexOf('const followBottomConfig ='), scrollSource.indexOf('function resumeLatest()'));
  expect(growthEffect).toContain('composerHeight()');
  expect(growthEffect).toContain('keyboardFrame().height');
  expect(growthEffect).toContain('transcriptRef()?.scrollToEnd({ animated: false })');
  const send = dispatchSource.slice(dispatchSource.indexOf('function sendDraft()'), dispatchSource.indexOf('\n  }\n', dispatchSource.indexOf('function sendDraft()')));
  expect(send).toContain('if (!isAssistant && (!deps.atLatest() || !deps.following())) deps.resumeLatest();');
  expect(send).toContain('followToEnd: true');
  const sdk = readFileSync(path.join(directory, 'scripts/build-ota-sdk.mjs'), 'utf8');
  expect(sdk).toContain("edit('crates/nsh-core/src/core/list.rs'");
  expect(sdk).toContain('let enabling = self.follow_end.is_none() && threshold.is_some();');
  expect(sdk).toContain('if !self.anchored_end.is_nan() && self.last_row_being_measured()');
  expect(sdk).toContain('if !opening && delta <= 0.0 {');
});
