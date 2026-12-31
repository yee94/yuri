import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import type { Context, Handler, Offer } from '../contracts.ts';
import type { YuriPluginHostService, YuriPluginTool } from '../../../plugins/plugin-host.ts';
import { isPlainObject, sha256Hex, stableStringify } from './schema.ts';
import type {
  InvokePluginMethodInput,
  LocalPolicy,
  PluginCallerGrant,
  PluginCallReceipt,
  PluginMethodCall,
  PluginMethodDescriptor,
  PluginMethodEffects,
  PluginMethodFilter,
  PluginMethodOffer,
  PluginMethodPlacement,
  PluginMethodReply,
  SharedPluginConfig,
  UnifiedPluginMethod,
  VerifiedPluginGuiBundle,
} from './types.ts';

const ARBITRARY_SHELL_GRANTS = new Set(['shell', 'exec.arbitrary', 'host.shell', 'arbitrary_shell']);
const RAW_ABSOLUTE_PATH_RE = /^(?:\/|[a-zA-Z]:[\\/]|~\/)/;
const SENSITIVE_RESULT_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|authorization|cookie|private[_-]?key)/i;
const RAW_SECRET_PREFIX_RE = /^(?:sk-|ghp_|gho_|xox[baprs]-|AIza|Bearer\s+)/i;
const DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;

interface PublishedPluginMetadata {
  readonly protocolVersion: 1;
  readonly configRevision: string;
  readonly offerRevision: string;
  readonly methods: readonly PluginMethodDescriptor[];
  readonly resources: readonly string[];
  readonly guiBundles: readonly { readonly pluginId: string; readonly version: string; readonly digest: string }[];
}

export interface DistributedPluginsDeps {
  readonly context: Context;
  readonly getConfigRevision: () => string;
  readonly getPluginConfigs: () => Readonly<Record<string, SharedPluginConfig>>;
  readonly getConflictedPluginIds: () => ReadonlySet<string>;
  readonly getArtifactReady: (pluginId: string) => boolean;
  readonly getPolicy: () => LocalPolicy;
  readonly hasResource: (resourceRef: string) => boolean;
  readonly ownedResources: () => readonly string[];
  readonly now: () => number;
  readonly onPublishedChange?: (publishedPluginIds: ReadonlySet<string>, servingInstances: readonly string[]) => void;
}

export function computeMethodSchemaDigest(input: {
  readonly pluginId: string;
  readonly version: string;
  readonly method: string;
  readonly placement: PluginMethodPlacement;
  readonly effects: PluginMethodEffects;
  readonly requiredGrants: readonly string[];
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}): string {
  return sha256Hex(
    stableStringify({
      pluginId: input.pluginId,
      version: input.version,
      method: input.method,
      placement: input.placement,
      effects: input.effects,
      requiredGrants: [...input.requiredGrants].sort(),
      inputSchema: input.inputSchema ?? null,
    }),
  ).slice(0, 32);
}

export function redactPluginResult(value: unknown, sensitive: boolean): unknown {
  if (typeof value === 'string') {
    return RAW_SECRET_PREFIX_RE.test(value.trim()) ? '[REDACTED]' : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPluginResult(item, sensitive));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_RESULT_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactPluginResult(entry, sensitive);
      }
    }
    return out;
  }
  return value;
}

function serializeAndValidateResult(
  value: unknown,
  sensitive: boolean,
  maxBytes: number,
): { ok: true; value: unknown } | { ok: false; code: string; message: string } {
  const redacted = redactPluginResult(value, sensitive);
  let encoded: string;
  try {
    encoded = JSON.stringify(redacted, function (key, projected: unknown) {
      const original: unknown = this[key];
      if (
        original !== projected ||
        original === undefined ||
        typeof original === 'bigint' ||
        typeof original === 'function' ||
        typeof original === 'symbol' ||
        (typeof original === 'number' && !Number.isFinite(original))
      ) {
        throw new Error('non_json');
      }
      return projected;
    });
  } catch {
    return { ok: false, code: 'INVALID_PLUGIN_RESULT', message: 'Plugin result must be JSON-serializable' };
  }
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    return { ok: false, code: 'RESULT_TOO_LARGE', message: `Plugin result exceeds ${maxBytes} bytes` };
  }
  return { ok: true, value: JSON.parse(encoded) };
}

function methodTupleKey(descriptor: Pick<PluginMethodDescriptor, 'pluginId' | 'version' | 'method' | 'schemaDigest'>): string {
  return `${descriptor.pluginId}\0${descriptor.version}\0${descriptor.method}\0${descriptor.schemaDigest}`;
}

