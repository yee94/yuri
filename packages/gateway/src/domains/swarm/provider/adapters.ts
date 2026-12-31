import type {
  ProviderBinding,
  ProviderCallOutcome,
  ProviderConfigSource,
  ProviderUsageSink,
} from './types.ts';

/** Structural shape matching YQ's `SwarmConfigFeature` provider API (see evidence/YQ-api.md). */
export interface SwarmConfigProviderLike {
  readonly listProviders: (projectId?: string) => readonly SwarmConfigProviderView[];
  readonly getProvider: (providerId: string, projectId?: string) => SwarmConfigProviderView | null;
  readonly resolveProviderSecret: (
    providerId: string,
    options?: {
      readonly expectedBindingRevision?: string;
      readonly projectId?: string;
      readonly targetUrl?: string;
    },
  ) => Promise<{ readonly value: string } | null>;
  readonly subscribe?: (
    listener: (event: { readonly changedProviders?: readonly string[] }) => void,
  ) => () => void;
}

export interface SwarmConfigProviderView {
  readonly providerId: string;
  readonly baseURL: string;
  readonly secretRef: string | null;
  readonly credentialVersion: number | string;
  readonly bindingRevision: string;
  readonly probePath?: string;
  readonly serviceIdentity?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly suspended: boolean;
  readonly localAuthorized: boolean;
}

/** Structural shape matching YU's `SwarmUsageFeature` call ledger API (see swarm/usage/types.ts). */
export interface SwarmUsageLedgerLike {
  readonly beginCall: (input: {
    requestId: string;
    attemptId: string;
    provider: string;
    model: string;
    projectId?: string;
    sid?: string;
    turnId?: string;
    agent?: string;
    purpose?: string;
    executorDeviceId?: string;
    exitDeviceId?: string;
    observedAt?: number;
  }) => Promise<unknown> | unknown;
  readonly settleCall: (input: {
    requestId: string;
    attemptId: string;
    providerRequestId?: string;
    status: 'settled' | 'failed_unsent' | 'failed_error' | 'unresolved';
    exitDeviceId?: string;
    settledAt?: number;
    errorCode?: string;
  }) => Promise<unknown> | unknown;
}

export function isSwarmConfigProviderLike(value: unknown): value is SwarmConfigProviderLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as SwarmConfigProviderLike).getProvider === 'function' &&
    typeof (value as SwarmConfigProviderLike).listProviders === 'function' &&
    typeof (value as SwarmConfigProviderLike).resolveProviderSecret === 'function'
  );
}

export function isSwarmUsageLedgerLike(value: unknown): value is SwarmUsageLedgerLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as SwarmUsageLedgerLike).beginCall === 'function' &&
    typeof (value as SwarmUsageLedgerLike).settleCall === 'function'
  );
}

function toProviderBinding(
  config: SwarmConfigProviderLike,
  view: SwarmConfigProviderView,
): ProviderBinding {
  const authorized = view.enabled && !view.suspended && view.localAuthorized;
  return {
    providerId: view.providerId,
    baseURL: view.baseURL,
    bindingRevision: view.bindingRevision,
    credentialVersion: String(view.credentialVersion),
    ...(view.secretRef ? { secretRef: view.secretRef } : {}),
    authorized,
    allowRemotePublish: authorized,
    probe: view.probePath
      ? {
          path: view.probePath,
          method: 'GET',
          ...(view.headers ? { headers: view.headers } : {}),
          ...(view.serviceIdentity ? { expectedServiceId: view.serviceIdentity } : {}),
        }
      : null,
    resolveAuth: async () => {
      if (!view.secretRef) return null;
      const resolved = await config.resolveProviderSecret(view.providerId, {
        expectedBindingRevision: view.bindingRevision,
        targetUrl: view.baseURL,
      });
      return resolved?.value ? { secret: resolved.value } : null;
    },
  };
}

/** Adapts YQ's `SwarmConfigFeature` directly to YP's `ProviderConfigSource`. */
export function adaptSwarmConfig(config: SwarmConfigProviderLike): ProviderConfigSource {
  return {
    getBinding: (providerId) => {
      const view = config.getProvider(providerId);
      return view ? toProviderBinding(config, view) : null;
    },
    listBindings: () => config.listProviders().map((view) => toProviderBinding(config, view)),
    ...(config.subscribe
      ? {
          subscribe: (listener: (providerIds?: readonly string[]) => void) =>
            config.subscribe!((event) => {
              const changed = event?.changedProviders;
              listener(changed && changed.length > 0 ? changed : undefined);
            }),
        }
      : {}),
  };
}

function mapOutcomeToUsageStatus(
  outcome: ProviderCallOutcome,
): 'settled' | 'failed_unsent' | 'failed_error' | 'unresolved' {
  switch (outcome) {
    case 'ok':
    case 'http_3xx':
      return 'settled';
    case 'unavailable':
    case 'capability_gap':
      return 'failed_unsent';
    case 'delivery_unknown':
    case 'stream_interrupted':
      return 'unresolved';
    case 'http_4xx':
    case 'http_5xx':
    case 'cancelled':
    case 'denied':
      return 'failed_error';
  }
}

/** Adapts YU's `SwarmUsageFeature` directly to YP's `ProviderUsageSink` (initiator-only usage). */
export function adaptSwarmUsage(usage: SwarmUsageLedgerLike): ProviderUsageSink {
  return {
    onAttemptStart: (event) => {
      void Promise.resolve(
        usage.beginCall({
          requestId: event.requestId,
          attemptId: event.attemptId,
          provider: event.providerId,
          model: event.model?.trim() || 'unknown',
          ...(event.projectId ? { projectId: event.projectId } : {}),
          ...(event.sessionId ? { sid: event.sessionId } : {}),
          ...(event.turnId ? { turnId: event.turnId } : {}),
          ...(event.agent ? { agent: event.agent } : {}),
          ...(event.purpose ? { purpose: event.purpose } : {}),
          executorDeviceId: event.executorDeviceId ?? event.executorInstanceId,
          exitDeviceId: event.exitDeviceId ?? event.exitInstanceId,
          observedAt: event.startedAt,
        }),
      ).catch(() => {});
    },
    onAttemptFinish: (event) => {
      void Promise.resolve(
        usage.settleCall({
          requestId: event.requestId,
          attemptId: event.attemptId,
          ...(event.providerRequestId ? { providerRequestId: event.providerRequestId } : {}),
          status: mapOutcomeToUsageStatus(event.status),
          ...(event.exitDeviceId ? { exitDeviceId: event.exitDeviceId } : {}),
          settledAt: event.finishedAt,
          ...(event.httpStatus && event.httpStatus >= 400 ? { errorCode: `http_${event.httpStatus}` } : {}),
        }),
      ).catch(() => {});
    },
  };
}
