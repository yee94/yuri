import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nshVersion as version } from './nsh-toolchain.mjs';

const [platform, ...abis] = process.argv.slice(2);
if (!['ios', 'android'].includes(platform) || (platform === 'ios' && abis.length)) throw new Error('Usage: node build-ota-sdk.mjs ios|android [android ABI ...]');
const output = fileURLToPath(new URL('../.nsh/', import.meta.url));
const archiveHash = '2b9569b4771336c3cfefc8eb9c5b3ae8984c2e2ef0a10d26e8ef2efde8d2aca1';
const patches = [];

// Upstream's packaged launchers already own verification, trial and rollback.
// Use the same entry points for the embedded shells and expose the existing channel selector to package checks.
function edit(file, before, after) {
  patches.push({ file, before, after });
}

edit('crates/nsh-core/src/runtime/updater.rs', 'struct PackageCheckOptions {', 'struct PackageCheckOptions {\n    /// A signed manifest channel declared by the installed app.\n    pub(crate) channel: Option<String>,');
edit('crates/nsh-core/src/runtime/updater.rs', 'Later::new(native::check_package(sys, options.locale, options.url))', 'Later::new(native::check_package_channel(sys, options.locale, options.url, options.channel))');
edit('crates/nsh-core/src/runtime/updater.rs', `    pub(super) async fn check_package(
        sys: System,
        locale: Option<String>,
        url: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`, `    #[cfg(test)]
    pub(super) async fn check_package(sys: System, locale: Option<String>, url: Option<String>) -> Result<Option<PackageUpdate>, JsError> {
        check_package_channel(sys, locale, url, None).await
    }

    pub(super) async fn check_package_channel(
        sys: System,
        locale: Option<String>,
        url: Option<String>,
        channel: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`);
edit('crates/nsh-core/src/runtime/updater.rs', 'let config = Config::parse(&bytes).map_err(|e| e.to_string())?;\n            if config.package_roots()', 'let config = Config::parse(&bytes).map_err(|e| e.to_string())?;\n            let config = match channel {\n                Some(name) => config.channel(&name).map_err(|e| e.to_string())?,\n                None => config,\n            };\n            if config.package_roots()');
edit('crates/nsh-core/src/runtime/updater.rs', `    pub(super) async fn check_package(
        sys: System,
        _: Option<String>,
        _: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`, `    #[cfg(test)]
    pub(super) async fn check_package(sys: System, locale: Option<String>, url: Option<String>) -> Result<Option<PackageUpdate>, JsError> {
        check_package_channel(sys, locale, url, None).await
    }

    pub(super) async fn check_package_channel(
        sys: System,
        _: Option<String>,
        _: Option<String>,
        _: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`);

if (platform === 'ios') {
  edit('crates/nsh-platform-ios/src/embed.rs', `        let bundle = read.map_err(|err| format!("cannot read bundle {}: {err}", path.display()))?;
        app.view.set_asset_base(
            path.parent()
                .map(|dir| AssetBase::Directory(dir.join("assets"))),
        );
        app.view.load(bundle);`, `        let bundle = read.map_err(|err| format!("cannot read bundle {}: {err}", path.display()))?;
        let directory = path.parent();
        if let Some(resources) = directory.filter(|dir| crate::in_app_bundle(path) && dir.join("assets/nsh-updater.json").is_file()) {
            let support = SurfaceOptions::default().support_dir;
            let launch = nsh_engine::updates::launch(bundle, resources, support.as_deref());
            app.view.set_asset_base(Some(AssetBase::Directory(launch.assets)));
            app.view.load(launch.bundle);
        } else {
            app.view.set_asset_base(directory.map(|dir| AssetBase::Directory(dir.join("assets"))));
            app.view.load(bundle);
        }`);
} else {
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java', '    boolean loadAssetBundle(String dir, boolean packages)', '    public boolean loadAssetBundle(String dir, boolean packages)');
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java', `    /** The view's activity reported \`state\` (\`lifecycle()\`'s values). */
    private void activityState(Activity activity, int state) {
        if (activity != activity(getContext()) || state == lifecycle) return;`, `    private java.util.function.BooleanSupplier hostPresentation;

    /** Keep the current JS operation while a system document picker covers this activity. UI thread. */
    public void setHostPresentation(java.util.function.BooleanSupplier presenting) {
        hostPresentation = presenting;
    }

    /** The view's activity reported \`state\` (\`lifecycle()\`'s values). */
    private void activityState(Activity activity, int state) {
        if (activity != activity(getContext()) || state == lifecycle) return;
        if (state != 0 && hostPresentation != null && hostPresentation.getAsBoolean()) return;`);
  // A backdrop re-records everything behind the view and blurs its whole area on every frame, so Android never mounts one.
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java', 'decor.setBackdrop(v, fx.backdrop.blur);', 'decor.setBackdrop(v, 0);');
}

