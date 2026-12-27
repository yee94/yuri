import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { buildGatewayConfig } from '../../core/config.ts';
import { GatewayRouter } from '../../core/router.ts';
import { inspectTerminalAgent, terminalAgentOf } from './terminal-agent.ts';
import { createTerminalService } from './terminal-service.ts';

describe('terminal foreground identity', () => {
  it('recognizes the 24 terminal programs plus Command Code and DeepSeek Harness', () => {
    for (const name of [
      'claude', 'codex', 'pi', 'opencode', 'gemini', 'amp', 'droid', 'cursor', 'copilot', 'kiro',
      'agy', 'qodercli', 'qwen', 'kimi', 'grok', 'hermes', 'mastracode', 'devin', 'cline', 'kilo',
      'omp', 'letta', 'goose', 'crush', 'commandcode', 'dsh',
    ]) expect(terminalAgentOf([`/bin/${name}`, '--prompt', 'claude'])).toBe(name);
  });

  it('matches aliases, installed scripts, versioned programs and launchers', () => {
    for (const [input, expected] of [
      ['cursor-agent', 'cursor'], ['antigravity-cli', 'agy'], ['qoder', 'qodercli'], ['kiro-cli', 'kiro'],
      ['node C:\\tools\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js', 'pi'],
      ['node /tools/node_modules/command-code/bin/cli.js', 'commandcode'],
      ['npx -y @anthropic-ai/claude-code@latest', 'claude'], ['pnpm dlx @deepseek-ai/dsh', 'dsh'],
      ['node /tools/npm/bin/npx-cli.js --yes command-code', 'commandcode'],
      ['node /tools/claude-code-router/dist/cli.js code', 'claude'],
      ['bun x @google/gemini-cli', 'gemini'], ['node codex.js', 'codex'], ['happy codex', 'codex'],
      ['ccr code', 'claude'], ['node claude_remote_launcher.cjs', 'claude'],
      ['/opt/claude/versions/2.1.0', 'claude'], ['grok-1.2.3-linux-x64', 'grok'],
    ] as const) expect(terminalAgentOf(input.split(' '))).toBe(expected);
  });

  it('does not interpret ordinary arguments or shell text as an agent', () => {
    for (const input of ['sh -c codex', 'echo claude', 'node -e claude', 'node app.js codex', 'happy daemon',
      'ccr status', 'npm install codex', 'npx --package codex', 'bun x --file=/bin/codex', 'claude-helper', 'cmd', 'constructor']) {
      expect(terminalAgentOf(input.split(' '))).toBeNull();
    }
  });

  it('shares only in-flight inspections, hides probe errors and discards late results', async () => {
    const config = buildGatewayConfig({ dataDir: os.tmpdir(), opencodeWorkspaceDir: os.tmpdir() });
    let exit = () => {};
    let finish: (value: string | null) => void = () => {};
    let calls = 0;
    const service = createTerminalService({ config, spawner: async (options) => {
      exit = () => options.onExit({ exitCode: 0, signal: null });
      options.onData('codex private-output');
      return { pid: 123, backend: 'test', write() {}, resize() {}, kill() {} };
    }, inspectAgent: async (pid) => {
      expect(pid).toBe(123);
      calls++;
      if (calls === 2) throw new Error('private-argument');
      return new Promise<string | null>((resolve) => { finish = resolve; });
    } });
    const router = new GatewayRouter();
    service.register(router);
    const call = (suffix: string, init?: RequestInit) => Effect.runPromise(router.handle(new Request(`http://localhost/api/terminal/${suffix}`, init)));
    try {
      expect((await call('unknown/snapshot')).status).toBe(404);
      const created = await call('create', { method: 'POST', body: '{}' });
      const { sessionId } = await created.json() as { sessionId: string };
      const snapshot = () => call(`${sessionId}/snapshot?pid=999&agent=codex`);
      expect(calls).toBe(0);
      const pending = Array.from({ length: 20 }, snapshot);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls).toBe(1);
      finish('crush');
      for (const response of await Promise.all(pending)) {
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({ available: true, agent: 'crush' });
      }
      expect(await (await snapshot()).json()).toEqual({ available: false, agent: null });
      const late = snapshot();
      await new Promise((resolve) => setTimeout(resolve, 0));
      exit();
      finish('claude');
      expect((await late).status).toBe(404);
      expect(calls).toBe(3);
    } finally {
      await service.close();
    }
  });

  it.skipIf(!process.versions.bun || process.platform === 'win32')('reads only the live foreground job of a real PTY', async () => {
    const { Bun } = globalThis as unknown as { Bun: {
      spawn(cmd: string[], options: { cwd: string; terminal: { data(): void } }): {
        pid: number; terminal: { write(data: string): void; close(): void }; kill(signal: string): void; exited: Promise<number>;
      };
    } };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-agent-'));
    fs.writeFileSync(path.join(dir, 'codex.js'), `
      require('node:fs').writeFileSync(process.argv[2], 'ready');
      setTimeout(() => {}, 5000);
    `);
    const shell = Bun.spawn(['/bin/sh', '-i'], { cwd: dir, terminal: { data() {} } });
    try {
      const launch = async (marker: string, background: boolean) => {
        shell.terminal.write(`node codex.js ${marker} private-argument ${background ? '&' : ''}\n`);
        for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, marker)); i++) {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        expect(fs.existsSync(path.join(dir, marker))).toBe(true);
      };
      await launch('background', true);
      expect(await inspectTerminalAgent(shell.pid)).toBeNull();
      await launch('foreground', false);
      expect(await inspectTerminalAgent(shell.pid)).toBe('codex');
    } finally {
      shell.terminal.write('\x03kill %1\nexit\n');
      shell.terminal.close();
      shell.kill('SIGKILL');
      await shell.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
