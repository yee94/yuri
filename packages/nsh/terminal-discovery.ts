import type { TerminalAction } from './terminal-actions';
export const terminalAutoDiscoverID = '__yuri_auto_discover_preview__';
export type TerminalDiscoveryFile = 'package.json' | 'bun.lock' | 'bun.lockb' | 'pnpm-lock.yaml' | 'yarn.lock' | 'package-lock.json' | 'index.html';
/** Retains detectDevServer.ts precedence; I/O is injected native same-Host reads.
 * A read failure throws. Only an authoritative optional-file absence is null. */
export async function discoverTerminalAction(input: { directory: string; actions: readonly TerminalAction[]; name: string; read: (file: TerminalDiscoveryFile) => Promise<string | null>; freePort: () => Promise<number | null> }): Promise<TerminalAction | null> {
  const existing = input.actions.find(a => ['dev', 'start', 'preview', 'serve'].some(w => `${a.name} ${a.command}`.toLowerCase().includes(w)));
  if (existing) return { ...existing, id: terminalAutoDiscoverID, name: input.name, autoOpenUrl: true };
  const text = await input.read('package.json');
  let pkg: { scripts?: unknown; packageManager?: unknown } = {};
  if (text !== null) { const p: unknown = JSON.parse(text); if (p && typeof p === 'object' && !Array.isArray(p)) pkg = p; }
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts) ? pkg.scripts as Record<string, unknown> : {};
  const script = [/^dev(:.*)?$/i, /^start(:.*)?$/i, /^preview(:.*)?$/i, /^serve(:.*)?$/i, /^develop(:.*)?$/i].map(re => Object.keys(scripts).find(n => re.test(n))).find(Boolean);
  if (script) {
    let manager = typeof pkg.packageManager === 'string' ? /^(bun|pnpm|yarn|npm)@/i.exec(pkg.packageManager)?.[1].toLowerCase() : undefined;
    if (!manager) for (const [file, name] of [['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['package-lock.json', 'npm']] as const) if ((await input.read(file))?.trim()) { manager = name; break; }
    const cmd = manager === 'bun' ? 'bun run --shell=bun' : manager === 'pnpm' ? 'pnpm' : manager === 'yarn' ? 'yarn' : 'npm run';
    return { id: terminalAutoDiscoverID, name: input.name, command: `${cmd} ${script}`, icon: 'search', autoOpenUrl: true };
  }
  if (!(await input.read('index.html'))?.trim()) return null;
  const resolved = (await input.freePort()) ?? 8000;
  if (!Number.isInteger(resolved) || resolved <= 0 || resolved > 65535) throw new Error('invalid_preview_port');
  return { id: terminalAutoDiscoverID, name: input.name, command: `python3 -m http.server ${resolved}`, icon: 'search', autoOpenUrl: true, openUrl: `http://127.0.0.1:${resolved}/` };
}