// xtask embeds its checkout path and reads build products directly from it.
const cache = path.join(output, 'ota-sdk-cache', platform);
const source = path.join(cache, 'source');
const target = path.join(source, 'target');
const dist = path.join(source, 'dist/nsh');
const staging = path.join(target, platform === 'ios' ? 'ios-embed' : 'android');
const marker = '.yuri-ota-sdk-source';
const sourceHash = createHash('sha256').update(JSON.stringify([version, archiveHash, patches])).digest('hex');
const lock = path.join(cache, 'build.lock');
mkdirSync(cache, { recursive: true });
try {
  mkdirSync(lock);
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  throw new Error(`The ${platform} OTA SDK build workspace is locked: ${lock}`, { cause: error });
}

let work;
let destination;
try {
  work = mkdtempSync(path.join(output, 'ota-sdk-'));
  prepareSource(work);
  rmSync(dist, { recursive: true, force: true });
  rmSync(staging, { recursive: true, force: true });
  const args = platform === 'ios'
    ? ['xtask', 'ios-embed', '--no-catalyst', '--no-dev']
    : ['xtask', 'android-embed', '--no-dev', ...abis.flatMap(abi => ['--abi', abi])];
  execFileSync('cargo', args, {
    cwd: source,
    env: { ...process.env, CARGO_TARGET_DIR: target, CARGO_INCREMENTAL: process.env.CARGO_INCREMENTAL ?? '0' },
    stdio: 'inherit',
  });
  writeFileSync(path.join(dist, `yuri-ota-sdk-${platform}`), `${version}\n`);
  destination = path.join(output, `ota-sdk-${platform}-${path.basename(work)}`);
  renameSync(dist, destination);
} finally {
  try {
    if (work) rmSync(work, { recursive: true, force: true });
    rmSync(dist, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
  } finally {
    rmdirSync(lock);
  }
}
console.log(destination);

function prepareSource(work) {
  try {
    if (readFileSync(path.join(source, marker), 'utf8') === sourceHash) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const archive = path.join(work, 'source.tar.gz');
  const checkout = path.join(work, `nsh-${version}`);
  const options = { cwd: work, stdio: 'inherit' };
  execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', `https://codeload.github.com/longbridge/nsh/tar.gz/refs/tags/v${version}`, '--output', archive], options);
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== archiveHash) {
    throw new Error(`Unexpected NSH ${version} source archive`);
  }
  execFileSync('tar', ['-xzf', archive], options);
  for (const { file, before, after } of patches) {
    const target = path.join(checkout, file);
    const text = readFileSync(target, 'utf8');
    if (text.split(before).length !== 2) throw new Error(`NSH ${version} source mismatch in ${file}`);
    writeFileSync(target, text.replace(before, () => after));
  }
  writeFileSync(path.join(checkout, marker), sourceHash);
  rmSync(source, { recursive: true, force: true });
  renameSync(checkout, source);
}
