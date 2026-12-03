import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { prepareInteractionEngineDriver } from './tests/chat-interaction-engine-driver';

const directory = path.dirname(fileURLToPath(import.meta.url));
test('native header shows ordered account quotas through partial failures and preserves toolbar interactions', () => {
  const steps = [
    'await app.waitFor("id:chat-header-metadata");',
    'await app.waitFor("text:in 1 hour");',
    'await app.press("id:chat-header-metadata");',
    'await app.waitFor("id:chat-quota-refreshing");',
    'await app.waitFor("text:feature/header");',
    'await app.waitFor("text:700/1.0K");',
    'await app.waitFor("text:70.0%");',
    'await app.waitFor("text:Cursor · Fixture");',
    'await app.waitFor("text:Account Alpha");',
    'await app.waitFor("text:8%");',
    'await app.waitFor("text:Account Beta");',
    'await app.waitFor("text:Codex · Fixture");',
    'expect(app.shows("id:chat-quota-refreshing")).toBe(false);',
    'const usage = app.texts();',
    'expect(usage.filter(value => ["Cursor · Fixture", "Account Alpha", "8%", "Account Beta", "31%", "16%", "Codex · Fixture"].includes(value))).toEqual(["Cursor · Fixture", "Account Alpha", "8%", "Account Beta", "31%", "16%", "Codex · Fixture"]);',
    'for (const hidden of ["Unable to read OpenCode credentials", "Magpie discovery is incomplete", "Account diagnostic", "Provider diagnostic", "Unlimited · Fixture"]) expect(usage.some(value => value.includes(hidden))).toBe(false);',
    'expect(app.shows("id:chat-metadata-refresh")).toBe(false);',
    'await app.press("id:chat-header-metadata");',
    'await app.press("id:chat-header-metadata");',
    'await app.waitFor("id:chat-quota-refreshing");',
    'expect(app.shows("text:Account Beta")).toBe(true);',
    'expect(app.shows("text:16%")).toBe(true);',
    'await app.waitFor("text:24%");',
    'expect(app.shows("id:chat-quota-refreshing")).toBe(false);',
    'await app.press("id:chat-header-metadata");',
    'await app.press("id:request-count");',
    'const beforeTyping = app.texts().find(value => value.startsWith("Calls "));',
    'expect(beforeTyping).not.toBe("Calls 0");',
    'expect(beforeTyping).not.toBe("Calls -1");',
    'await app.type("id:unrelated-input", "Fifty unrelated characters must never fetch metadata");',
    'await app.press("id:request-count");',
    'expect(app.texts()).toContain(beforeTyping);',
    'for (const option of ["new-session", "files", "changes", "mcp", "refresh"]) {',
    'await app.press("id:chat-header-options");',
    'await app.waitFor("id:chat-menu-files");',
    'expect(app.shows("id:chat-menu-search")).toBe(false);',
    'expect(app.texts()).not.toContain("Remote Desktop");',
    'expect(app.texts()).not.toContain("Model / Agent settings");',
    'await app.press("id:chat-menu-" + option);',
    'await app.waitFor("text:Options " + option);',
    '}',
    'await app.press("id:chat-header-back");',
     'await app.waitFor("text:Back pressed");',
    'await app.press("id:native-header");',
    'await app.press("id:chat-header-options");',
    'await app.waitFor("id:chat-menu-files");',
    'await app.press("id:chat-menu-files");',
    'await app.waitFor("text:Options files");',
    'await app.press("id:chat-header-metadata");',
    'await app.waitFor("text:700/1.0K");',
    'await app.press("id:chat-header-metadata");',
    'await app.press("id:fail-anchor");',
    'await app.press("id:chat-header-options");',
    'await app.waitFor("text:Anchor unavailable");',
  ];
  const driver = prepareInteractionEngineDriver(directory, 'chat-header-test-app.tsx', 'tests/chat-header-host.js', steps, { cursorRequiresRefresh: true });
  try {
    const fixture = driver.bundleHost();
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', driver.testFile, '--web-host', fixture], { cwd: directory, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { driver.dispose(); }
}, 60000);

test('session headers and the Bot identity use their own navigation surfaces', () => {
  const source = readFileSync(path.join(directory, 'chat-page.tsx'), 'utf8');
  const modeSource = readFileSync(path.join(directory, 'chat-mode.ts'), 'utf8');
  const overlaySource = readFileSync(path.join(directory, 'chat-overlay-coordinator.ts'), 'utf8');
  expect(modeSource).toContain("const usesAndroidSessionHeader = isSession && platform.os === 'android';");
  expect(source).toContain('usesAndroidSessionHeader: androidSession');
  expect(source).toContain('headerVisible={session && !androidSession && !overlays.voiceOverlayVisible()}');
  expect(source).toContain('headerRight={session && !androidSession ? <ChatHeaderActions');
  expect(source).toContain('<If when={androidSession && !overlays.voiceOverlayVisible()}>{renderHeader()}</If>');
  expect(source).toContain('header={session && !androidSession ? renderHeader() : undefined}');
  expect(source).toContain('<NativeChatHeaderCollapse');
  expect(source).toContain('onBack={goBack}');
  expect(source).toContain('headerBackVisible={false}');
  expect(source).toContain('<NativeChatBackButton');
  expect(source).toContain("label={t('header.actions.backAria')}");
  expect(source).toContain("iosBackButton?.command('pop')");
  expect(source).not.toContain('headerRightSymbol');
  for (const action of ['new-session', 'files', 'changes', 'mcp', 'selection', 'refresh', 'auto-read', 'remote-desktop']) expect(overlaySource).toContain(`action === '${action}'`);
  const header = readFileSync(path.join(directory, 'chat-header.tsx'), 'utf8');
  expect(header).not.toContain("{ id: 'selection',");
  expect(header).toContain("{ id: 'remote-desktop',");
  expect(header).toContain("{ id: 'auto-read',");
  expect(header).not.toContain('bg-card/90');
  expect(header).not.toContain('windowSize().height * .72');
});
