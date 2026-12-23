import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { KIND: kind, TARGET: target, GITHUB_OUTPUT: output } = process.env;
const command = (file, ...args) => execFileSync(file, args, { encoding: 'utf8' }).trim();
const emit = (name, value) => appendFileSync(output, `${name}=${value}\n`);
const hash = createHash('sha256');
const add = value => hash.update(JSON.stringify(value)).update('\0');
function input(file) {
  if (statSync(file).isDirectory()) {
    for (const name of readdirSync(file).sort()) input(`${file}/${name}`);
  } else {
    add([file, createHash('sha256').update(readFileSync(file)).digest('hex')]);
  }
}
const key = label => `yuri-build-v1-${label}-${target}-${hash.copy().digest('hex')}`;
if (!target || !/^[a-z0-9_-]+$/.test(target)) throw new Error('Invalid build target');
add([kind, target, process.platform, process.arch]);
add(readFileSync(fileURLToPath(new URL('action.yml', import.meta.url)), 'utf8'));
if (kind === 'bun') {
  add(command('bun', '--revision'));
  input('bun.lock');
  input('patches');
  input('scripts/install-release-dependencies.mjs');
  emit('root', 'packages/nsh/.nsh/ci-toolchain');
  emit('entry', 'bun-cache');
} else {
  if (!['desktop', 'gateway'].includes(kind)) throw new Error('Invalid Rust build');
  const desktop = kind === 'desktop';
  const crate = desktop ? 'packages/nsh/desktop' : 'packages/gateway-native';
  const windows = process.platform === 'win32';
  const host = command('rustc', '-vV');
  if (desktop && !host.split(/\r?\n/).includes(`host: ${target}`)) throw new Error('Desktop host mismatch');
  add([host, command('cargo', '-V'), process.env.ImageOS]);
  for (const name of Object.keys(process.env).sort()) {
    if (/^(RUSTFLAGS|RUSTC_WRAPPER|CARGO_(ENCODED_RUSTFLAGS|PROFILE_.*|TARGET_.*_(LINKER|RUSTFLAGS))|CC|CXX|CFLAGS|SDKROOT|MACOSX_DEPLOYMENT_TARGET|RC)$/.test(name)) add([name, process.env[name]]);
  }
  if (process.platform === 'darwin') add([command('xcodebuild', '-version'), command('xcrun', '--sdk', 'macosx', '--show-sdk-version')]);
  if (windows) {
    // Track the active toolsets, not unrelated updates to the hosted runner image.
    const programs = process.env['ProgramFiles(x86)'];
    const vswhere = `${programs}/Microsoft Visual Studio/Installer/vswhere.exe`;
    const kits = `${programs}/Windows Kits/10/bin`;
    if (existsSync(vswhere) && existsSync(kits)) {
      const vs = command(vswhere, '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationVersion');
      add([vs || process.env.ImageVersion, readdirSync(kits).filter(name => /^10\./.test(name)).sort()]);
    } else add(process.env.ImageVersion);
  }
  for (const file of ['Cargo.toml', 'Cargo.lock']) input(`${crate}/${file}`);
  for (const file of ['.cargo/config.toml', `${crate}/.cargo/config.toml`, `${crate}/build.rs`]) {
    if (existsSync(file)) input(file);
  }
  if (desktop) {
    input('packages/nsh/scripts/build-desktop.mjs');
    input(`${crate}/window-appearance`);
    input(`${crate}/terminal-cell-press`);
    if (windows) {
      input(`${crate}/windows-input`);
      input('packages/nsh/scripts/windows-app.rc');
      input('packages/nsh/scripts/windows-installer.ico');
    } else input(`${crate}/native`);
    emit('deps', key('desktop-deps'));
    input('packages/nsh/nsh.json');
    emit('root', `${crate}/target/release`);
    emit('entry', `yuri-nsh-desktop${windows ? '.exe' : ''}`);
  } else {
    emit('root', 'packages/nsh/.nsh/ci-toolchain');
    emit('entry', 'gateway');
  }
  input(`${crate}/src`);
}
emit('key', key(kind));
