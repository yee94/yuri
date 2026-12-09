import { errorMessage } from './values.ts';
import { Data } from 'effect';

export class GatewayHttpError extends Data.TaggedError('GatewayHttpError')<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}> {}

export class GatewayNotFoundError extends Data.TaggedError('GatewayNotFoundError')<{
  readonly resource: string;
  readonly message: string;
}> {}

export class GatewayAuthError extends Data.TaggedError('GatewayAuthError')<{
  readonly code: string;
  readonly message: string;
  readonly status?: number;
}> {}

export class GatewayValidationError extends Data.TaggedError('GatewayValidationError')<{
  readonly code: string;
  readonly message: string;
  readonly field?: string;
}> {}

export class GatewayRuntimeError extends Data.TaggedError('GatewayRuntimeError')<{
  readonly instanceId: string;
  readonly code: string;
  readonly message: string;
  readonly recoverable?: boolean;
}> {}

export class GatewayTargetRejectedError extends Data.TaggedError('GatewayTargetRejectedError')<{
  readonly code: string;
  readonly message: string;
}> {}

export type GatewayError =
  | GatewayHttpError
  | GatewayNotFoundError
  | GatewayAuthError
  | GatewayValidationError
  | GatewayRuntimeError
  | GatewayTargetRejectedError;

export function errorToHttpResponse(err: unknown): Response {
  if (err && typeof err === 'object' && '_tag' in err) {
    const tagged = err as Record<string, unknown>;
    switch (tagged._tag) {
      case 'GatewayHttpError':
        return Response.json(
          { error: tagged.message, code: tagged.code, ...(tagged.details !== undefined ? { details: tagged.details } : {}) },
          { status: typeof tagged.status === 'number' ? tagged.status : 500 },
        );
      case 'GatewayNotFoundError':
        return Response.json(
          { error: tagged.message, code: 'NOT_FOUND', resource: tagged.resource },
          { status: 404 },
        );
      case 'GatewayAuthError':
        return Response.json(
          { error: tagged.message, code: tagged.code },
          { status: typeof tagged.status === 'number' ? tagged.status : 401 },
        );
      case 'GatewayValidationError':
        return Response.json(
          { error: tagged.message, code: tagged.code, ...(tagged.field ? { field: tagged.field } : {}) },
          { status: 400 },
        );
      case 'GatewayTargetRejectedError':
        return Response.json(
          { error: tagged.message, code: tagged.code },
          { status: 400 },
        );
      case 'GatewayRuntimeError':
        return Response.json(
          { error: tagged.message, code: tagged.code, instanceId: tagged.instanceId },
          { status: 502 },
        );
    }
  }
  const message = errorMessage(err);
  return Response.json({ error: message, code: 'INTERNAL_ERROR' }, { status: 500 });
}
