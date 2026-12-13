import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

interface OwnerClaim {
  pid: number;
  ownerId: string;
  devMode: boolean;
  questionEnabled?: boolean;
  claimedAt: string;
}

export interface AutoPolicyOwner {
  readonly ownerId: string;
  tryClaim(questionEnabled?: boolean): boolean;
  holdsClaim(): boolean;
  updateQuestionEnabled(enabled: boolean): void;
  readOwnerQuestionEnabled(): boolean | null;
  release(): void;
}

/**
 * Cooperative single-owner lock per OpenCode service for automated actions.
 * Non-dev gateways preempt dev gateways.
 */
export function createAutoPolicyOwnerLock(
  config: Pick<GatewayConfigData, 'autoPolicyStateDir' | 'devMode'>,
  options: { ownerId?: string; pid?: number; isAlive?: (pid: number) => boolean } = {},
): AutoPolicyOwner {
  const lockPath = path.join(config.autoPolicyStateDir, 'owner.lock');
  const ownerId = options.ownerId ?? crypto.randomUUID();
  const pid = options.pid ?? process.pid;
  const alive = options.isAlive ?? isProcessAlive;
  const devMode = config.devMode === true;

  const readClaim = (): OwnerClaim | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<OwnerClaim>;
      if (
        typeof parsed.ownerId !== 'string' ||
        !parsed.ownerId ||
        typeof parsed.pid !== 'number' ||
        !Number.isInteger(parsed.pid) ||
        parsed.pid <= 0 ||
        !alive(parsed.pid)
      ) {
        return null;
      }
      return {
        pid: parsed.pid,
        ownerId: parsed.ownerId,
        devMode: parsed.devMode === true,
        ...(typeof parsed.questionEnabled === 'boolean' ? { questionEnabled: parsed.questionEnabled } : {}),
        claimedAt: typeof parsed.claimedAt === 'string' ? parsed.claimedAt : '',
      };
    } catch {
      return null;
    }
  };

  const writeClaim = (questionEnabled: boolean | undefined, exclusive: boolean): boolean => {
    const payload = JSON.stringify({
      pid,
      ownerId,
      devMode,
      ...(typeof questionEnabled === 'boolean' ? { questionEnabled } : {}),
      claimedAt: new Date().toISOString(),
    });
    const tmpPath = path.join(config.autoPolicyStateDir, `.owner.${ownerId}.${crypto.randomUUID()}.tmp`);
    try {
      fs.mkdirSync(config.autoPolicyStateDir, { recursive: true });
      fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
      if (exclusive) {
        try {
          fs.linkSync(tmpPath, lockPath);
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') return false;
          if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP') {
            const fd = fs.openSync(lockPath, 'wx', 0o600);
            try {
              fs.writeSync(fd, payload);
            } finally {
              fs.closeSync(fd);
            }
            return true;
          }
          throw error;
        }
      }
      fs.renameSync(tmpPath, lockPath);
      return true;
    } catch {
      return false;
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  };

  const holdsClaim = () => readClaim()?.ownerId === ownerId;

  const tryClaim = (questionEnabled?: boolean): boolean => {
    const current = readClaim();
    if (current) {
      if (current.ownerId === ownerId) {
        if (typeof questionEnabled === 'boolean' && current.questionEnabled !== questionEnabled) {
          writeClaim(questionEnabled, false);
        }
        return true;
      }
      // Production gateways preempt dev gateways on the same shared OpenCode service.
      if (!devMode && current.devMode) {
        writeClaim(questionEnabled, false);
        return holdsClaim();
      }
      return false;
    }
    const hadStaleFile = fs.existsSync(lockPath);
    writeClaim(questionEnabled, !hadStaleFile);
    return holdsClaim();
  };

  const updateQuestionEnabled = (enabled: boolean) => {
    if (!holdsClaim()) return;
    writeClaim(enabled, false);
  };

  const readOwnerQuestionEnabled = (): boolean | null => {
    const current = readClaim();
    return typeof current?.questionEnabled === 'boolean' ? current.questionEnabled : null;
  };

  const release = () => {
    if (readClaim()?.ownerId !== ownerId) return;
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // already gone
    }
  };

  return { ownerId, tryClaim, holdsClaim, updateQuestionEnabled, readOwnerQuestionEnabled, release };
}

export class AutomationOwner extends Context.Service<AutomationOwner, AutoPolicyOwner>()(
  '@yuriai/gateway/AutomationOwner',
) {}

export const AutomationOwnerLive = Layer.effect(AutomationOwner, Effect.gen(function* () {
  const config = yield* GatewayConfig;
  return yield* Effect.acquireRelease(
    Effect.sync(() => {
      const lock = createAutoPolicyOwnerLock(config);
      lock.tryClaim();
      return lock;
    }),
    (lock) => Effect.sync(() => lock.release()),
  );
}));
