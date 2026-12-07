import { spawnSync } from 'node:child_process';
import { mkdir, writeFile, readFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageNativeApplication } from '../../scripts/stage-native-application.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const work = path.join(root, '.nsh/composer-inline-chips-uikit', String(Date.now()));
const app = path.join(work, 'InlineChipsQA.app'), identifier = 'example.yuri.inlinechips.qa';
const dist = process.env.NSH_DIST;
if (!dist) throw Error('Set NSH_DIST to the existing NSH distribution');
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { encoding: 'utf8', cwd, timeout: 90_000, env: { ...process.env, SIMCTL_CHILD_CHIP_SCHEME: process.env.NSH_CHIP_SCHEME ?? 'light', SIMCTL_CHILD_CHIP_RUN: path.basename(work) } });
  if (result.status !== 0) throw Error(result.stdout + result.stderr);
  return result.stdout.trim();
}
await mkdir(app, { recursive: true });
const stage = await stageNativeApplication({ root: path.join(work, 'source'), entry: 'packages/nsh/tests/composer-inline-chips-uikit/fixture.tsx' });
run(process.env.NSH_BIN || 'nsh', ['build', stage.entry, '--release', '--out', path.join(app, 'nsh')], stage.cwd);
const sdk = run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path']);
run('xcrun', ['--sdk', 'iphonesimulator', 'swiftc', '-parse-as-library', '-swift-version', '5', '-O', '-sdk', sdk, '-target', 'arm64-apple-ios15.0-simulator', '-F', path.join(dist, 'embed/ios/NativeShell.xcframework/ios-arm64-simulator'), '-framework', 'NativeShell', '-framework', 'UIKit', '-framework', 'Foundation', '-framework', 'Network', '-lc++', '-lz', '-lsqlite3',
  ...['tests/composer-inline-chips-uikit/main.swift', 'ios/ComposerInlineChipPlan.swift', 'ios/ComposerInlineChipIcons.swift', 'ios/ComposerInlineChips.swift'].map(file => path.join(root, file)), '-o', path.join(app, 'InlineChipsQA')]);
await writeFile(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: identifier, CFBundleExecutable: 'InlineChipsQA', CFBundleName: 'InlineChipsQA', CFBundleDisplayName: 'Inline Chips QA', CFBundlePackageType: 'APPL', CFBundleShortVersionString: '1.0', CFBundleVersion: '1', MinimumOSVersion: '15.0', UIDeviceFamily: [1, 2], UILaunchScreen: {} }));
run('plutil', ['-convert', 'xml1', path.join(app, 'Info.plist')]); run('codesign', ['--force', '--sign', '-', app]);
const devices = JSON.parse(run('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']));
const device = Object.values(devices.devices).flat().find(device => device.state === 'Booted' && (!process.env.NSH_CHIP_DEVICE || device.udid === process.env.NSH_CHIP_DEVICE));
if (!device) throw Error('Boot an iOS simulator first');
spawnSync('xcrun', ['simctl', 'terminate', device.udid, identifier]);
run('xcrun', ['simctl', 'install', device.udid, app]);
run('xcrun', ['simctl', 'launch', device.udid, identifier]);
const container = run('xcrun', ['simctl', 'get_app_container', device.udid, identifier, 'data']);
const docs = path.join(container, 'Documents');
const auditPath = path.join(docs, `chip-audit-${path.basename(work)}.json`);
let audit;
const deadline = Date.now() + 45_000;
while (!audit && Date.now() < deadline) {
  try { audit = await readFile(auditPath, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
if (!audit) throw Error('Native chip audit did not complete');
const rows = JSON.parse(audit);
const counts = rows.map(row => row.attachments);
if (JSON.stringify(counts) !== JSON.stringify([0, 1, 2, 1, 0, 1, 0, 2, 1, 0, 0])) throw Error('Native attachment counts differ: ' + JSON.stringify(rows));
for (const phase of [0, 4, 6]) {
  if (rows[phase].markers !== 0) throw Error('Native input retained reference styling in phase ' + phase);
}
if (!rows[7]?.text?.includes('[\u2003diagram.png] [\u2003report.pdf]') || rows[8]?.text?.includes('report.pdf') || !rows[8]?.text?.includes('[\u2003diagram.png]')) throw Error('Native attachment citations changed logical text');
if (rows.some(row => String(row.text ?? '').includes('\ufffc'))) throw Error('A visual placeholder changed logical Input text');
await writeFile(path.join(work, 'chip-audit.json'), JSON.stringify(rows, null, 2));
if (rows[9].text.trim() !== '完成' || rows[10].text.trim() !== '完成 x') throw Error('Native backspace or continued typing changed the draft: ' + JSON.stringify(rows.slice(8)));
const plainColor = rows[0].textColors[0];
for (const phase of [9, 10]) {
  const { textColors, typingColor } = rows[phase];
  if (textColors.some(color => color !== plainColor) || typingColor !== plainColor) throw Error(`Native input retained attachment color in phase ${phase}: ` + JSON.stringify({ plainColor, textColors, typingColor }));
}
await copyFile(path.join(docs, 'chip-geometry.json'), path.join(work, 'chip-geometry.json'));
for (const name of ['chips-phase2.png', 'chips-phase5.png', 'chips-phase7.png']) await copyFile(path.join(docs, name), path.join(work, name));
console.log(run('swift', [path.join(root, 'tests/composer-inline-chips-uikit/VisualChecks.swift'), work]));
console.log(JSON.stringify({ work, counts, screenshots: ['chips-phase2.png', 'chips-phase5.png', 'chips-phase7.png'] }));
