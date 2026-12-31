import type { Identity } from '../contracts.ts';
import type { AgentHostAccess } from '../../remote-hosts/fleet-types.ts';
import { SwarmNetworkError } from './errors.ts';

export interface SwarmAccessPolicy {
  /** Reuses Fleet 4-tier ceiling (`off` denies all inbound operations). */
  readonly agentAccess: AgentHostAccess;
  /** Optional allowlist of published named services permitted to accept calls. */
  readonly allowedServices?: readonly string[];
  /** Explicit device deny list enforced immediately against new and active streams. */
  readonly blockedDevices?: readonly string[];
  /** Require online membership verification for sensitive operations. */
  readonly requireOnlineForSensitive?: boolean;
}

export interface InboundAuthorizationContext {
  readonly service: string;
  readonly purpose: string;
  readonly principal: Identity;
  readonly self: Identity;
  readonly isLocal: boolean;
  readonly membershipEpoch: number;
  readonly policy: SwarmAccessPolicy;
}

export type InboundAuthorizerResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code?: 'denied' | 'revoked' | 'stale_offer' };

export type InboundAuthorizer = (
  ctx: InboundAuthorizationContext,
) => InboundAuthorizerResult | Promise<InboundAuthorizerResult>;

const VALID_SERVICE_NAME = /^[a-z][a-z0-9._-]{0,63}$/;
const FORBIDDEN_SERVICES = new Set(['host-v1', 'socks', 'socks5', 'tunnel', 'vpn', 'tun', 'raw-tcp', 'raw-udp']);

/**
 * Enforces T5 / Y1 named-service discipline: private application services must be
 * explicit logical names, never raw ports, URLs, host-v1, or SOCKS tunnels.
 */
export function assertValidNamedService(service: string): void {
  if (
    typeof service !== 'string' ||
    !VALID_SERVICE_NAME.test(service) ||
    FORBIDDEN_SERVICES.has(service.toLowerCase()) ||
    service.includes('://') ||
    service.includes(':')
  ) {
    throw new SwarmNetworkError({
      code: 'invalid_service',
      message: `Invalid named service identifier: "${service}"`,
    });
  }
}

export function normalizeAccessPolicy(patch?: Partial<SwarmAccessPolicy>): SwarmAccessPolicy {
  return {
    agentAccess: patch?.agentAccess ?? 'full',
    ...(patch?.allowedServices ? { allowedServices: [...patch.allowedServices] } : {}),
    ...(patch?.blockedDevices ? { blockedDevices: [...patch.blockedDevices] } : {}),
    requireOnlineForSensitive: patch?.requireOnlineForSensitive ?? false,
  };
}

export async function evaluateInboundAuthorization(
  ctx: InboundAuthorizationContext,
  options: {
    readonly revokedDevices: ReadonlySet<string>;
    readonly membershipExpired: boolean;
    readonly customAuthorizer?: InboundAuthorizer;
  },
): Promise<InboundAuthorizerResult> {
  if (options.membershipExpired) {
    return { allowed: false, code: 'revoked', reason: 'Local membership expired' };
  }

  // Strict tenant + application isolation (T1/Y1): never accept cross-app or cross-account callers
  if (
    ctx.principal.issuerId !== ctx.self.issuerId ||
    ctx.principal.accountId !== ctx.self.accountId ||
    ctx.principal.networkId !== ctx.self.networkId ||
    ctx.principal.appId !== ctx.self.appId
  ) {
    return { allowed: false, code: 'denied', reason: 'Cross-application or cross-tenant caller rejected' };
  }

  if (options.revokedDevices.has(ctx.principal.deviceId)) {
    return { allowed: false, code: 'revoked', reason: 'Caller device has been revoked' };
  }

  // Local path executes the exact same policy checks (T4/Y1: never auto-allow loopback/same-account)
  if (ctx.policy.agentAccess === 'off') {
    return { allowed: false, code: 'denied', reason: 'Target access policy is off' };
  }

  if (ctx.policy.blockedDevices?.includes(ctx.principal.deviceId)) {
    return { allowed: false, code: 'denied', reason: 'Caller device is blocked by target policy' };
  }

  if (ctx.policy.allowedServices && !ctx.policy.allowedServices.includes(ctx.service)) {
    return { allowed: false, code: 'denied', reason: `Service "${ctx.service}" is not permitted by target policy` };
  }

  if (options.customAuthorizer) {
    try {
      const custom = await options.customAuthorizer(ctx);
      if (!custom.allowed) {
        return custom;
      }
    } catch (error) {
      // Fail-closed: any error in custom authorizer denies access
      return {
        allowed: false,
        code: 'denied',
        reason: error instanceof Error ? error.message : 'Authorization check failed',
      };
    }
  }

  return { allowed: true };
}
