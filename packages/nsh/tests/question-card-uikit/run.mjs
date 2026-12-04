// NSH_QUESTION_DEVICE=<booted simulator UDID> [NSH_QUESTION_SCHEME=dark] node packages/nsh/tests/question-card-uikit/run.mjs
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNshExecutable } from '../../scripts/nsh-toolchain.mjs';
import { stageNativeApplication } from '../../scripts/stage-native-application.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const device = process.env.NSH_QUESTION_DEVICE, scheme = process.env.NSH_QUESTION_SCHEME ?? 'light';
if (!device) throw Error('Set NSH_QUESTION_DEVICE to a booted simulator UDID');
const work = path.join(root, '.nsh/question-card-uikit', `${Date.now()}-${scheme}`);
const app = path.join(work, 'QuestionCardQA.app'), identifier = 'example.yuri.questioncard.qa';
const nsh = await resolveNshExecutable();
const dist = process.env.NSH_DIST ?? path.resolve(path.dirname(nsh), '..');
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { encoding: 'utf8', cwd, timeout: 180_000, env: { ...process.env, SIMCTL_CHILD_QUESTION_SCHEME: scheme } });
  if (result.status !== 0) throw Error(`${command} ${args[0]}\n${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

await mkdir(app, { recursive: true });
const stage = await stageNativeApplication({ root: path.join(work, 'source'), entry: 'packages/nsh/tests/question-card-uikit/fixture.tsx' });
run(nsh, ['build', stage.entry, '--release', '--out', path.join(app, 'nsh')], stage.cwd);
const sdk = run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path']);
run('xcrun', ['--sdk', 'iphonesimulator', 'swiftc', '-parse-as-library', '-swift-version', '5', '-O', '-sdk', sdk, '-target', 'arm64-apple-ios15.0-simulator',
  '-F', path.join(dist, 'embed/ios/NativeShell.xcframework/ios-arm64-simulator'), ...['NativeShell', 'UIKit', 'Foundation', 'Network'].flatMap(name => ['-framework', name]), '-lc++', '-lz', '-lsqlite3',
  ...['tests/question-card-uikit/main.swift', 'ios/NativeSwitch.swift', 'ios/GlassControls.swift'].map(file => path.join(root, file)), '-o', path.join(app, 'QuestionCardQA')]);
await writeFile(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleIdentifier: identifier, CFBundleExecutable: 'QuestionCardQA', CFBundleName: 'QuestionCardQA', CFBundlePackageType: 'APPL', CFBundleShortVersionString: '1.0', CFBundleVersion: '1', CFBundleDevelopmentRegion: 'zh-Hans', MinimumOSVersion: '15.0', UIDeviceFamily: [1, 2], UILaunchScreen: {} }));
run('plutil', ['-convert', 'xml1', path.join(app, 'Info.plist')]);
run('codesign', ['--force', '--sign', '-', app]);
spawnSync('xcrun', ['simctl', 'uninstall', device, identifier]);
run('xcrun', ['simctl', 'install', device, app]);
run('xcrun', ['simctl', 'launch', device, identifier, '-AppleLanguages', '(zh-Hans)', '-AppleLocale', 'zh_CN']);
const documents = path.join(run('xcrun', ['simctl', 'get_app_container', device, identifier, 'data']), 'Documents');

const steps = ['1-initial', '1-other', '2-picked', '3-next', '4-multiple', '5-option', '6-summary', '7-submitting'];
for (const step of steps) {
  const deadline = Date.now() + 30_000;
  while (!existsSync(path.join(documents, `${step}.ready`))) {
    if (Date.now() > deadline) throw Error(`The card never reached ${step}`);
    await sleep(50);
  }
  run('xcrun', ['simctl', 'io', device, 'screenshot', path.join(work, `${step}.png`)]);
  await writeFile(path.join(documents, `${step}.done`), '');
}
while (!existsSync(path.join(documents, 'audit.json'))) await sleep(50);
const audit = JSON.parse(await readFile(path.join(documents, 'audit.json'), 'utf8'));
await writeFile(path.join(work, 'audit.json'), JSON.stringify(audit, null, 2));
spawnSync('xcrun', ['simctl', 'uninstall', device, identifier]);

const at = Object.fromEntries(audit.map(row => [row.step, row]));
const expect = (condition, message) => { if (!condition) throw Error(`${message}\n${JSON.stringify(audit, null, 2)}`); };
expect(at['1-initial'].segments === 4 && at['1-initial'].segmentLabels.join() === '存储方案,覆盖范围,发布节奏,总结', 'Steps must speak their question headers');
expect(at['1-initial'].submit === '下一个' && at['1-initial'].enabled, 'An open question must offer the next one');
expect(at['1-initial'].submitTouchHeight === 44 && at['1-initial'].submitHeight === 36, 'The compact capsule must keep a 44pt touch target');
expect(at['1-initial'].countdown && !at['1-initial'].delegateRetry, 'An untouched question must count down');
expect(at['1-initial'].singleCountdown && !at['1-other'].singleCountdown && at['1-other'].countdown, 'Choosing Other must stop only its own countdown');
expect(!at['2-picked'].countdown, 'Picking an option must stop the countdown');
expect(at['3-next'].segment === 1, 'Next must open the second question');
expect(at['6-summary'].segment === 3 && at['6-summary'].submit === '提交' && at['6-summary'].enabled, 'Answering everything must enable submit');
expect(at['7-submitting'].busy && !at['7-submitting'].enabled, 'Submitting must show progress and refuse a second press');
console.log(JSON.stringify({ work, heights: audit.map(row => [row.step, row.cardHeight]) }));
