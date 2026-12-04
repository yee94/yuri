import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stageIsolatedNshRoot } from './isolated-nsh-fixture.mjs';

export const connectionEditorProductionCapabilities = [
  'camera.canScan', 'feedback.layout', 'native.diagnostics.status',
  'connection.list', 'connection.editor', 'connection.rename', 'connection.edit', 'connection.connect',
  'runtime.request', 'runtime.stream', 'runtime.stop', 'appearance.reset', 'appearance.apply',
  'notification.configure', 'connectionEditor.fixture.audit',
];

/** Unique app identity, config, Host bundle, bytecode and Storage per case. No production file is written. */
export function withConnectionEditorProductionFixture(root, run) {
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(path.join(parent, 'nsh-connection-editor-production-'));
  try {
    const directory = stageIsolatedNshRoot(root, temporary);
    const entry = 'App.tsx', host = path.join(directory, 'host.js');
    writeFileSync(path.join(directory, 'nsh.json'), JSON.stringify({
      name: 'Connection editor production fixture', id: 'example.yuri.connection-editor.' + path.basename(temporary).replace(/[^a-z0-9]/gi, '').toLowerCase(),
      version: '0.1.0', build: 1, theme: path.join(directory, 'theme.json'),
      capabilities: { host: connectionEditorProductionCapabilities },
    }));
    writeFileSync(path.join(directory, 'tsconfig.json'), JSON.stringify({ extends: path.join(root, 'tsconfig.json'), include: ['App.tsx'] }));
    const fixture = 'tests/connection-editor-production-fixture.tsx';
    mkdirSync(path.join(directory, 'tests'));
    copyFileSync(path.join(root, fixture), path.join(directory, fixture));
    writeFileSync(path.join(directory, entry), `import './${fixture}';\n`);
    const build = spawnSync('bun', ['build', 'tests/connection-editor-production-host.js', '--target=browser', '--format=esm', '--outfile', host], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error('Connection editor strict Host bundle failed: ' + build.stdout + build.stderr);
    return run({ directory, entry, host });
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
