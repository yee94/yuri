import { Context, Effect, Layer } from 'effect';
import {
  createNetworkService,
  type CreateNetworkServiceArgs,
  type NetworkService,
} from './service.ts';

export class SwarmNetworkService extends Context.Service<SwarmNetworkService, NetworkService>()(
  '@yuriai/gateway/SwarmNetworkService',
) {}

export const SwarmNetworkServiceLive = (args: CreateNetworkServiceArgs) =>
  Layer.effect(
    SwarmNetworkService,
    Effect.acquireRelease(
      Effect.sync(() => createNetworkService(args)),
      (service) => Effect.promise(() => service.close()),
    ),
  );

export { createNetworkService };
export {
  SwarmNetworkError,
  isSwarmNetworkError,
  normalizeSdkError,
  normalizeLoginTicketError,
  redactLoginTicketText,
  swarmErrorHttpStatus,
  type SwarmNetworkErrorCode,
} from './errors.ts';
export {
  createEncryptedFileKeyStore,
  ensurePersistentInstanceId,
  type EncryptedFileKeyStore,
  type EncryptedFileKeyStoreOptions,
} from './keystore.ts';
export {
  loadTandemSdk,
  validateSdkDriver,
  parseCapabilities,
  resolveCandidateNativeLibPath,
  type TandemSdkLoader,
  type TandemSdkLoadResult,
  type TandemSdkLoadSuccess,
  type TandemSdkLoadFailure,
} from './loader.ts';
export {
  resolveDirectoryProfile,
  validateDirectoryUrl,
  validateRelayUrl,
  validateIssuerId,
  resolveTrustedVendorDir,
  type ProfileSource,
  type DirectoryProfileInput,
  type ResolvedDirectoryProfile,
  type ResolveDirectoryProfileResult,
} from './profile.ts';
export {
  createObservationBus,
  sanitizeObservationReason,
  sanitizePeerAlias,
  type ObservationBus,
  type NetworkObservationEvent,
  type NetworkObservationInput,
  type NetworkObservationKind,
} from './observability.ts';
export {
  assertValidNamedService,
  normalizeAccessPolicy,
  evaluateInboundAuthorization,
  type SwarmAccessPolicy,
  type InboundAuthorizer,
  type InboundAuthorizationContext,
  type InboundAuthorizerResult,
} from './access-control.ts';
export {
  createOfferDirectory,
  decodeOpaqueMetadata,
  toContractOffer,
  type OfferDirectory,
  type ServiceWatchMeta,
} from './directory.ts';
export {
  executeClientHttpOverStream,
  handleServerHttpOverStream,
  sendStreamErrorAndClose,
  type StreamByteMetrics,
} from './framing.ts';
export type { SwarmNetwork } from './adapter.ts';
export type {
  CreateNetworkServiceArgs,
  NetworkService,
  NetworkStatus,
  SwarmDeviceSummary,
  AccountLifecycleState,
  IdentityChangeEvent,
  IdentityChangeReason,
  NetworkAccountService,
  TandemProfileConfig,
  TandemNetworkPolicy,
} from './service.ts';
export type {
  TandemCapability,
  TandemPrincipal,
  TandemMembership,
  TandemJoinRequest,
  TandemJoinDecision,
  TandemOfferKey,
  TandemOffer,
  TandemRoute,
  TandemRoutePathKind,
  TandemLease,
  TandemWatchEvent,
  TandemObserveEvent,
  TandemObserveEventKind,
  TandemSubscription,
  TandemStream,
  TandemDeviceSummary,
  TandemAccountStatus,
  TandemAccountClient,
  TandemKeyStore,
  TandemSdkProfile,
  TandemSdkPolicy,
  TandemInboundHandler,
  TandemNetworkHandle,
  TandemSdkInfo,
  TandemSdkDriver,
} from './sdk-types.ts';
