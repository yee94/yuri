import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const version = '0.7.2';
const [platform, ...abis] = process.argv.slice(2);
if (!['ios', 'android'].includes(platform) || (platform === 'ios' && abis.length)) throw new Error('Usage: node build-ota-sdk.mjs ios|android [android ABI ...]');
const output = fileURLToPath(new URL('../.nsh/', import.meta.url));
mkdirSync(output, { recursive: true });
const work = mkdtempSync(path.join(output, 'ota-sdk-'));
const archive = path.join(work, 'source.tar.gz');
const source = path.join(work, `nsh-${version}`);
const run = (command, args, cwd = work) => execFileSync(command, args, { cwd, stdio: 'inherit' });
run('curl', ['--fail', '--silent', '--show-error', '--location', `https://codeload.github.com/longbridge/nsh/tar.gz/refs/tags/v${version}`, '--output', archive]);
if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== '946ac400b7fa90415940b2adeeb2b9f810bc70307c20370eacafab47246eee2e') {
  throw new Error(`Unexpected NSH ${version} source archive`);
}
run('tar', ['-xzf', archive]);
// xtask embeds its checkout path and reads build products directly from it.
process.env.CARGO_TARGET_DIR = path.join(source, 'target');

// Upstream's packaged launchers already own verification, trial and rollback.
// Use the same entry points for the embedded shells and expose the existing channel selector to package checks.
function edit(file, before, after) {
  const target = path.join(source, file);
  const text = readFileSync(target, 'utf8');
  if (text.split(before).length !== 2) throw new Error(`NSH ${version} source mismatch in ${file}`);
  writeFileSync(target, text.replace(before, () => after));
}

edit('crates/nsh-core/src/runtime/updater.rs', 'struct PackageCheckOptions {', 'struct PackageCheckOptions {\n    /// A signed manifest channel declared by the installed app.\n    pub(crate) channel: Option<String>,');
edit('crates/nsh-core/src/runtime/updater.rs', 'let locale = options.and_then(|options| options.locale);\n        Later::new(native::check_package(sys, locale))', 'let options = options.unwrap_or_default();\n        Later::new(native::check_package_channel(sys, options.channel, options.locale))');
edit('crates/nsh-core/src/runtime/updater.rs', `    pub(super) async fn check_package(
        sys: System,
        locale: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`, `    #[cfg(test)]
    pub(super) async fn check_package(sys: System, locale: Option<String>) -> Result<Option<PackageUpdate>, JsError> {
        check_package_channel(sys, None, locale).await
    }

    pub(super) async fn check_package_channel(
        sys: System,
        channel: Option<String>,
        locale: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`);
edit('crates/nsh-core/src/runtime/updater.rs', 'let config = Config::parse(&bytes).map_err(|e| e.to_string())?;\n            if config.package_roots()', 'let config = Config::parse(&bytes).map_err(|e| e.to_string())?;\n            let config = match channel {\n                Some(name) => config.channel(&name).map_err(|e| e.to_string())?,\n                None => config,\n            };\n            if config.package_roots()');
edit('crates/nsh-core/src/runtime/updater.rs', `    pub(super) async fn check_package(
        sys: System,
        _: Option<String>,
    ) -> Result<Option<PackageUpdate>, JsError> {`, `    #[cfg(test)]
    pub(super) async fn check_package(sys: System, locale: Option<String>) -> Result<Option<PackageUpdate>, JsError> {
        check_package_channel(sys, None, locale).await
    }

    pub(super) async fn check_package_channel(
        sys: System,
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
  run('cargo', ['xtask', 'ios-embed', '--no-catalyst', '--no-dev'], source);
} else {
  edit('crates/nsh-platform-android/java/com/longbridge/nsh/NshView.java', '    boolean loadAssetBundle(String dir, boolean packages)', '    public boolean loadAssetBundle(String dir, boolean packages)');
  run('cargo', ['xtask', 'android-embed', '--no-dev', ...abis.flatMap(abi => ['--abi', abi])], source);
}

const dist = path.join(source, 'dist/nsh');
writeFileSync(path.join(dist, `yuri-ota-sdk-${platform}`), `${version}\n`);
const destination = path.join(output, `ota-sdk-${platform}-${path.basename(work)}`);
renameSync(dist, destination);
console.log(destination);
