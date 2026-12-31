import { Data } from 'effect';

export type SwarmNetworkErrorCode =
  | 'sdk_unavailable'
  | 'profile_unconfigured'
  | 'invalid_profile'
  | 'abi_incompatible'
  | 'unsupported'
  | 'vpn_prohibited'
  | 'not_signed_in'
  | 'already_signed_in'
  | 'issuer_mismatch'
  | 'invalid_ticket'
  | 'ticket_expired'
  | 'ticket_used'
  | 'pending_approval'
  | 'rejected'
  | 'membership_expired'
  | 'stale_membership'
  | 'unavailable'
  | 'transportFailedBeforeDispatch'
  | 'stale_offer'
  | 'denied'
  | 'revoked'
  | 'cancelled'
  | 'delivery_unknown'
  | 'cursor_expired'
  | 'invalid_service'
  | 'invalid_argument'
  | 'not_found'
  | 'keystore_corrupt'
  | 'closed'
  | 'protocol_error';

export class SwarmNetworkError extends Data.TaggedError('SwarmNetworkError')<{
  readonly code: SwarmNetworkErrorCode;
  readonly message: string;
  readonly latestEpoch?: number;
  readonly streamId?: string;
  readonly targetInstanceId?: string;
  readonly lastKnownOffset?: number;
  readonly retryable?: boolean;
  readonly cause?: unknown;
}> {}

export function isSwarmNetworkError(error: unknown): error is SwarmNetworkError {
  return error instanceof SwarmNetworkError || (typeof error === 'object' && error !== null && (error as { _tag?: unknown })._tag === 'SwarmNetworkError');
}

export function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function extractLatestEpoch(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const epoch = (error as { latestEpoch?: unknown }).latestEpoch;
  return typeof epoch === 'number' && Number.isFinite(epoch) ? epoch : undefined;
}

export function normalizeSdkError(error: unknown, fallbackCode: SwarmNetworkErrorCode = 'protocol_error'): SwarmNetworkError {
  if (isSwarmNetworkError(error)) return error;
  const rawCode = extractErrorCode(error);
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error);
  const latestEpoch = extractLatestEpoch(error);

  const mappedCode = mapRawCodeToErrorCode(rawCode) ?? fallbackCode;
  return new SwarmNetworkError({
    code: mappedCode,
    message,
    ...(latestEpoch !== undefined ? { latestEpoch } : {}),
    cause: error,
  });
}

const LOGIN_URI_PATTERN = /\byuri:\/\/[^\s"'<>]+/gi;
const TICKET_KV_PATTERN = /\bticket\s*[=:]\s*[^\s,;'"&}]+/gi;

export function redactLoginTicketText(value: string, secretTicket?: string): string {
  let out = value
    .replace(LOGIN_URI_PATTERN, '[redacted-login-uri]')
    .replace(TICKET_KV_PATTERN, 'ticket=[redacted]');
  if (secretTicket && secretTicket.length >= 8) {
    const escaped = secretTicket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), '[redacted-ticket]');
  }
  return out;
}

export function normalizeLoginTicketError(
  error: unknown,
  options: { readonly secretTicket?: string; readonly fallbackCode?: SwarmNetworkErrorCode } = {},
): SwarmNetworkError {
  const rawCode = isSwarmNetworkError(error) ? error.code : extractErrorCode(error);
  const normalized = normalizeSdkError(error, options.fallbackCode ?? 'protocol_error');
  const code: SwarmNetworkErrorCode = rawCode === 'expired' ? 'ticket_expired' : normalized.code;
  return new SwarmNetworkError({
    code,
    message: redactLoginTicketText(normalized.message, options.secretTicket),
    ...(normalized.latestEpoch !== undefined ? { latestEpoch: normalized.latestEpoch } : {}),
  });
}

function mapRawCodeToErrorCode(code: string | undefined): SwarmNetworkErrorCode | null {
  switch (code) {
    case 'sdk_unavailable':
    case 'profile_unconfigured':
    case 'invalid_profile':
    case 'abi_incompatible':
    case 'unsupported':
    case 'vpn_prohibited':
    case 'not_signed_in':
    case 'already_signed_in':
    case 'issuer_mismatch':
    case 'invalid_ticket':
    case 'ticket_expired':
    case 'ticket_used':
    case 'pending_approval':
    case 'rejected':
    case 'membership_expired':
    case 'stale_membership':
    case 'unavailable':
    case 'transportFailedBeforeDispatch':
    case 'stale_offer':
    case 'denied':
    case 'revoked':
    case 'cancelled':
    case 'delivery_unknown':
    case 'cursor_expired':
    case 'invalid_service':
    case 'invalid_argument':
    case 'not_found':
    case 'keystore_corrupt':
    case 'closed':
    case 'protocol_error':
      return code;
    case 'invalid_arg':
      return 'invalid_argument';
    case 'would_block':
      return 'unavailable';
    case 'internal':
      return 'protocol_error';
    case 'transport_failed_before_dispatch':
      return 'transportFailedBeforeDispatch';
    case 'expired':
      return 'membership_expired';
    default:
      return null;
  }
}

export function swarmErrorHttpStatus(code: SwarmNetworkErrorCode): number {
  switch (code) {
    case 'invalid_argument':
    case 'invalid_ticket':
    case 'invalid_service':
    case 'invalid_profile':
    case 'vpn_prohibited':
      return 400;
    case 'not_signed_in':
    case 'membership_expired':
      return 401;
    case 'denied':
    case 'issuer_mismatch':
    case 'revoked':
    case 'rejected':
      return 403;
    case 'not_found':
      return 404;
    case 'stale_membership':
    case 'stale_offer':
    case 'pending_approval':
    case 'already_signed_in':
    case 'ticket_used':
      return 409;
    case 'ticket_expired':
      return 410;
    case 'cancelled':
      return 499;
    case 'sdk_unavailable':
    case 'profile_unconfigured':
    case 'abi_incompatible':
    case 'unsupported':
    case 'unavailable':
    case 'closed':
      return 503;
    case 'delivery_unknown':
    case 'transportFailedBeforeDispatch':
    case 'cursor_expired':
      return 502;
    case 'keystore_corrupt':
    case 'protocol_error':
    default:
      return 500;
  }
}
