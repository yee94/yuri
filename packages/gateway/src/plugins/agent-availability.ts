import { spawnAgentProcess } from '../runtime/drivers/acp.ts';
import { privateOpenCodeAvailable } from '../runtime/drivers/private-opencode.ts';
import { privateCredentialsAvailable, withPrivateAgent } from './private-agent.ts';

const verified = new Map([
  ['codex', ['codex', 'codex-cli 0.172.0']],
  ['claude-code', ['claude', '2.1.317 (Claude Code)']],
  ['pi', ['pi', '0.84.1']],
] as const);

/** A settings read checks prerequisites only. Recheck on actual launch after upgrades. */
export async function privateEngineAvailable(engine: string, model?: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  if (engine === 'opencode') return await privateCredentialsAvailable(engine) && privateOpenCodeAvailable(model);
  if (engine !== 'codex' && engine !== 'claude-code' && engine !== 'pi') return false;
  const [command, version] = verified.get(engine)!;
  try {
    if (!await privateCredentialsAvailable(engine)) return false;
    const signal = AbortSignal.timeout(8000);
    return await withPrivateAgent('version-check', signal, async env => {
      const { child, close } = spawnAgentProcess({ command, args: ['--version'], isolatedEnv: env }, env.HOME);
      try {
        let output = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(0, 256); });
        const status = await new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        return status === 0 && output.trim() === version;
      } finally { await close(true); }
    });
  } catch { return false; }
}
