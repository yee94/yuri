import { spawnSync } from 'node:child_process';

type ProbeOptions = {
  platform?: NodeJS.Platform;
  spawnSync?: typeof spawnSync;
  probeTimeoutMs?: number;
  onProbeRetry?: (attempt: number) => void;
};

export function versionOutput(binary: string, options: ProbeOptions): string {
  const result = (options.spawnSync ?? spawnSync)(binary, ['--version'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    timeout: options.probeTimeoutMs ?? 8_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`OpenCode --version exited with status ${result.status}`);
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

// Windows may temporarily deny process creation immediately after the EXE is written.
// Keep the same file in place. A nonzero exit or unexpected version is not a spawn error.
export async function probeOpenCodeVersionOutput(binary: string, options: ProbeOptions): Promise<string> {
  const windows = (options.platform ?? process.platform) === 'win32';
  for (let attempt = 1; ; attempt++) {
    try {
      return versionOutput(binary, options);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException)?.code;
      if (!windows || attempt >= 3 || !code || !['EPERM', 'EACCES', 'EBUSY', 'ETIMEDOUT'].includes(code)) {
        throw Object.assign(new Error('OpenCode version probe failed', { cause }), { code, attempts: attempt });
      }
      options.onProbeRetry?.(attempt + 1);
      await new Promise(resolve => setTimeout(resolve, 400 * attempt));
    }
  }
}
