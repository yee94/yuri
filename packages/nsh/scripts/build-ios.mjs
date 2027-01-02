#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { access, cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageTerminalOfflineResources } from '../terminal-offline.mjs';
import { archiveMobileSources, stageNativeApplication, validateNativeApplicationBundle } from './stage-native-application.mjs';
import { assertNshRevision, resolveNshExecutable } from './nsh-toolchain.mjs';
import { assertOtaSdk, readOtaConfig, writeShellOtaConfig } from './ota-config.mjs';
import { stageTandemBuildProfile } from './tandem-build-profile.mjs';
import { resolveTandemNativeSdk } from './tandem-native-sdk.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = path.resolve(packageRoot, '../..');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('node packages/nsh/scripts/build-ios.mjs [--device | --dev]\n--dev: simulator-only hot-reload build (NativeShellDev framework, no bundled JS); connects to YURI_NSH_DEV_SERVER at launch, see scripts/dev-ios.mjs\nNSH_BIN: executable (default: PATH nsh)\nNSH_DIST: NSH distribution root containing embed/ios\nNSH_IOS_BUILD_OUTPUT: override the build output directory\nNSH_SIGN_IDENTITY + NSH_PROVISIONING_PROFILE: optional device development signing\nNSH_WIDGET_PROVISIONING_PROFILE: signed Live Activity extension profile');
  process.exit(0);
}
if (args.some(arg => arg !== '--device' && arg !== '--dev')) throw new Error('Only --device and --dev are supported; see --help');
const device = args.includes('--device');
const dev = args.includes('--dev');
const identity = process.env.NSH_SIGN_IDENTITY;
const store = process.env.NSH_IOS_SIGNING_MODE === 'app-store';
const nonExemptEncryption = process.env.NSH_IOS_NON_EXEMPT_ENCRYPTION;
if (dev && device) throw new Error('--dev builds the simulator host only; it cannot be combined with --device');
if (store && (!device || !identity || !process.env.NSH_PROVISIONING_PROFILE)) throw new Error('App Store signing requires a device build, signing identity and profile');
if (store && nonExemptEncryption !== undefined && !['true', 'false'].includes(nonExemptEncryption)) {
  throw new Error('NSH_IOS_NON_EXEMPT_ENCRYPTION must be true or false');
}
function run(command, args, capture = false, cwd = workspaceRoot) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed (${result.status})${capture ? `: ${result.stderr}` : ''}`);
  return result.stdout?.trim();
}
const nsh = await resolveNshExecutable();
assertNshRevision(nsh);
const dist = process.env.NSH_DIST ? path.resolve(process.env.NSH_DIST) : path.resolve(path.dirname(nsh), '..');
const release = await readOtaConfig();
const sdkName = device ? 'iphoneos' : 'iphonesimulator';
const sdk = run('xcrun', ['--sdk', sdkName, '--show-sdk-path'], true);
const sdkVersion = run('xcrun', ['--sdk', sdkName, '--show-sdk-version'], true);
if (Number(sdkVersion.split('.')[0]) < 26) throw new Error(`iOS 26+ SDK required; found ${sdkVersion}`);
const storeMetadata = {};
if (store) {
  const xcode = /^Xcode (\d+)\.(\d+)(?:\.(\d+))?\nBuild version (\w+)$/m.exec(run('xcodebuild', ['-version'], true));
  if (!xcode) throw new Error('Unable to read the selected Xcode version and build');
  const [, major, minor, patch = '0', xcodeBuild] = xcode;
  const sdkBuild = run('xcrun', ['--sdk', sdkName, '--show-sdk-build-version'], true);
  Object.assign(storeMetadata, {
    BuildMachineOSBuild: run('sw_vers', ['-buildVersion'], true),
    DTPlatformBuild: sdkBuild,
    DTPlatformName: sdkName,
    DTPlatformVersion: run('xcrun', ['--sdk', sdkName, '--show-sdk-platform-version'], true),
    DTSDKBuild: sdkBuild,
    DTSDKName: `${sdkName}${sdkVersion}`,
    DTXcode: `${major.padStart(2, '0')}${minor}${patch}`,
    DTXcodeBuild: xcodeBuild,
    UIRequiredDeviceCapabilities: ['arm64'],
  });
}
// The Dev framework adds NshAppView.connectDevServer; production keeps the release framework.
const frameworkDir = path.join(dist, `embed/ios/${dev ? 'NativeShellDev' : 'NativeShell'}.xcframework`, device ? 'ios-arm64' : 'ios-arm64-simulator');
await access(path.join(frameworkDir, 'NativeShell.framework/NativeShell'));
const tandemSdkRoot = await resolveTandemNativeSdk('ios');
const tandemTransit = path.join(tandemSdkRoot, 'bindings/swift/Sources/Tandem/TandemTransit.swift');
await access(tandemTransit);
const tandemSliceDir = path.join(tandemSdkRoot, 'libtandem_sdk.xcframework', device ? 'ios-arm64' : 'ios-arm64-simulator');
const tandemHeadersDir = path.join(tandemSliceDir, 'Headers');
const tandemStaticLib = path.join(tandemSliceDir, 'libtandem_sdk.a');
await access(path.join(tandemHeadersDir, 'tandem.h'));
await access(path.join(tandemHeadersDir, 'module.modulemap'));
await access(tandemStaticLib);
if (!dev) await assertOtaSdk(dist, 'ios');
const output = process.env.NSH_IOS_BUILD_OUTPUT ? path.resolve(process.env.NSH_IOS_BUILD_OUTPUT) : path.join(packageRoot, '.nsh/out');
const app = path.join(output, dev ? 'YuriNative-Dev.app' : 'YuriNative.app');
const staging = path.join(output, `YuriNative-${device ? 'device' : dev ? 'dev' : 'simulator'}-${randomUUID()}.staging.app`);
const bundle = path.join(staging, 'nsh');
const symbols = path.join(output, 'symbols-ios');
await mkdir(output, { recursive: true });
await mkdir(staging, { recursive: true });
process.once('exit', () => rmSync(staging, { recursive: true, force: true }));
const localBrand = path.join(packageRoot, 'assets/brand');
await mkdir(localBrand, { recursive: true });
for (const name of ['yuri-b-icon-light.svg', 'yuri-b-mark-black.svg', 'yuri-b-mark-white.svg', 'yuri-wordmark-black.svg', 'yuri-wordmark-white.svg']) {
  await cp(path.join(workspaceRoot, 'assets/brand/yuri', name), path.join(localBrand, name));
}
// The dev host loads its JS from the hot-reload server, so no bundle is compiled or staged for it.
if (!dev) {
  const sourceStage = await stageNativeApplication({ root: path.join(output, `native-source-${randomUUID()}`), workspaceRoot });
  try {
    run(nsh, ['build', sourceStage.entry, '--release', '--out', bundle], false, sourceStage.cwd);
    const assetEvidence = await validateNativeApplicationBundle(bundle, sourceStage.manifest);
    if (device) await archiveMobileSources(bundle, symbols);
    await writeFile(path.join(output, 'native-application-evidence.json'), JSON.stringify({
      ...sourceStage.manifest,
      bundleSHA256: createHash('sha256').update(await readFile(path.join(bundle, 'bundle.nshc'))).digest('hex'),
      assetEvidence,
    }, null, 2) + '\n');
  } finally {
    await rm(sourceStage.root, { recursive: true, force: true });
  }
  await writeShellOtaConfig(release, dist, 'ios', staging);
}
await stageTerminalOfflineResources(staging, workspaceRoot);
run(process.execPath, [path.join(packageRoot, 'scripts/build-gui-plugin-preview.mjs'), '--out', path.join(staging, 'gui-plugin-preview')]);
const fontRoot = path.join(packageRoot, 'assets/fonts/jetbrains-mono');
const fontManifest = JSON.parse(await readFile(path.join(fontRoot, 'manifest.json'), 'utf8'));
const fontOutput = path.join(staging, 'fonts/jetbrains-mono');
const fontNames = [];
await mkdir(fontOutput, { recursive: true });
for (const [name, checksum] of Object.entries(fontManifest.sha256)) {
  if (!/^(JetBrainsMono-[A-Za-z]+\.ttf|OFL\.txt)$/.test(name)) throw new Error('Invalid bundled font asset name');
  const bytes = await readFile(path.join(fontRoot, name));
  if (createHash('sha256').update(bytes).digest('hex') !== checksum) throw new Error(`Bundled font checksum mismatch: ${name}`);
  await cp(path.join(fontRoot, name), path.join(fontOutput, name));
  if (name.endsWith('.ttf')) fontNames.push(`fonts/jetbrains-mono/${name}`);
}
await cp(path.join(fontRoot, 'manifest.json'), path.join(fontOutput, 'manifest.json'));
const brandCatalog = path.join(staging, 'YuriBrand.xcassets');
run('xcrun', ['swift', path.join(packageRoot, 'scripts/generate-branding.swift'), workspaceRoot, brandCatalog]);
const iconInfo = path.join(output, 'assetcatalog-info.plist');
run('xcrun', ['actool', brandCatalog, '--compile', staging, '--platform', sdkName, '--minimum-deployment-target', '15.0', '--target-device', 'iphone', '--target-device', 'ipad', '--app-icon', 'AppIcon', '--output-partial-info-plist', iconInfo, '--output-format', 'human-readable-text', '--warnings', '--notices']);
await rm(brandCatalog, { recursive: true });
run('xcrun', ['ibtool', '--compile', path.join(staging, 'LaunchScreen.storyboardc'), path.join(packageRoot, 'ios/LaunchScreen.storyboard'), '--minimum-deployment-target', '15.0', '--target-device', 'iphone', '--target-device', 'ipad', '--module', 'YuriNative', '--errors', '--warnings', '--notices']);
const sources = (await readdir(path.join(packageRoot, 'ios'))).filter(name => name.endsWith('.swift')).sort().map(name => path.join(packageRoot, 'ios', name));
const widgetIOS = path.join(packageRoot, 'ios/LiveActivityWidget');
const activityAttributes = path.join(widgetIOS, 'YuriActivityAttributes.swift');
sources.push(activityAttributes, tandemTransit);
const widgetBundleID = 'com.yee94.yuri.nsh.LiveActivity';
const widget = path.join(staging, 'PlugIns', 'YuriLiveActivity.appex');
await mkdir(widget, { recursive: true });
run('xcrun', ['--sdk', sdkName, 'swiftc', '-parse-as-library', '-application-extension', '-O', '-sdk', sdk,
  '-target', `arm64-apple-ios17.0${device ? '' : '-simulator'}`, '-module-name', 'YuriLiveActivityWidget', '-D', 'YURI_NSH_ACTIVITY_WIDGET',
  '-Xlinker', '-e', '-Xlinker', '_NSExtensionMain',
  activityAttributes, path.join(widgetIOS, 'YuriLiveActivity.swift'), path.join(widgetIOS, 'Widget.swift'),
  '-o', path.join(widget, 'YuriLiveActivity')]);
const widgetInfo = path.join(widget, 'Info.plist');
await writeFile(widgetInfo, JSON.stringify({
  ...storeMetadata,
  CFBundleDevelopmentRegion: 'en', CFBundleDisplayName: 'Yuri Live Activity', CFBundleExecutable: 'YuriLiveActivity', CFBundleIdentifier: widgetBundleID,
  CFBundleInfoDictionaryVersion: '6.0', CFBundleName: 'YuriLiveActivity', CFBundlePackageType: 'XPC!',
  CFBundleShortVersionString: release.version.split('-')[0], CFBundleVersion: String(release.build),
  CFBundleSupportedPlatforms: [device ? 'iPhoneOS' : 'iPhoneSimulator'], MinimumOSVersion: '17.0', UIDeviceFamily: [1, 2],
  NSExtension: { NSExtensionPointIdentifier: 'com.apple.widgetkit-extension' },
}));
run('plutil', ['-convert', 'xml1', widgetInfo]);
const simulatorEntitlements = path.join(output, 'simulator-entitlements.plist');
if (!device) {
  await writeFile(simulatorEntitlements, JSON.stringify({ 'application-identifier': 'com.yee94.yuri.nsh', 'keychain-access-groups': ['com.yee94.yuri.nsh'], 'get-task-allow': true }));
  run('plutil', ['-convert', 'xml1', simulatorEntitlements]);
}
// Simulator securityd reads simulated entitlements from Mach-O, as Xcode's linker does.
// Putting iOS application entitlements in the macOS ad hoc signature prevents launch.
const simulatorLinkFlags = device ? [] : ['-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__entitlements', '-Xlinker', simulatorEntitlements];
const frameworks = ['UIKit', 'UserNotifications', 'Foundation', 'Security', 'AuthenticationServices', 'AVFoundation', 'AVKit', 'QuickLook', 'Speech', 'CoreMedia', 'CoreVideo', 'CoreGraphics', 'CoreText', 'QuartzCore', 'ImageIO', 'Photos', 'PhotosUI', 'UniformTypeIdentifiers', 'WebKit', 'SafariServices', 'Network', 'SystemConfiguration', 'AudioToolbox', 'JavaScriptCore'];
const swiftStage = path.join(output, `swift-source-${randomUUID()}`);
await mkdir(swiftStage);
try {
  const swiftSources = await Promise.all(sources.map(async source => {
    const destination = path.join(swiftStage, path.basename(source));
    await cp(source, destination);
    return destination;
  }));
  run('xcrun', ['--sdk', sdkName, 'swiftc', '-swift-version', '5', '-O', '-sdk', sdk, '-target', `arm64-apple-ios15.0${device ? '' : '-simulator'}`, '-F', frameworkDir, '-framework', 'NativeShell', '-I', tandemHeadersDir, ...(dev ? ['-D', 'YURI_NSH_DEV'] : []), ...frameworks.flatMap(name => ['-framework', name]), '-lc++', '-lz', '-lsqlite3', '-Xlinker', '-ObjC', ...simulatorLinkFlags, ...swiftSources, tandemStaticLib, '-o', path.join(staging, 'YuriNative')]);
} finally {
  await rm(swiftStage, { recursive: true, force: true });
}
if (device) {
  const binary = path.join(staging, 'YuriNative');
  await cp(binary, path.join(symbols, 'YuriNative'));
  run('xcrun', ['strip', '-x', binary]);
}
const photoUsage = JSON.parse(await readFile(path.join(packageRoot, 'ios/PhotoLibraryUsage.json'), 'utf8'));
const { schemes } = JSON.parse(await readFile(path.join(packageRoot, 'nsh.json'), 'utf8'));
await cp(path.join(packageRoot, 'RuntimeRecovery.json'), path.join(staging, 'RuntimeRecovery.json'));
const stagedTandemProfile = await stageTandemBuildProfile(staging);
if (stagedTandemProfile) {
  console.log(`Embedded Tandem build profile: ${stagedTandemProfile.profile.directoryUrl} (issuer=${stagedTandemProfile.profile.issuerId.slice(0, 12)}…)`);
}
const photoLocales = ['en', 'zh-Hans', 'zh-Hant', 'ja', 'ko', 'fr', 'es', 'pl', 'pt-BR', 'uk'];
if (Object.keys(photoUsage).length !== photoLocales.length || photoLocales.some(locale => typeof photoUsage[locale] !== 'string' || !photoUsage[locale].trim())) throw new Error('Missing localized photo library usage description');
for (const locale of photoLocales) {
  const localized = path.join(staging, `${locale}.lproj`);
  await mkdir(localized, { recursive: true });
  await writeFile(path.join(localized, 'InfoPlist.strings'), `"NSPhotoLibraryAddUsageDescription" = ${JSON.stringify(photoUsage[locale])};\n`);
}
const plist = {
  ...storeMetadata,
  ...(store && nonExemptEncryption !== undefined ? { ITSAppUsesNonExemptEncryption: nonExemptEncryption === 'true' } : {}),
  CFBundleDevelopmentRegion: 'en', CFBundleDisplayName: 'Yuri Native', CFBundleExecutable: 'YuriNative',
  CFBundleIdentifier: 'com.yee94.yuri.nsh', CFBundleInfoDictionaryVersion: '6.0', CFBundleName: 'YuriNative',
  CFBundlePackageType: 'APPL', CFBundleShortVersionString: release.version.split('-')[0], CFBundleVersion: String(release.build),
  CFBundleSupportedPlatforms: [device ? 'iPhoneOS' : 'iPhoneSimulator'], MinimumOSVersion: '15.0',
  LSRequiresIPhoneOS: true, UIDeviceFamily: [1, 2], UILaunchStoryboardName: 'LaunchScreen',
  UIApplicationSceneManifest: {
    UIApplicationSupportsMultipleScenes: false,
    UISceneConfigurations: {
      UIWindowSceneSessionRoleApplication: [{ UISceneDelegateClassName: 'YuriSceneDelegate' }],
    },
  },
  CADisableMinimumFrameDurationOnPhone: true,
  UIAppFonts: fontNames,
  UISupportedInterfaceOrientations: ['UIInterfaceOrientationPortrait', 'UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight'],
  'UISupportedInterfaceOrientations~ipad': [
    'UIInterfaceOrientationPortrait', 'UIInterfaceOrientationPortraitUpsideDown',
    'UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight',
  ],
  NSCameraUsageDescription: '扫描 Yuri Host 配对二维码，扫描后由你确认连接。',
  NSMicrophoneUsageDescription: '使用麦克风将语音输入为聊天文字。',
  NSSpeechRecognitionUsageDescription: '使用系统语音识别将语音转换为聊天文字。',
  NSLocalNetworkUsageDescription: '连接你选择的局域网 Yuri Host。',
  NSPhotoLibraryAddUsageDescription: photoUsage.en,
  NSAppTransportSecurity: { NSAllowsArbitraryLoads: true },
  UIBackgroundModes: ['audio'],
  NSSupportsLiveActivities: !device || !process.env.NSH_SIGN_IDENTITY || Boolean(process.env.NSH_WIDGET_PROVISIONING_PROFILE),
  CFBundleURLTypes: [{ CFBundleURLName: 'com.yee94.yuri.nsh', CFBundleURLSchemes: schemes },
    { CFBundleURLName: widgetBundleID, CFBundleURLSchemes: ['yuri-nsh'] }],
};
const info = path.join(staging, 'Info.plist');
const compiledIconInfo = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', iconInfo], true));
await writeFile(info, JSON.stringify({ ...plist, ...compiledIconInfo }));
run('plutil', ['-convert', 'xml1', info]);
await access(path.join(staging, 'Assets.car'));
if (compiledIconInfo.CFBundleIcons?.CFBundlePrimaryIcon?.CFBundleIconName !== 'AppIcon') throw new Error('Compiled asset catalog does not declare the primary AppIcon');
const requestedWebcredentials = (process.env.NSH_WEBCREDENTIALS_DOMAINS ?? '').split(',').map(value => value.trim()).filter(Boolean);
if (new Set(requestedWebcredentials).size !== requestedWebcredentials.length || requestedWebcredentials.some(domain => {
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain) || domain.length > 253 || domain.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return true;
  const url = new URL(`https://${domain}`);
  return url.hostname !== domain || !!url.port || url.pathname !== '/' || !!url.search || !!url.hash;
})) throw new Error('NSH_WEBCREDENTIALS_DOMAINS must contain unique canonical RP hostnames');
if (requestedWebcredentials.length && (!device || !identity)) throw new Error('Webcredentials domains require a signed device build');
if (device && identity) {
  if (!process.env.NSH_PROVISIONING_PROFILE) throw new Error('Development device signing requires NSH_PROVISIONING_PROFILE');
  const profile = path.resolve(process.env.NSH_PROVISIONING_PROFILE);
  const decoded = path.join(output, 'development-profile.plist');
  await writeFile(decoded, run('security', ['cms', '-D', '-i', profile], true));
  // Extract JSON-compatible fields separately: a complete profile contains Data and Date values.
  const entitlements = JSON.parse(run('plutil', ['-extract', 'Entitlements', 'json', '-o', '-', decoded], true));
  const prefixes = JSON.parse(run('plutil', ['-extract', 'ApplicationIdentifierPrefix', 'json', '-o', '-', decoded], true));
  const expiration = run('plutil', ['-extract', 'ExpirationDate', 'raw', '-o', '-', decoded], true);
  const appID = entitlements?.['application-identifier'];
  const expectedID = `${prefixes[0]}.com.yee94.yuri.nsh`;
  if (!appID || !(appID === expectedID || (appID.endsWith('*') && expectedID.startsWith(appID.slice(0, -1))))) throw new Error('Provisioning profile does not cover com.yee94.yuri.nsh');
  if (store) {
    if (appID !== expectedID || entitlements['get-task-allow'] !== false || entitlements['beta-reports-active'] !== true) throw new Error('Use an App Store distribution profile for the exact app ID');
  } else {
    const devices = JSON.parse(run('plutil', ['-extract', 'ProvisionedDevices', 'json', '-o', '-', decoded], true));
    if (!devices.length || entitlements['get-task-allow'] !== true) throw new Error('Use an iOS development provisioning profile, not a distribution profile');
  }
  if (!Number.isFinite(Date.parse(expiration)) || new Date(expiration) <= new Date()) throw new Error('Provisioning profile has expired or has no valid expiration');
  const signingEntitlements = {
    'application-identifier': expectedID,
    'com.apple.developer.team-identifier': entitlements['com.apple.developer.team-identifier'],
    'get-task-allow': !store,
    'keychain-access-groups': [expectedID],
  };
  if (store) signingEntitlements['beta-reports-active'] = true;
  const pushEnvironment = entitlements['aps-environment'];
  if (appID === expectedID && pushEnvironment === (store ? 'production' : 'development')) {
    signingEntitlements['aps-environment'] = pushEnvironment;
    plist.YuriAPNSEnvironment = pushEnvironment;
  }
  if (store && !plist.YuriAPNSEnvironment) throw new Error('App Store signing requires a profile with production APS for the exact app ID');
  if (requestedWebcredentials.length) {
    const domains = requestedWebcredentials.map(domain => `webcredentials:${domain}`);
    const permitted = entitlements['com.apple.developer.associated-domains'];
    if (!Array.isArray(permitted) || domains.some(domain => !permitted.includes('*') && !permitted.includes(domain))) throw new Error('Provisioning profile does not authorize the requested webcredentials domains');
    signingEntitlements['com.apple.developer.associated-domains'] = domains;
    plist.YuriWebcredentialsDomains = domains;
  }
  await writeFile(info, JSON.stringify({ ...plist, ...compiledIconInfo }));
  run('plutil', ['-convert', 'xml1', info]);
  if (process.env.NSH_WIDGET_PROVISIONING_PROFILE) {
    const widgetProfile = path.resolve(process.env.NSH_WIDGET_PROVISIONING_PROFILE);
    const decodedWidget = path.join(output, 'widget-profile.plist');
    await writeFile(decodedWidget, run('security', ['cms', '-D', '-i', widgetProfile], true));
    const permitted = JSON.parse(run('plutil', ['-extract', 'Entitlements', 'json', '-o', '-', decodedWidget], true));
    const widgetAppID = `${prefixes[0]}.${widgetBundleID}`;
    const expiration = Date.parse(run('plutil', ['-extract', 'ExpirationDate', 'raw', '-o', '-', decodedWidget], true));
    if (permitted['application-identifier'] !== widgetAppID || permitted['get-task-allow'] !== !store ||
        permitted['com.apple.developer.team-identifier'] !== signingEntitlements['com.apple.developer.team-identifier'] ||
        !Number.isFinite(expiration) || expiration <= Date.now()) throw new Error('Widget profile must match the app team, extension identifier and signing mode');
    const widgetEntitlements = path.join(output, 'widget-entitlements.plist');
    await writeFile(widgetEntitlements, JSON.stringify({
      'application-identifier': widgetAppID,
      'com.apple.developer.team-identifier': permitted['com.apple.developer.team-identifier'],
      'get-task-allow': !store,
    }));
    run('plutil', ['-convert', 'xml1', widgetEntitlements]);
    await cp(widgetProfile, path.join(widget, 'embedded.mobileprovision'));
    run('codesign', ['--force', '--sign', identity, '--entitlements', widgetEntitlements, '--timestamp=none', widget]);
  } else if (store) {
    throw new Error('App Store signing requires NSH_WIDGET_PROVISIONING_PROFILE for the Live Activity extension');
  } else {
    await rm(widget, { recursive: true });
  }
  const entitlementsPath = path.join(output, 'development-entitlements.plist');
  await writeFile(entitlementsPath, JSON.stringify(signingEntitlements));
  run('plutil', ['-convert', 'xml1', entitlementsPath]);
  await cp(profile, path.join(staging, 'embedded.mobileprovision'));
  run('codesign', ['--force', '--sign', identity, '--entitlements', entitlementsPath, '--timestamp=none', staging]);
} else if (!device) {
  run('codesign', ['--force', '--sign', '-', '--timestamp=none', widget]);
  run('codesign', ['--force', '--sign', '-', '--timestamp=none', staging]);
}
await rm(app, { recursive: true, force: true });
await rename(staging, app);
console.log(`Built ${device ? (store ? 'App Store-signed' : identity ? 'development-signed device' : 'unsigned device') : dev ? 'arm64 simulator hot-reload' : 'arm64 simulator'} app: ${app}`);
