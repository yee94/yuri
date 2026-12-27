import { execFile } from 'node:child_process';
import { readlink } from 'node:fs/promises';

// Display hints only. A process name cannot authorize actions or establish a chat runtime.
const names = new Set([
  'claude', 'codex', 'pi', 'opencode', 'gemini', 'amp', 'droid', 'cursor', 'copilot', 'kiro',
  'agy', 'qodercli', 'qwen', 'kimi', 'grok', 'hermes', 'mastracode', 'devin', 'cline', 'kilo',
  'omp', 'letta', 'goose', 'crush', 'commandcode', 'dsh',
]);
const aliases = new Map([
  ['claude-code', 'claude'], ['github-copilot', 'copilot'], ['cursor-agent', 'cursor'],
  ['kiro-cli', 'kiro'], ['antigravity', 'agy'], ['antigravity-cli', 'agy'], ['qoder', 'qodercli'],
  ['kilo-code', 'kilo'], ['kilocode', 'kilo'], ['open-code', 'opencode'], ['open_code', 'opencode'],
  ['qwen-code', 'qwen'], ['gemini-cli', 'gemini'], ['kimi-cli', 'kimi'], ['grok-cli', 'grok'],
  ['grok-build', 'grok'], ['command-code', 'commandcode'],
  ['npx-cli', 'npx'], ['npm-cli', 'npm'],
]);
const packages = new Map([
  ['@anthropic-ai/claude-code', 'claude'], ['@openai/codex', 'codex'],
  ['@mariozechner/pi-coding-agent', 'pi'], ['@earendil-works/pi-coding-agent', 'pi'],
  ['@google/gemini-cli', 'gemini'], ['opencode-ai', 'opencode'], ['@sourcegraph/amp', 'amp'],
  ['happy-coder', 'happy'], ['@musistudio/claude-code-router', 'ccr'],
  ['command-code', 'commandcode'], ['@deepseek-ai/dsh', 'dsh'],
]);

function program(token: string): string {
  const file = token.replaceAll('\\', '/').toLowerCase();
  const base = file.slice(file.lastIndexOf('/') + 1).replace(/\.(?:[cm]?js|exe|cmd)$/, '');
  if (/\/claude\/versions\/\d[^/]*$/.test(file) || /^claude_(local|remote)_launcher$/.test(base)) return 'claude';
  if (/^grok-\d+\.\d+/.test(base)) return 'grok';
  const installed = file.split('/node_modules/').at(-1)!;
  const pkg = installed === file ? file.replace(/(?<=.)@[^/@]*$/, '') : installed.match(/^(?:@[^/]+\/)?[^/]+/)?.[0];
  if (file.includes('/claude-code-router/')) return 'ccr';
  return packages.get(pkg ?? '') ?? aliases.get(base) ?? base;
}

// Only follow known launch positions. Never search prompts, shell source, or option values.
export function terminalAgentOf(argv: readonly string[]): string | null {
  for (let i = 0; i < Math.min(argv.length, 6); i++) {
    if (argv[i]!.startsWith('-')) return null;
    const name = program(argv[i]!);
    if (names.has(name)) return name;
    const next = argv[i + 1];
    if (name === 'ccr') return next === 'code' ? 'claude' : null;
    if (name === 'happy') {
      if (!next || next.startsWith('-')) return 'claude';
      const agent = program(next);
      return names.has(agent) ? agent : null;
    }
    if (/^(node|bun|deno|python3?)$/.test(name)) {
      if ((name === 'bun' && next === 'x') || (name === 'deno' && next === 'run')) i++;
      else if (name.startsWith('python') && next === '-m') i++;
      else if (next?.startsWith('-')) return null;
      continue;
    }
    if (!/^(npx|bunx|pnpx|pnpm|yarn|npm|dlx)$/.test(name)) return null;
    if (next === 'dlx' || next === 'exec' || next === 'x') i++;
    else if (name === 'npm') return null;
    while (i < 5 && /^(?:-y|--yes|--)$/.test(argv[i + 1] ?? '')) i++;
  }
  return null;
}

function ps(pid: number, fields: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-ww', '-p', String(pid), '-o', fields],
      { timeout: 1000, maxBuffer: 256 * 1024 }, (error, stdout) => {
        resolve(error ? null : stdout.trim().split('\n', 1)[0] || null);
      });
  });
}

// undefined = inspection unavailable, null = observed an unrecognized program.
export async function inspectTerminalAgent(pid: number): Promise<string | null | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !['darwin', 'linux'].includes(process.platform)) return undefined;
  const shell = await ps(pid, 'tpgid=,tty=');
  const [group, tty] = shell?.split(/\s+/) ?? [];
  if (!group || !/^[1-9]\d*$/.test(group) || !tty || tty.startsWith('?')) return undefined;
  // Recheck the foreground group and controlling terminal before using the leader's command.
  const row = await ps(Number(group), 'pgid=,tpgid=,tty=,stat=,comm=,args=');
  if (!row) return undefined;
  const [pgid, foreground, device, state, executable, title, ...args] = row.split(/\s+/, 12);
  if (pgid !== group || foreground !== group || device !== tty || !state || /^[TZ]/.test(state) || !executable) return undefined;
  // Linux comm can be a thread name (Node 24 uses MainThread). Verify argv[0] against the binary.
  const binary = process.platform === 'linux' ? await readlink(`/proc/${group}/exe`).catch(() => null) : executable;
  if (!binary) return undefined;
  if (title && program(title) === program(binary)) return terminalAgentOf([binary, ...args]);
  return terminalAgentOf([binary]);
}
