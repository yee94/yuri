import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { stageIsolatedNshRoot } from './tests/isolated-nsh-fixture.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

const FIXTURE_SOURCE = `
import { mount, Scroll, Text, View } from 'nsh';
import { Button, Radio } from 'nsh/base';
import { NativeComposerSelectionControls } from './chat-composer-selection';
import { Icon } from './Icon';
import { language } from './i18n';
import { ModelPicker } from './model-picker';
import {
  SettingsActionButton,
  SettingsCheckMark,
  SettingsGroup,
  SettingsRow,
  SettingsTextInput,
  SettingsValue,
  settingsPageContent,
  settingsPalette,
  settingsType,
} from './settings-controls';

function SettingsRowLayoutFixture() {
  return (
    <Scroll class="flex-1" contentStyle={settingsPageContent()}>
      <SettingsGroup>
        <SettingsRow testID="layout-model-row" label="提供商与模型">
          <ModelPicker
            testID="layout-model-picker"
            value={{ providerID: 'magpie-remote-cc', modelID: 'gpt-5.4-codex-extra-long-identifier', variant: 'high' }}
            providers={[]}
            providersReady
            onChange={() => {}}
          />
        </SettingsRow>
        <SettingsRow testID="layout-retention-row" separated label="Retention period">
          <SettingsTextInput testID="layout-retention-input" value="30" keyboardType="number-pad" onChange={() => {}} />
          <SettingsValue shrink={false}>days</SettingsValue>
          <Button testID="layout-retention-reset" class="size-9 shrink-0 rounded-lg items-center justify-center" accessibilityLabel="Reset" onPress={() => {}}>
            <Icon name="restart" size={16} />
          </Button>
        </SettingsRow>
        <SettingsRow testID="layout-code-row" separated label="Copy code">
          <SettingsValue>ABCD-1234</SettingsValue>
          <SettingsActionButton testID="layout-code-copy" label="Copy" onPress={() => {}} />
        </SettingsRow>
        <SettingsRow testID="layout-cron-row" layout="flush" separated>
          <Button class="flex-row items-center px-4 py-3" onPress={() => {}}>
            <Text class="flex-1 min-w-0" style={{ ...settingsType('label'), color: settingsPalette().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              Every weekday morning with a long descriptive label
            </Text>
            <SettingsValue numeric shrink={false}>0 9 * * 1-5</SettingsValue>
            <SettingsCheckMark selected />
          </Button>
        </SettingsRow>
        <SettingsRow testID="layout-voice-row" layout="stacked" separated>
          <View class="flex-row items-center gap-2 min-w-0">
            <Radio class="flex-1 min-w-0 min-h-11 flex-row items-center gap-2" checked accessibilityLabel="Voice model" onChange={() => {}}>
              <View class="size-4 shrink-0 rounded-full border border-border items-center justify-center"><View class="size-2 rounded-full bg-foreground" /></View>
              <Text class="flex-1 min-w-0 text-sm text-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>
                Whisper Large V3 Turbo Quantized Multilingual
              </Text>
            </Radio>
            <SettingsValue numeric shrink={false}>75 MB</SettingsValue>
          </View>
        </SettingsRow>
        <SettingsRow testID="layout-dir-row" separated label="Directory">
          <SettingsValue>workspace-projects-very-long-directory-name-subdir</SettingsValue>
        </SettingsRow>
      </SettingsGroup>
      <View testID="layout-composer-bar" class="flex-row items-center" style={{ width: 220 }}>
        <NativeComposerSelectionControls
          agentID="layout-composer-agent"
          modelID="layout-composer-model"
          agent="build"
          agentLabel="Build"
          agentAccessibilityLabel="Build"
          agentLabelVisible={false}
          agentDisabled={false}
          model={{ providerID: 'magpie-remote-cc', modelID: 'gpt-5.4-codex-extra-long', variant: 'high' }}
          modelLabel="magpie-remote-cc/gpt-5.4-codex-extra-long"
          modelLoading={false}
          modelUnavailable={false}
          modelDisabled={false}
          onCycle={() => {}}
          onOpen={() => {}}
        />
      </View>
    </Scroll>
  );
}

language.set('zh-CN');
mount(SettingsRowLayoutFixture);
`;

