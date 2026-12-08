import { GatewayTargetRejectedError } from '../../core/errors.ts';
import type { ExecutionTarget } from '../../core/types.ts';

const FIELDS = ['hubId', 'hostId', 'instanceId'] as const;

const reject = (code: string, message: string) => new GatewayTargetRejectedError({ code, message });

export function parseExecutionTarget(value: unknown): ExecutionTarget {
  const record = value as Record<string, unknown>;
  const valid =
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(record).every((key) => (FIELDS as readonly string[]).includes(key)) &&
    FIELDS.every((key) => {
      const field = record[key];
      return (
        typeof field === 'string' &&
        field.length > 0 &&
        field.length <= 256 &&
        field.trim() === field &&
        !/[\x00-\x1f]/.test(field)
      );
    });
  if (!valid) {
    throw reject(
      'target_invalid',
      'target requires hubId, hostId and instanceId. A malformed remote target cannot use the local Hub.',
    );
  }
  return {
    hubId: record.hubId as string,
    hostId: record.hostId as string,
    instanceId: record.instanceId as string,
  };
}

/**
 * Fail-closed local/remote decision. Local execution is selected only when the
 * request carries no remote intent at all; every other shape must parse.
 */
export function resolveExecutionTarget(input: Record<string, unknown>): ExecutionTarget | undefined {
  const remoteRequested =
    'target' in input ||
    FIELDS.some((key) => key in input) ||
    input.remote === true ||
    input.execution === 'remote';
  if (!remoteRequested) return undefined;
  return parseExecutionTarget(input.target);
}

/** Persisted identity; matches the object JSON form used by `assign.ts` and legacy `remote:{...}:` keys. */
export const executionTargetKey = (target: ExecutionTarget) =>
  JSON.stringify({ hubId: target.hubId, hostId: target.hostId, instanceId: target.instanceId });

export const rejectTarget = reject;
