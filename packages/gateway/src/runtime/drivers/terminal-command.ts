import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';

type Launch = { command: string; args: string[] };
type Check = { file: string; shim?: boolean };
type Result = boolean | string;
const maxShim = 64 * 1024;

function windowsPath(value: string) {
  return value.replace(/^"(.*)"$/, '$1').replace(/^\/([a-z])\//i, (_, drive: string) => `${drive.toUpperCase()}:/`);
}

function absoluteWindowsPath(value: string) {
  return /^[a-z]:[\\/]/i.test(value) || /^\\\\[^?.\\][^\\]*\\[^\\]+/.test(value);
}

// Read only the literal launch target of npm-style wrappers. Never evaluate batch
// syntax, inherit wrapper flags, or pass any part of the conversation to cmd.exe.
function shimTarget(file: string, source: string) {
  const dir = win32.dirname(file);
  const matches = source.matchAll(/(?:^|&)[ \t]*@?(?:("%_prog%"|"?(?:(?:%~dp0|%dp0%)[\\/]?)?(?:node|bun)(?:\.exe)?"?)[ \t]+)?"(?:%~dp0|%dp0%)[\\/]?([^"%\r\n]+)"[ \t]+%\*[ \t]*$/gim);
  let target: { file: string; runtime?: string } | undefined;
  for (const [, launcher, relative] of matches) {
    const parts = relative!.split(/[\\/]/);
    if (parts[0] === '..' && win32.basename(dir).toLowerCase() === '.bin' &&
      win32.basename(win32.dirname(dir)).toLowerCase() === 'node_modules') parts.shift();
    else if (parts[0] === '..' && parts[1] === 'install' && parts[2] === 'global' && parts[3] === 'node_modules') parts.splice(0, 4);
    else if (parts[0] === 'node_modules') parts.shift();
    else return;
    if (parts.length < 2 || parts.some(part => !/^[\w@+.-]+$/.test(part) || part.endsWith('.'))) return;
    const entry = win32.join(dir, relative!);
    let runtime: string | undefined;
    if (launcher) {
      runtime = launcher.toLowerCase() === '"%_prog%"'
        ? /^\s*set\s+"?_prog=(node|bun)(?:\.exe)?"?\s*$/im.exec(source)?.[1]?.toLowerCase()
        : /(node|bun)(?:\.exe)?"?$/i.exec(launcher)?.[1]?.toLowerCase();
      const ext = win32.extname(entry);
      if (!runtime || (ext && !/\.[cm]?js$/i.test(ext) && !(runtime === 'bun' && /\.[cm]?ts$/i.test(ext)))) return;
    } else if (!/\.exe$/i.test(entry)) return;
    if (target && (entry !== target.file || runtime !== target.runtime)) return;
    target = { file: entry, runtime };
  }
  return target;
}

// Discovery can await filesystem operations. The existing process API must return
// its child synchronously. Both walk exactly the same search and validation steps.
function* search(command: string, args: readonly string[], env: NodeJS.ProcessEnv, windows: boolean): Generator<Check, Launch | undefined, Result> {
  if (!command || command.includes('\0')) return;
  if (!windows) {
    const files = posix.isAbsolute(command) ? [command] : command.includes('/') ? [] :
      (env.PATH ?? '').split(':').filter(posix.isAbsolute).map(dir => posix.join(dir, command));
    for (const file of files) if (yield { file }) return { command: file, args: [...args] };
    return;
  }
  const path = Object.entries(env).findLast(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const dirs = path.split(';').map(windowsPath).filter(absoluteWindowsPath);
  const name = windowsPath(command);
  const absolute = absoluteWindowsPath(name);
  if (!absolute && /[\\/:]/.test(name)) return;
  const bases = absolute ? [win32.normalize(name)] : dirs.map(dir => win32.join(dir, name));
  const ext = win32.extname(name).toLowerCase();
  const suffixes = ext ? [''] : ['.exe', '.com', '.cmd', '.bat'];
  for (const suffix of suffixes) for (const base of bases) {
    const file = base + suffix;
    const extension = ext || suffix;
    if (extension === '.exe' || extension === '.com') {
      if (yield { file }) return { command: file, args: [...args] };
      continue;
    }
    if (extension !== '.cmd' && extension !== '.bat') continue;
    const source = yield { file, shim: true };
    if (typeof source !== 'string') continue;
    const entry = shimTarget(file, source);
    if (!entry || !(yield { file: entry.file })) continue;
    if (!entry.runtime) return { command: entry.file, args: [...args] };
    for (const dir of [win32.dirname(file), ...dirs]) {
      const runtime = win32.join(dir, `${entry.runtime}.exe`);
      if (yield { file: runtime }) return { command: runtime, args: [entry.file, ...args] };
    }
  }
}

function inspect({ file, shim }: Check): Result {
  try {
    const info = statSync(file);
    if (!info.isFile()) return false;
    if (shim) return info.size <= maxShim && readFileSync(file, 'utf8');
    accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

export function resolveTerminalCommand(command: string, args: readonly string[], env: NodeJS.ProcessEnv,
  windows = process.platform === 'win32', check = inspect): Launch | undefined {
  const candidates = search(command, args, env, windows);
  let step = candidates.next();
  while (!step.done) step = candidates.next(check(step.value));
  return step.value;
}

export async function terminalInstalled(command: string): Promise<boolean> {
  const candidates = search(command, [], process.env, process.platform === 'win32');
  let step = candidates.next();
  while (!step.done) {
    const { file, shim } = step.value;
    let result: Result = false;
    try {
      const info = await stat(file);
      if (info.isFile()) {
        if (shim) result = info.size <= maxShim && await readFile(file, 'utf8');
        else {
          await access(file, constants.X_OK);
          result = true;
        }
      }
    } catch { /* Missing or inaccessible PATH entry. */ }
    step = candidates.next(result);
  }
  return Boolean(step.value);
}