function runLayoutCheck(platform: 'android' | 'ios', width: number, height: number) {
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(path.join(parent, 'nsh-row-layout-'));
  const driverDirectory = mkdtempSync(path.join(root, 'tests', '.row-layout-'));
  try {
    const appDir = stageIsolatedNshRoot(root, temporary);
    const host = path.join(temporary, 'host.js');
    writeFileSync(path.join(appDir, 'nsh.json'), JSON.stringify({
      name: 'Row layout fixture',
      id: 'example.yuri.rowlayout.' + path.basename(temporary).replace(/[^a-z0-9]/gi, '').toLowerCase(),
      version: '0.1.0',
      build: 1,
      theme: path.join(appDir, 'theme.json'),
      capabilities: { clipboard: true, host: ['connection.list', 'runtime.request', 'settings.fixture.scope', 'settings.fixture.scopeAudit'] },
    }));
    writeFileSync(path.join(appDir, 'tsconfig.json'), JSON.stringify({ extends: path.join(root, 'tsconfig.json'), include: ['*.tsx', '*.ts'] }));
    writeFileSync(path.join(appDir, 'App.tsx'), FIXTURE_SOURCE);
    const build = spawnSync('bun', ['build', 'tests/settings-outer-host.js', '--target=browser', '--format=esm', '--outfile', host], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error('Host bundle failed: ' + build.stdout + build.stderr);

    const driver = path.join(driverDirectory, 'row-layout.test.tsx');
    writeFileSync(driver, [
      'import { expect, open, test } from "nsh/test";',
      'test("inline rows never squeeze sibling labels into vertical character wraps", async () => {',
      `  const app = await open(${JSON.stringify(path.join(appDir, 'App.tsx'))}, { platform: ${JSON.stringify(platform)}, storage: {}, network: {} });`,
      '  try {',
      `    await app.setViewport(${width}, ${height});`,
      '    await app.waitFor("id:layout-model-picker");',
      '    const modelRow = app.layout("id:layout-model-row");',
      '    const modelVariant = app.layout("id:layout-model-picker >> text:High");',
      '    expect(modelVariant.height).toBeLessThanOrEqual(26);',
      '    expect(modelVariant.width).toBeGreaterThanOrEqual(20);',
      '    expect(modelRow.height).toBeLessThanOrEqual(72);',
      '    const retentionRow = app.layout("id:layout-retention-row");',
      '    const daysUnit = app.layout("id:layout-retention-row >> text:days");',
      '    expect(daysUnit.height).toBeLessThanOrEqual(26);',
      '    expect(daysUnit.width).toBeGreaterThanOrEqual(20);',
      '    expect(retentionRow.height).toBeLessThanOrEqual(72);',
      '    const codeRow = app.layout("id:layout-code-row");',
      '    const deviceCode = app.layout("id:layout-code-row >> text:ABCD-1234");',
      '    const copyLabel = app.layout("id:layout-code-copy >> text:Copy");',
      '    expect(deviceCode.height).toBeLessThanOrEqual(26);',
      '    expect(copyLabel.height).toBeLessThanOrEqual(26);',
      '    expect(codeRow.height).toBeLessThanOrEqual(72);',
      '    const cronExpr = app.layout("id:layout-cron-row >> text:0 9 * * 1-5");',
      '    expect(cronExpr.height).toBeLessThanOrEqual(26);',
      '    expect(cronExpr.width).toBeGreaterThanOrEqual(60);',
      '    const voiceSize = app.layout("id:layout-voice-row >> text:75 MB");',
      '    expect(voiceSize.height).toBeLessThanOrEqual(26);',
      '    expect(voiceSize.width).toBeGreaterThanOrEqual(30);',
      '    const longDir = app.layout("id:layout-dir-row >> text:workspace-projects-very-long-directory-name-subdir");',
      '    expect(longDir.height).toBeLessThanOrEqual(26);',
      '    expect(longDir.width).toBeLessThanOrEqual(240);',
      '    const composerEffort = app.layout("id:layout-composer-model >> text:High");',
      '    expect(composerEffort.height).toBeLessThanOrEqual(18);',
      '    expect(composerEffort.width).toBeGreaterThanOrEqual(18);',
      '  } finally {',
      '    app.dispose();',
      '  }',
      '});',
    ].join('\n'));
    return spawnSync(process.env.NSH_BIN || 'nsh', ['test', driver, '--web-host', host], { cwd: appDir, encoding: 'utf8', timeout: 45_000 });
  } finally {
    rmSync(driverDirectory, { recursive: true, force: true });
    rmSync(temporary, { recursive: true, force: true });
  }
}

describe('NSH inline row sibling text layout', () => {
  test('keeps variant, unit, code, cron, size, directory and composer effort single-line on Android narrow width', () => {
    const result = runLayoutCheck('android', 360, 780);
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 60_000);

  test('keeps variant, unit, code, cron, size, directory and composer effort single-line on iOS narrow width', () => {
    const result = runLayoutCheck('ios', 375, 812);
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 60_000);
});
