import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { prepareInteractionEngineDriver } from './tests/chat-interaction-engine-driver';

const directory = path.dirname(fileURLToPath(import.meta.url));
test('native header opens work status and provider balances together from the title capsule', () => {
  const steps = [
    'await app.waitFor("id:chat-header-details");',
    'await app.waitFor("text:Header project");',
    'expect(app.shows("id:chat-header-metadata")).toBe(false);',
    'expect(app.texts()).not.toContain("—");',
    'expect(app.texts()).not.toContain("700 / 1.0K");',
    'expect(app.texts()).not.toContain("70%");',
    'await app.press("id:quota-request-count");',
    'await app.waitFor("text:Quota calls 0");',
    'await app.press("id:chat-header-details");',
    'await app.waitFor("id:chat-info-context >> text:700 / 1.0K");',
    'await app.waitFor("id:chat-info-context >> text:70%");',
    'await app.waitFor("text:feature/header");',
    'await app.waitFor("text:feature tree");',
    'await app.waitFor("text:1 file changed");',
    'await app.waitFor("text:Review background job");',
    'const details = app.texts();',
    'expect(details.filter(value => value === "Native conversation")).toHaveLength(2);',
    'expect(details).not.toContain("Work status");',
    'expect(details.indexOf("Context usage")).toBeGreaterThan(details.indexOf("Review background job"));',
    'expect(app.shows("text:Unrelated session")).toBe(false);',
    'await app.waitFor("id:chat-quota-panel >> text:Local Wafer");',
    'await app.waitFor("id:chat-quota-panel >> text:$18.25");',
    'await app.waitFor("id:chat-quota-panel >> text:75%");',
    'await app.waitFor("id:chat-quota-panel >> text:25 / 100");',
    'await app.press("id:chat-quota-refresh");',
    'await app.waitFor("id:chat-quota-panel >> text:$20.00");',
    'await app.press("id:chat-metadata-close");',
    'await app.waitFor("id:chat-metadata-close", { state: "gone" });',
    'await app.press("id:chat-header-details");',
    'expect(app.shows("id:chat-quota-panel >> text:$20.00")).toBe(true);',
    'await app.press("id:chat-metadata-close");',
    'await app.waitFor("id:chat-metadata-close", { state: "gone" });',
    'await app.press("id:quota-request-count");',
    'await app.waitFor("text:Quota calls 2");',
    'await app.press("id:expire-header-cache");',
    'await app.press("id:chat-header-details");',
    'expect(app.shows("id:chat-quota-panel >> text:$20.00")).toBe(true);',
    'expect(app.shows("text:feature tree")).toBe(true);',
    'expect(app.shows("text:Review background job")).toBe(true);',
    'await app.waitFor("id:chat-quota-panel >> text:$21.00");',
    'await app.press("id:chat-info-subagent-ses_child");',
    'await app.waitFor("text:Review background job /workspace/header/feature/nested");',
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
    'await app.press("id:chat-header-details");',
    'await app.waitFor("id:chat-info-context >> text:700 / 1.0K");',
    'await app.press("id:chat-metadata-close");',
    'await app.waitFor("id:chat-metadata-close", { state: "gone" });',
    'await app.press("id:fail-anchor");',
    'await app.press("id:chat-header-options");',
    'await app.waitFor("text:Anchor unavailable");',
    'await app.press("id:remote-header");',
    'expect(app.texts()).not.toContain("—");',
    'await app.press("text:Remote conversation");',
    'await app.waitFor("text:Remote fixture host");',
    'await app.waitFor("id:chat-info-context >> text:Unavailable");',
    'await app.waitFor("text:remote/feature");',
    'await app.waitFor("text:Remote tree");',
    'await app.waitFor("text:Remote review");',
    'await app.waitFor("text:Working");',
    'await app.waitFor("id:chat-quota-panel >> text:Remote Wafer");',
    'await app.waitFor("id:chat-quota-panel >> text:$29.50");',
    'expect(app.texts()).not.toContain("$21.00");',
    'await app.press("id:chat-metadata-close");',
    'await app.waitFor("id:chat-metadata-close", { state: "gone" });',
    'await app.press("text:Remote conversation");',
    'expect(app.shows("id:chat-quota-panel >> text:$29.50")).toBe(true);',
    'expect(app.shows("text:Remote review")).toBe(true);',
    'expect(app.shows("text:Working")).toBe(false);',
  ];
  const driver = prepareInteractionEngineDriver(directory, 'chat-header-test-app.tsx', 'tests/chat-header-host.js', steps);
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
  expect(source).toMatch(/<Page\s[^\n]*headerTransparent\s+headerShadowVisible=\{false\}/);
  expect(source).toContain('headerRight={session && !androidSession ? <ChatHeaderActions');
  expect(source).toContain('title={session && mode.usesIosBackButton && isRouteOnTop()');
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
