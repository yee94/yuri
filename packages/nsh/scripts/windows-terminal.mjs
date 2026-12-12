import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Gateway resolves the optional PTY backend dynamically, outside the web dependency graph.
export function stageWindowsTerminal(server) {
  const source = fileURLToPath(new URL('../../../node_modules/bun-pty/', import.meta.url));
  const target = path.join(server, 'node_modules', 'bun-pty');
  for (const file of [
    'package.json', 'LICENSE', 'src/index.ts', 'src/terminal.ts', 'src/interfaces.ts',
    'rust-pty/target/release/rust_pty.dll',
  ]) {
    const dest = path.join(target, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(path.join(source, file), dest);
  }
}

// Exercise the staged module and native DLL, outside the build process. The marker
// is expanded by cmd so merely echoing the input does not pass the check.
export function verifyWindowsTerminal(bun, server) {
  execFileSync(bun, ['--smol', '-e', `
    import { spawn } from './node_modules/bun-pty/src/index.ts';
    const shell = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/q'], { cols: 80, rows: 24 });
    const timer = setTimeout(() => { shell.kill(); process.exit(1); }, 10000);
    let output = '';
    shell.onData(chunk => {
      output += chunk;
      if (output.includes('YURI_PTY_42')) {
        clearTimeout(timer);
        shell.kill();
      }
    });
    shell.resize(100, 30);
    shell.write('set YURI_PTY_TEST=42\\recho YURI_PTY_%YURI_PTY_TEST%\\r');
  `], { cwd: server, env: { ...process.env, BUN_PTY_LIB: '' }, timeout: 15000 });
}