export function createDistributedPluginCoordinator(deps: DistributedPluginsDeps) {
  let boundHost: YuriPluginHostService | null = null;
  let unsubHostChange: (() => void) | null = null;
  let unsubDistributedProvider: (() => void) | null = null;
  let unpublishOffer: (() => void) | null = null;
  let generation = 0;
  let currentOfferRevision = '0';
  let localDescriptors = new Map<string, { descriptor: PluginMethodDescriptor; tool: YuriPluginTool }>();

  const receipts = new Map<string, PluginCallReceipt>();
  const inFlight = new Map<
    string,
    {
      readonly callId: string;
      readonly cancelId: string;
      readonly pluginId: string;
      readonly generation: number;
      readonly controller: AbortController;
    }
  >();

  const validateGrant = (
    grant: PluginCallerGrant | undefined,
    descriptor: PluginMethodDescriptor,
  ): { ok: true } | { ok: false; code: string; message: string } => {
    const policy = deps.getPolicy();
    const deniedGrants = new Set(policy.deniedGrants ?? []);
    if (!grant) {
      if (descriptor.requiredGrants.length === 0 && descriptor.placement !== 'consumer') {
        return { ok: true };
      }
      return { ok: false, code: 'GRANT_REQUIRED', message: 'Caller grant is required' };
    }
    if (grant.expiresAt <= deps.now()) {
      return { ok: false, code: 'GRANT_EXPIRED', message: 'Caller grant has expired' };
    }
    for (const g of grant.grants) {
      if (ARBITRARY_SHELL_GRANTS.has(g)) {
        return { ok: false, code: 'ARBITRARY_SHELL_FORBIDDEN', message: 'Plugins cannot grant arbitrary shell execution' };
      }
      if (deniedGrants.has(g)) {
        return { ok: false, code: 'GRANT_DENIED', message: `Grant denied by local policy: ${g}` };
      }
    }
    for (const req of descriptor.requiredGrants) {
      if (ARBITRARY_SHELL_GRANTS.has(req)) {
        return { ok: false, code: 'ARBITRARY_SHELL_FORBIDDEN', message: 'Arbitrary shell capability is forbidden' };
      }
      if (deniedGrants.has(req)) {
        return { ok: false, code: 'GRANT_DENIED', message: `Required grant denied by local policy: ${req}` };
      }
      if (!grant.grants.includes(req)) {
        return { ok: false, code: 'MISSING_GRANT', message: `Missing required grant: ${req}` };
      }
    }
    if (descriptor.placement === 'consumer' && (!grant.attemptId || !grant.attemptId.trim())) {
      return { ok: false, code: 'CONSUMER_ATTEMPT_REQUIRED', message: 'Consumer placement requires a unique valid attemptId' };
    }
    return { ok: true };
  };

  const isPluginLocallyAllowed = (pluginId: string): boolean => {
    const policy = deps.getPolicy();
    if ((policy.deniedPlugins ?? []).includes(pluginId)) return false;
    if (deps.getConflictedPluginIds().has(pluginId)) return false;
    const cfg = deps.getPluginConfigs()[pluginId];
    if (cfg && cfg.enabled === false) return false;
    if (cfg && !deps.getArtifactReady(pluginId)) return false;
    return true;
  };

  const abortCallsForPlugin = (pluginId: string) => {
    for (const entry of inFlight.values()) {
      if (entry.pluginId === pluginId) {
        entry.controller.abort(new Error('plugin_revoked'));
      }
    }
  };

  const executeLocalDescriptor = async (
    entry: { descriptor: PluginMethodDescriptor; tool: YuriPluginTool },
    call: PluginMethodCall,
    callerDeviceId: string,
    externalSignal?: AbortSignal,
  ): Promise<PluginMethodReply> => {
    const selfInstance = deps.context.network.self.instanceId;
    const { descriptor, tool } = entry;

    // Deduplicate by callId: return existing receipt if already accepted/finished.
    const existingReceipt = receipts.get(call.callId);
    if (existingReceipt && existingReceipt.state !== 'accepted') {
      return {
        callId: call.callId,
        executingInstance: selfInstance,
        state: existingReceipt.state,
        ...(existingReceipt.result !== undefined ? { result: existingReceipt.result } : {}),
        ...(existingReceipt.error ? { error: existingReceipt.error } : {}),
        receipt: existingReceipt,
      };
    }

    if (!isPluginLocallyAllowed(descriptor.pluginId)) {
      return {
        callId: call.callId,
        executingInstance: selfInstance,
        state: 'failed',
        error: { code: 'PLUGIN_DISABLED_OR_REVOKED', message: `Plugin ${descriptor.pluginId} is disabled or revoked` },
      };
    }

    if (descriptor.placement === 'resource') {
      if (!call.resourceRef || RAW_ABSOLUTE_PATH_RE.test(call.resourceRef)) {
        return {
          callId: call.callId,
          executingInstance: selfInstance,
          state: 'failed',
          error: {
            code: call.resourceRef ? 'RAW_ABSOLUTE_PATH_FORBIDDEN' : 'RESOURCE_REF_REQUIRED',
            message: 'Resource placement requires a logical resourceRef, never a raw absolute path',
          },
        };
      }
      if (!deps.hasResource(call.resourceRef)) {
        return {
          callId: call.callId,
          executingInstance: selfInstance,
          state: 'failed',
          error: { code: 'RESOURCE_NOT_OWNED', message: `Instance does not own resource ${call.resourceRef}` },
        };
      }
    }

    const grantCheck = validateGrant(call.callerGrant, descriptor);
    if (!grantCheck.ok) {
      return {
        callId: call.callId,
        executingInstance: selfInstance,
        state: 'failed',
        error: { code: grantCheck.code, message: grantCheck.message },
      };
    }

    const callGen = generation;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const acceptedReceipt: PluginCallReceipt = {
      callId: call.callId,
      pluginId: descriptor.pluginId,
      version: descriptor.version,
      method: descriptor.method,
      executingInstance: selfInstance,
      state: 'accepted',
      updatedAt: deps.now(),
    };
    receipts.set(call.callId, acceptedReceipt);
    inFlight.set(call.callId, {
      callId: call.callId,
      cancelId: call.cancelId,
      pluginId: descriptor.pluginId,
      generation: callGen,
      controller,
    });

    try {
      const rawResult = await Effect.runPromise(
        tool.execute(call.input, {
          signal: controller.signal,
          caller: { kind: 'user' },
          runId: call.callId,
          task: null,
          surface: 'assistant',
        }),
        { signal: controller.signal },
      );

      // If plugin was revoked/disabled while executing, discard stale result!
      if (controller.signal.aborted || !isPluginLocallyAllowed(descriptor.pluginId)) {
        const cancelledReceipt: PluginCallReceipt = {
          ...acceptedReceipt,
          state: 'cancelled',
          error: { code: 'CALL_CANCELLED', message: 'Plugin call was cancelled or revoked' },
          updatedAt: deps.now(),
        };
        receipts.set(call.callId, cancelledReceipt);
        return {
          callId: call.callId,
          executingInstance: selfInstance,
          state: 'cancelled',
          error: cancelledReceipt.error,
          receipt: cancelledReceipt,
        };
      }

      const maxBytes = deps.getPolicy().maxPluginResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
      const serialized = serializeAndValidateResult(rawResult, Boolean(descriptor.sensitive), maxBytes);
      if (!serialized.ok) {
        const failedReceipt: PluginCallReceipt = {
          ...acceptedReceipt,
          state: 'failed',
          error: { code: serialized.code, message: serialized.message },
          updatedAt: deps.now(),
        };
        receipts.set(call.callId, failedReceipt);
        return {
          callId: call.callId,
          executingInstance: selfInstance,
          state: 'failed',
          error: failedReceipt.error,
          receipt: failedReceipt,
        };
      }

      const doneReceipt: PluginCallReceipt = {
        ...acceptedReceipt,
        state: 'completed',
        result: serialized.value,
        updatedAt: deps.now(),
      };
      receipts.set(call.callId, doneReceipt);
      return {
        callId: call.callId,
        executingInstance: selfInstance,
        state: 'completed',
        result: serialized.value,
        receipt: doneReceipt,
      };
    } catch {
      const wasCancelled = controller.signal.aborted;
      const finalState: 'cancelled' | 'failed' = wasCancelled ? 'cancelled' : 'failed';
      const finalReceipt: PluginCallReceipt = {
        ...acceptedReceipt,
        state: finalState,
        error: wasCancelled
          ? { code: 'CALL_CANCELLED', message: `Call cancelled by ${callerDeviceId}` }
          : { code: 'PLUGIN_EXECUTION_FAILED', message: 'Plugin execution failed' },
        updatedAt: deps.now(),
      };
      receipts.set(call.callId, finalReceipt);
      return {
        callId: call.callId,
        executingInstance: selfInstance,
        state: finalState,
        error: finalReceipt.error,
        receipt: finalReceipt,
      };
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      inFlight.delete(call.callId);
    }
  };

  const makePluginServiceHandler = (expectedGeneration: number): Handler => async (request, caller) => {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === 'GET' && url.pathname === '/plugin/gui') {
      const pluginId = url.searchParams.get('id') ?? '';
      const version = url.searchParams.get('version') ?? '';
      if (!pluginId || !isPluginLocallyAllowed(pluginId)) {
        return Response.json({ error: 'Plugin GUI unavailable' }, { status: 404 });
      }
      const bundle = boundHost?.getGuiBundle?.(pluginId);
      if (!bundle || (version && bundle.version !== version)) {
        return Response.json({ error: 'Plugin GUI version not found' }, { status: 404 });
      }
      const digest = sha256Hex(bundle.code);
      return Response.json({
        pluginId,
        version: bundle.version,
        digest,
        code: bundle.code,
        options: bundle.options,
        executingInstance: deps.context.network.self.instanceId,
      });
    }

    if (method !== 'POST') {
      return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (!isPlainObject(body)) {
      return Response.json({ error: 'Request body must be an object' }, { status: 400 });
    }

    if (url.pathname === '/plugin/receipt') {
      const callId = typeof body.callId === 'string' ? body.callId : '';
      const receipt = callId ? receipts.get(callId) ?? null : null;
      return Response.json({ receipt });
    }

    if (url.pathname === '/plugin/cancel') {
      const callId = typeof body.callId === 'string' ? body.callId : '';
      const cancelId = typeof body.cancelId === 'string' ? body.cancelId : '';
      let cancelled = false;
      for (const active of inFlight.values()) {
        if ((callId && active.callId === callId) || (cancelId && active.cancelId === cancelId)) {
          active.controller.abort();
          cancelled = true;
        }
      }
      return Response.json({ cancelled });
    }

    if (url.pathname === '/plugin/invoke') {
      if (expectedGeneration !== generation) {
        return Response.json(
          {
            callId: typeof body.callId === 'string' ? body.callId : '',
            executingInstance: deps.context.network.self.instanceId,
            state: 'failed',
            error: { code: 'OFFER_DRAINING', message: 'Plugin offer generation is draining' },
          } satisfies PluginMethodReply,
          { status: 409 },
        );
      }

      const pluginId = typeof body.pluginId === 'string' ? body.pluginId : '';
      const version = typeof body.version === 'string' ? body.version : '';
      const methodName = typeof body.method === 'string' ? body.method : '';
      const schemaDigest = typeof body.schemaDigest === 'string' ? body.schemaDigest : '';
      const call = body.call as PluginMethodCall | undefined;

      if (!pluginId || !methodName || !call || !isPlainObject(call.input)) {
        return Response.json(
          {
            callId: call?.callId ?? '',
            executingInstance: deps.context.network.self.instanceId,
            state: 'failed',
            error: { code: 'INVALID_CALL', message: 'Invalid plugin invocation payload' },
          } satisfies PluginMethodReply,
          { status: 400 },
        );
      }

      if (call.expectedRevision && call.expectedRevision !== currentOfferRevision) {
        return Response.json(
          {
            callId: call.callId,
            executingInstance: deps.context.network.self.instanceId,
            state: 'failed',
            error: { code: 'REVISION_MISMATCH', message: 'Expected plugin offer revision mismatch' },
          } satisfies PluginMethodReply,
          { status: 409 },
        );
      }

      const key = methodTupleKey({ pluginId, version, method: methodName, schemaDigest });
      const entry = localDescriptors.get(key);
      if (!entry || entry.descriptor.localOnly || entry.descriptor.placement === 'runtime') {
        return Response.json(
          {
            callId: call.callId,
            executingInstance: deps.context.network.self.instanceId,
            state: 'failed',
            error: { code: 'METHOD_NOT_FOUND', message: 'Compatible plugin method is not published on this instance' },
          } satisfies PluginMethodReply,
          { status: 404 },
        );
      }

      const reply = await executeLocalDescriptor(entry, call, caller.principal.deviceId, caller.signal);
      return Response.json(reply);
    }

    return Response.json({ error: 'Not Found' }, { status: 404 });
  };

  const rebuildAndPublish = async (): Promise<void> => {
    const previousPluginIds = new Set([...localDescriptors.values()].map((e) => e.descriptor.pluginId));
    const nextLocal = new Map<string, { descriptor: PluginMethodDescriptor; tool: YuriPluginTool }>();
    const publishableMethods: PluginMethodDescriptor[] = [];
    const guiBundles: Array<{ pluginId: string; version: string; digest: string }> = [];
    const publishedPluginIds = new Set<string>();

    if (boundHost) {
      const manifests = new Map(boundHost.list().map((m) => [m.id, m]));
      const localTools = boundHost.localTools ? boundHost.localTools() : boundHost.tools();
      for (const tool of localTools) {
        const pluginId = tool.pluginId;
        if (!isPluginLocallyAllowed(pluginId)) {
          abortCallsForPlugin(pluginId);
          continue;
        }
        const manifest = manifests.get(pluginId);
        const dist = tool.distributed;
        const version = dist?.version ?? tool.version ?? manifest?.version ?? '0.0.0';
        // Legacy plugins without distributed declaration default to local host only!
        const localOnly = dist ? dist.localOnly === true : true;
        const placement: PluginMethodPlacement = dist?.placement ?? 'runtime';
        const effects: PluginMethodEffects = dist?.effects ?? 'unknown';
        const requiredGrants = dist?.requiredGrants ? [...dist.requiredGrants] : [];
        const schemaDigest =
          dist?.schemaDigest ??
          computeMethodSchemaDigest({
            pluginId,
            version,
            method: tool.name,
            placement,
            effects,
            requiredGrants,
            inputSchema: tool.inputSchema,
          });
        const guiBundle = boundHost.getGuiBundle?.(pluginId);
        const guiDigest = guiBundle ? sha256Hex(guiBundle.code) : undefined;
        const descriptor: PluginMethodDescriptor = {
          pluginId,
          version,
          method: tool.name,
          schemaDigest,
          placement,
          effects,
          requiredGrants,
          description: tool.description,
          ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
          ...(tool.sensitive ? { sensitive: true } : {}),
          ...(dist?.sharedIdempotency ? { sharedIdempotency: true } : {}),
          ...(guiDigest ? { guiDigest } : {}),
          localOnly,
        };
        const key = methodTupleKey(descriptor);
        nextLocal.set(key, { descriptor, tool });

        if (!localOnly && placement !== 'runtime') {
          publishableMethods.push(descriptor);
          publishedPluginIds.add(pluginId);
        }
      }

      for (const manifest of manifests.values()) {
        if (!isPluginLocallyAllowed(manifest.id)) {
          abortCallsForPlugin(manifest.id);
          continue;
        }
        const guiBundle = boundHost.getGuiBundle?.(manifest.id);
        if (guiBundle) {
          guiBundles.push({
            pluginId: manifest.id,
            version: guiBundle.version,
            digest: sha256Hex(guiBundle.code),
          });
        }
      }
    }

    // Abort in-flight calls for any plugin that was removed or disabled.
    for (const prevId of previousPluginIds) {
      if (!isPluginLocallyAllowed(prevId)) {
        abortCallsForPlugin(prevId);
      }
    }

    // Prepare new generation BEFORE publishing, then swap offer and stop accepting new calls on old generation.
    generation += 1;
    const nextGen = generation;
    currentOfferRevision = `${deps.getConfigRevision()}:g${nextGen}`;
    localDescriptors = nextLocal;

    const previousUnpublish = unpublishOffer;
    if (publishableMethods.length > 0 || guiBundles.length > 0) {
      const metadata: PublishedPluginMetadata = {
        protocolVersion: 1,
        configRevision: deps.getConfigRevision(),
        offerRevision: currentOfferRevision,
        methods: publishableMethods,
        resources: [...deps.ownedResources()],
        guiBundles,
      };
      unpublishOffer = deps.context.network.publish(
        'plugin',
        metadata as unknown as Record<string, unknown>,
        makePluginServiceHandler(nextGen),
      );
    } else {
      unpublishOffer = null;
    }
    // Retire previous offer after new offer is ready.
    previousUnpublish?.();

    const serving = new Set<string>([deps.context.network.self.instanceId]);
    for (const offer of deps.context.network.list('plugin')) {
      if (offer.expiresAt > deps.now()) serving.add(offer.instanceId);
    }
    deps.onPublishedChange?.(publishedPluginIds, [...serving]);
  };

  const collectRemoteOffers = (): Array<{ offer: Offer; meta: PublishedPluginMetadata }> => {
    const currentTime = deps.now();
    const out: Array<{ offer: Offer; meta: PublishedPluginMetadata }> = [];
    for (const offer of deps.context.network.list('plugin')) {
      if (offer.expiresAt <= currentTime) continue;
      const meta = offer.metadata as Partial<PublishedPluginMetadata> | undefined;
      if (!meta || meta.protocolVersion !== 1 || !Array.isArray(meta.methods)) continue;
      out.push({ offer, meta: meta as PublishedPluginMetadata });
    }
    return out;
  };

  const listPluginMethods = (filter?: PluginMethodFilter): readonly UnifiedPluginMethod[] => {
    const self = deps.context.network.self;
    const grouped = new Map<
      string,
      { descriptor: PluginMethodDescriptor; offers: PluginMethodOffer[]; instances: Set<string> }
    >();

    const addCandidate = (descriptor: PluginMethodDescriptor, offer: PluginMethodOffer) => {
      if (filter?.pluginId && descriptor.pluginId !== filter.pluginId) return;
      if (filter?.version && descriptor.version !== filter.version) return;
      if (filter?.placement && descriptor.placement !== filter.placement) return;
      if (filter?.resourceRef && descriptor.placement === 'resource' && offer.resourceRef !== filter.resourceRef) {
        return;
      }
      if (filter?.callerGrants) {
        const policy = deps.getPolicy();
        const deniedGrants = new Set(policy.deniedGrants ?? []);
        for (const req of descriptor.requiredGrants) {
          if (deniedGrants.has(req) || !filter.callerGrants.includes(req)) return;
        }
      }
      const key = methodTupleKey(descriptor);
      let entry = grouped.get(key);
      if (!entry) {
        entry = { descriptor, offers: [], instances: new Set() };
        grouped.set(key, entry);
      }
      if (!entry.instances.has(offer.instance)) {
        entry.instances.add(offer.instance);
        entry.offers.push(offer);
      }
    };

    // 1. Local active methods
    for (const { descriptor } of localDescriptors.values()) {
      const resources = descriptor.placement === 'resource' ? deps.ownedResources() : [undefined];
      for (const resourceRef of resources) {
        addCandidate(descriptor, {
          method: descriptor,
          instance: self.instanceId,
          deviceId: self.deviceId,
          activeRevision: currentOfferRevision,
          ...(resourceRef ? { resourceRef } : {}),
          expiresAt: deps.now() + 60_000,
        });
      }
    }

    // 2. Remote Tandem offers
    for (const { offer, meta } of collectRemoteOffers()) {
      if (offer.instanceId === self.instanceId) continue;
      for (const descriptor of meta.methods) {
        if (descriptor.localOnly || descriptor.placement === 'runtime') continue;
        if (descriptor.placement === 'resource') {
          for (const resRef of meta.resources ?? []) {
            if (RAW_ABSOLUTE_PATH_RE.test(resRef)) continue;
            addCandidate(descriptor, {
              method: descriptor,
              instance: offer.instanceId,
              deviceId: offer.deviceId,
              activeRevision: meta.offerRevision,
              resourceRef: resRef,
              expiresAt: offer.expiresAt,
            });
          }
        } else {
          addCandidate(descriptor, {
            method: descriptor,
            instance: offer.instanceId,
            deviceId: offer.deviceId,
            activeRevision: meta.offerRevision,
            expiresAt: offer.expiresAt,
          });
        }
      }
    }

    return [...grouped.entries()].map(([key, value]) => ({
      key,
      descriptor: value.descriptor,
      servingInstances: [...value.instances],
      offers: value.offers,
    }));
  };

  const findNetworkOfferForInstance = (instanceId: string): Offer | undefined =>
    collectRemoteOffers().find(({ offer }) => offer.instanceId === instanceId)?.offer;

  const invokePluginMethod = async (input: InvokePluginMethodInput): Promise<PluginMethodReply> => {
    const callId = input.callId || `call_${randomUUID()}`;
    const cancelId = input.cancelId || `cancel_${randomUUID()}`;
    const selfInstance = deps.context.network.self.instanceId;

    if (!isPlainObject(input.input)) {
      return {
        callId,
        executingInstance: selfInstance,
        state: 'failed',
        error: { code: 'INVALID_INPUT', message: 'Plugin method input must be a JSON object' },
      };
    }

    if (input.resourceRef && RAW_ABSOLUTE_PATH_RE.test(input.resourceRef)) {
      return {
        callId,
        executingInstance: selfInstance,
        state: 'failed',
        error: {
          code: 'RAW_ABSOLUTE_PATH_FORBIDDEN',
          message: 'Raw absolute filesystem paths cannot be passed across machines; use a logical resourceRef',
        },
      };
    }

    const candidates = listPluginMethods({
      pluginId: input.pluginId,
      ...(input.version ? { version: input.version } : {}),
    }).filter(
      (entry) =>
        entry.descriptor.method === input.method &&
        (!input.schemaDigest || entry.descriptor.schemaDigest === input.schemaDigest),
    );

    if (candidates.length === 0) {
      return {
        callId,
        executingInstance: selfInstance,
        state: 'failed',
        error: { code: 'METHOD_UNAVAILABLE', message: `No compatible instance provides ${input.pluginId}.${input.method}` },
      };
    }

    const targetGroup = candidates[0]!;
    const descriptor = targetGroup.descriptor;

    const grantCheck = validateGrant(input.callerGrant, descriptor);
    if (!grantCheck.ok) {
      return {
        callId,
        executingInstance: selfInstance,
        state: 'failed',
        error: { code: grantCheck.code, message: grantCheck.message },
      };
    }

    const callerGrant: PluginCallerGrant = input.callerGrant ?? {
      grantId: `local_${randomUUID()}`,
      grants: [],
      expiresAt: deps.now() + 60_000,
    };

    const callPayload: PluginMethodCall = {
      callId,
      expectedRevision: input.expectedRevision ?? '',
      ...(input.resourceRef ? { resourceRef: input.resourceRef } : {}),
      input: input.input,
      callerGrant,
      cancelId,
    };

    // 1. Runtime placement: strictly local only!
    if (descriptor.placement === 'runtime') {
      const localEntry = localDescriptors.get(methodTupleKey(descriptor));
      if (!localEntry) {
        return {
          callId,
          executingInstance: selfInstance,
          state: 'failed',
          error: { code: 'LOCAL_RUNTIME_REQUIRED', message: 'Runtime placement plugins only run on the current managed runtime' },
        };
      }
      return executeLocalDescriptor(localEntry, callPayload, deps.context.network.self.deviceId, input.signal);
    }

    // 2. Resource placement: filter strictly to offers owning resourceRef!
    let eligibleMethodOffers = targetGroup.offers;
    if (descriptor.placement === 'resource') {
      if (!input.resourceRef) {
        return {
          callId,
          executingInstance: selfInstance,
          state: 'failed',
          error: { code: 'RESOURCE_REF_REQUIRED', message: 'Resource placement requires a logical resourceRef' },
        };
      }
      eligibleMethodOffers = eligibleMethodOffers.filter((o) => o.resourceRef === input.resourceRef);
      if (eligibleMethodOffers.length === 0) {
        return {
          callId,
          executingInstance: selfInstance,
          state: 'failed',
          error: { code: 'RESOURCE_INSTANCE_UNAVAILABLE', message: `No available instance owns ${input.resourceRef}` },
        };
      }
    }

    // Prefer local instance when eligible.
    const localOffer = eligibleMethodOffers.find((o) => o.instance === selfInstance);
    if (localOffer) {
      const localEntry = localDescriptors.get(methodTupleKey(descriptor));
      if (localEntry) {
        return executeLocalDescriptor(
          localEntry,
          { ...callPayload, expectedRevision: input.expectedRevision ?? localOffer.activeRevision },
          deps.context.network.self.deviceId,
          input.signal,
        );
      }
    }

    // Remote execution via Tandem Network!
    const remoteNetworkOffers = eligibleMethodOffers
      .map((mo) => ({ mo, netOffer: findNetworkOfferForInstance(mo.instance) }))
      .filter((pair): pair is { mo: PluginMethodOffer; netOffer: Offer } => Boolean(pair.netOffer));

    if (remoteNetworkOffers.length === 0) {
      return {
        callId,
        executingInstance: selfInstance,
        state: 'failed',
        error: { code: 'NO_ELIGIBLE_OFFERS', message: 'No reachable remote offers for plugin method' },
      };
    }

    const mayRetryAcrossNodes =
      descriptor.effects === 'read' ||
      (descriptor.effects === 'idempotent' && descriptor.sharedIdempotency === true);

    const candidatesToTry = mayRetryAcrossNodes ? remoteNetworkOffers : [remoteNetworkOffers[0]!];

    for (let i = 0; i < candidatesToTry.length; i += 1) {
      const { mo, netOffer } = candidatesToTry[i]!;
      const reqPayload = {
        pluginId: descriptor.pluginId,
        version: descriptor.version,
        method: descriptor.method,
        schemaDigest: descriptor.schemaDigest,
        call: {
          ...callPayload,
          expectedRevision: input.expectedRevision ?? mo.activeRevision,
        },
      };

      const onAbort = () => {
        void cancelPluginCall(callId, cancelId, mo.instance);
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const response = await deps.context.network.request(
          [netOffer],
          new Request('http://swarm.local/plugin/invoke', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(reqPayload),
            signal: input.signal,
          }),
        );
        if (response.ok) {
          return (await response.json()) as PluginMethodReply;
        }
        const parsed = (await response.json().catch(() => null)) as PluginMethodReply | null;
        if (parsed && typeof parsed.state === 'string') {
          if (mayRetryAcrossNodes && response.status >= 500 && i + 1 < candidatesToTry.length) {
            continue;
          }
          return parsed;
        }
        if (mayRetryAcrossNodes && response.status >= 500 && i + 1 < candidatesToTry.length) {
          continue;
        }
        return {
          callId,
          executingInstance: mo.instance,
          state: 'failed',
          error: { code: `REMOTE_HTTP_${response.status}`, message: `Remote plugin invocation failed with HTTP ${response.status}` },
        };
      } catch (error) {
        if (input.signal?.aborted) {
          return {
            callId,
            executingInstance: mo.instance,
            state: 'cancelled',
            error: { code: 'CALL_CANCELLED', message: 'Plugin call cancelled by caller' },
          };
        }
        const msg = error instanceof Error ? error.message : String(error);
        const failedBeforeDispatch = msg.includes('transport_failed_before_dispatch');
        if (mayRetryAcrossNodes && failedBeforeDispatch && i + 1 < candidatesToTry.length) {
          continue;
        }
        if (!mayRetryAcrossNodes && !failedBeforeDispatch) {
          // External or unknown side effect after dispatch: NEVER retry; mark unknown so caller checks plugin.receipt(callId)!
          return {
            callId,
            executingInstance: mo.instance,
            state: 'unknown',
            error: {
              code: 'RECEIPT_UNKNOWN',
              message: 'Response lost after dispatch; query plugin.receipt(callId) instead of retrying',
            },
          };
        }
        if (mayRetryAcrossNodes && i + 1 < candidatesToTry.length) {
          continue;
        }
        return {
          callId,
          executingInstance: mo.instance,
          state: mayRetryAcrossNodes ? 'failed' : 'unknown',
          error: { code: 'TRANSPORT_ERROR', message: msg },
        };
      } finally {
        input.signal?.removeEventListener('abort', onAbort);
      }
    }

    return {
      callId,
      executingInstance: selfInstance,
      state: 'failed',
      error: { code: 'NO_ELIGIBLE_OFFERS', message: 'All eligible offers failed' },
    };
  };

  const getPluginReceipt = async (callId: string, executingInstance?: string): Promise<PluginCallReceipt | null> => {
    const local = receipts.get(callId);
    if (local && (!executingInstance || executingInstance === deps.context.network.self.instanceId)) {
      return local;
    }
    const targetOffers = executingInstance
      ? collectRemoteOffers().filter(({ offer }) => offer.instanceId === executingInstance)
      : collectRemoteOffers();

    for (const { offer } of targetOffers) {
      try {
        const res = await deps.context.network.request(
          [offer],
          new Request('http://swarm.local/plugin/receipt', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ callId }),
          }),
        );
        if (!res.ok) continue;
        const payload = (await res.json()) as { receipt?: PluginCallReceipt | null };
        if (payload.receipt) return payload.receipt;
      } catch {
        // Try next offer if executingInstance wasn't pinned.
      }
    }
    return null;
  };

  const cancelPluginCall = async (
    callId: string,
    cancelId: string,
    executingInstance?: string,
  ): Promise<boolean> => {
    let cancelled = false;
    for (const active of inFlight.values()) {
      if ((callId && active.callId === callId) || (cancelId && active.cancelId === cancelId)) {
        active.controller.abort();
        cancelled = true;
      }
    }
    if (cancelled && (!executingInstance || executingInstance === deps.context.network.self.instanceId)) {
      return true;
    }
    const targetOffers = executingInstance
      ? collectRemoteOffers().filter(({ offer }) => offer.instanceId === executingInstance)
      : collectRemoteOffers();
    for (const { offer } of targetOffers) {
      try {
        const res = await deps.context.network.request(
          [offer],
          new Request('http://swarm.local/plugin/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ callId, cancelId }),
          }),
        );
        if (res.ok) {
          const payload = (await res.json()) as { cancelled?: boolean };
          if (payload.cancelled) cancelled = true;
        }
      } catch {
        // Best effort remote cancel.
      }
    }
    return cancelled;
  };

  const fetchRemotePluginGui = async (
    pluginId: string,
    version: string,
    expectedDigest?: string,
  ): Promise<VerifiedPluginGuiBundle | null> => {
    const matchingOffers = collectRemoteOffers().filter(({ meta }) =>
      meta.guiBundles.some(
        (b) =>
          b.pluginId === pluginId &&
          b.version === version &&
          (!expectedDigest || b.digest === expectedDigest),
      ),
    );
    for (const { offer } of matchingOffers) {
      try {
        const res = await deps.context.network.request(
          [offer],
          new Request(
            `http://swarm.local/plugin/gui?id=${encodeURIComponent(pluginId)}&version=${encodeURIComponent(version)}`,
            { method: 'GET' },
          ),
        );
        if (!res.ok) continue;
        const payload = (await res.json()) as Partial<VerifiedPluginGuiBundle>;
        if (
          payload.pluginId !== pluginId ||
          payload.version !== version ||
          typeof payload.code !== 'string' ||
          typeof payload.digest !== 'string'
        ) {
          continue;
        }
        // Verify content digest cryptographically!
        const computed = sha256Hex(payload.code);
        if (computed !== payload.digest) continue;
        if (expectedDigest && computed !== expectedDigest) continue;
        return {
          pluginId,
          version,
          digest: computed,
          code: payload.code,
          options: isPlainObject(payload.options) ? payload.options : {},
          executingInstance: payload.executingInstance ?? offer.instanceId,
        };
      } catch {
        // Try next compatible offer.
      }
    }
    return null;
  };

  const projectRemoteToolsForHost = (): readonly YuriPluginTool[] => {
    const methods = listPluginMethods();
    const seenKeys = new Set<string>();
    const tools: YuriPluginTool[] = [];
    for (const entry of methods) {
      const { descriptor } = entry;
      const toolKey = `${descriptor.pluginId}\0${descriptor.method}`;
      if (seenKeys.has(toolKey)) continue;
      seenKeys.add(toolKey);
      tools.push({
        pluginId: descriptor.pluginId,
        name: descriptor.method,
        version: descriptor.version,
        description: descriptor.description ?? `${descriptor.pluginId}.${descriptor.method}`,
        ...(descriptor.inputSchema ? { inputSchema: { ...descriptor.inputSchema } } : {}),
        ...(descriptor.sensitive ? { sensitive: true as const } : {}),
        distributed: {
          version: descriptor.version,
          schemaDigest: descriptor.schemaDigest,
          placement: descriptor.placement,
          effects: descriptor.effects,
          requiredGrants: descriptor.requiredGrants,
          sharedIdempotency: descriptor.sharedIdempotency,
          localOnly: descriptor.localOnly,
        },
        execute: (input, ctx) =>
          Effect.tryPromise({
            try: async () => {
              const reply = await invokePluginMethod({
                pluginId: descriptor.pluginId,
                version: descriptor.version,
                method: descriptor.method,
                schemaDigest: descriptor.schemaDigest,
                input,
                callId: ctx?.runId ? `${ctx.runId}:${randomUUID()}` : undefined,
                signal: ctx?.signal,
                callerGrant: {
                  grantId: `host_${randomUUID()}`,
                  grants: [...descriptor.requiredGrants],
                  expiresAt: deps.now() + 60_000,
                },
              });
              if (reply.state === 'completed') return reply.result;
              throw new Error(reply.error?.message ?? `Distributed plugin call ${reply.state}`);
            },
            catch: (cause) =>
              ({
                _tag: 'GatewayHttpError',
                status: 502,
                code: 'DISTRIBUTED_PLUGIN_ERROR',
                message: cause instanceof Error ? cause.message : String(cause),
              }) as never,
          }),
      });
    }
    return tools;
  };

  const bindPluginHost = (host: YuriPluginHostService): (() => void) => {
    unsubHostChange?.();
    unsubDistributedProvider?.();
    boundHost = host;
    unsubHostChange = host.onChange?.(() => {
      void rebuildAndPublish();
    }) ?? null;
    unsubDistributedProvider = host.setDistributedToolProvider?.(projectRemoteToolsForHost) ?? null;
    void rebuildAndPublish();
    return () => {
      if (boundHost === host) {
        unsubHostChange?.();
        unsubHostChange = null;
        unsubDistributedProvider?.();
        unsubDistributedProvider = null;
        boundHost = null;
      }
    };
  };

  const close = () => {
    unsubHostChange?.();
    unsubHostChange = null;
    unsubDistributedProvider?.();
    unsubDistributedProvider = null;
    unpublishOffer?.();
    unpublishOffer = null;
    for (const active of inFlight.values()) {
      active.controller.abort();
    }
    inFlight.clear();
    boundHost = null;
  };

  return {
    bindPluginHost,
    rebuildAndPublish,
    listPluginMethods,
    invokePluginMethod,
    getPluginReceipt,
    cancelPluginCall,
    fetchRemotePluginGui,
    close,
  };
}
