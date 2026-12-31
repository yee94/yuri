import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { OpenCode } from '@opencode/client';
import { Cause, Effect, Exit } from 'effect';
import { LlmBridge, LLM_BRIDGE_VERSION } from './bridge-contract.ts';
import type { ProviderTransport } from '../swarm/provider/index.ts';
import {
  startIsolatedProviderLoopbackBridge,
  type IsolatedProviderLoopbackBridge,
} from '../../runtime/drivers/shared.ts';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
// Source keeps the bundle beside this module; the published gateway keeps it at the
// `dist-gateway/` root while this code may be emitted into `dist-gateway/chunks/`.
export const BRIDGE_PLUGIN_PATHS: ReadonlyArray<string> = [
  path.join(MODULE_DIR, 'bridge-plugin.bundle.js'),
  path.join(MODULE_DIR, '..', 'bridge-plugin.bundle.js'),
];

type BridgeFs = Pick<typeof fs, 'readFile' | 'mkdir' | 'writeFile' | 'rename' | 'rm'>;

const readBridgeBundle = async (fsLike: BridgeFs, candidates: ReadonlyArray<string>): Promise<Buffer> => {
  for (let index = 0; ; index++) {
    try {
      return await fsLike.readFile(candidates[index]!);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT' || index >= candidates.length - 1) throw error;
    }
  }
};

// Every directory activates one upstream Location that the shared service keeps
// alive. The directory is keyed by plugin content, so restarts and concurrent
// hosts running the same bundle reuse one Location instead of adding one each.
export async function prepareLlmBridgeDirectory({
  pluginPath,
  root = os.tmpdir(),
  fsLike = fs,
}: { pluginPath?: string; root?: string; fsLike?: BridgeFs } = {}): Promise<string> {
  const code = await readBridgeBundle(fsLike, pluginPath ? [pluginPath] : BRIDGE_PLUGIN_PATHS);
  const digest = createHash('sha256').update(code).digest('hex').slice(0, 16);
  const directory = path.join(root, `yuri-inference-${digest}`);
  const plugins = path.join(directory, '.opencode', 'plugins');
  const target = path.join(plugins, 'yuri-llm.js');
  const current = await fsLike.readFile(target).catch(() => null);
  if (current && current.equals(code)) return directory;
  await fsLike.mkdir(plugins, { recursive: true });
  // Another host may be loading the same file; replace it atomically.
  const staging = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fsLike.writeFile(staging, code);
    await fsLike.rename(staging, target);
  } catch (error) {
    await fsLike.rm(staging, { force: true });
    throw error;
  }
  return directory;
}

/**
 * Promise boundary for Effect work. Aborting `signal` interrupts the fiber and
 * rejects with the caller's own reason; failures are rethrown unwrapped.
 */
export async function runAbortable<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal | null): Promise<A> {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(effect, signal ? { signal } : undefined);
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) signal?.throwIfAborted();
  throw Cause.squash(exit.cause);
}

type EnsureBridgeDirectory = (context: { client: any }) => Promise<string>;

export interface LlmBridgeRuntime {
  readonly ensureDirectory: (context?: { client?: unknown }) => Promise<string>;
  /** Concurrent callers with the same `key` and directory share one repair. */
  readonly reloadLocation: (input: {
    key: unknown; client: any; directory: string; ensureBridgeDirectory: EnsureBridgeDirectory;
  }) => Promise<void>;
  /** Lazily starts one per-runtime isolated loopback bridge for a given Y6 ProviderTransport. */
  readonly ensureProviderBridge?: (
    providerTransport: ProviderTransport,
  ) => Promise<{ readonly url: string; readonly token: string }>;
  readonly stop: () => Promise<void>;
}

/** Bridge caches owned by one host, so embedded or test gateways never observe each other's. */
export function createLlmBridgeRuntime(): LlmBridgeRuntime {
  let directoryPromise: Promise<string> | undefined;
  const prepare = () => prepareLlmBridgeDirectory()
    .catch((error) => { directoryPromise = undefined; throw error; });
  // A Location inventory describes one OpenCode service, not every service using
  // this temporary root. Never delete peer directories based on that inventory.
  const bridgeReloads = new Map<unknown, { directory: string; promise: Promise<void> }>();
  const providerBridges = new Map<ProviderTransport, Promise<IsolatedProviderLoopbackBridge>>();

  return {
    ensureDirectory: async () => {
      if (!directoryPromise) directoryPromise = prepare();
      const pending = directoryPromise;
      const directory = await pending;
      try {
        await fs.access(path.join(directory, '.opencode', 'plugins', 'yuri-llm.js'));
        return directory;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        if (directoryPromise === pending) directoryPromise = prepare();
        return directoryPromise!;
      }
    },
    reloadLocation: ({ key, client, directory, ensureBridgeDirectory }) => {
      const current = bridgeReloads.get(key);
      if (current?.directory === directory) return current.promise;
      const entry = { directory, promise: null as unknown as Promise<void> };
      entry.promise = Promise.resolve().then(async () => {
        await ensureBridgeDirectory({ client });
        await client.debug.location.evict({ location: { directory } });
        await client.plugin.list({ location: { directory } });
      }).finally(() => {
        if (bridgeReloads.get(key) === entry) bridgeReloads.delete(key);
      });
      // A caller may cancel before subscribing; a shared repair can still finish.
      void entry.promise.catch(() => undefined);
      bridgeReloads.set(key, entry);
      return entry.promise;
    },
    ensureProviderBridge: async (providerTransport) => {
      let pending = providerBridges.get(providerTransport);
      if (!pending) {
        pending = startIsolatedProviderLoopbackBridge(providerTransport).catch((error) => {
          providerBridges.delete(providerTransport);
          throw error;
        });
        providerBridges.set(providerTransport, pending);
      }
      const bridge = await pending;
      return { url: bridge.url, token: bridge.token };
    },
    // The content-addressed directory may be shared with other hosts, so shutdown
    // only forgets it and never deletes it.
    stop: async () => {
      directoryPromise = undefined;
      bridgeReloads.clear();
      const bridges = [...providerBridges.values()];
      providerBridges.clear();
      await Promise.all(
        bridges.map((pending) => pending.then((bridge) => bridge.close()).catch(() => {})),
      );
    },
  };
}

const defaultRuntime = createLlmBridgeRuntime();

export const ensureLlmBridgeDirectory = (context?: { client?: unknown }): Promise<string> =>
  defaultRuntime.ensureDirectory(context);

export const stopLlmBridgeDirectory = (): Promise<void> => defaultRuntime.stop();

export interface GenerateCleanCompletionInput {
  readonly buildOpenCodeUrl?: (pathname: string, search?: string) => string;
  readonly getOpenCodeAuthHeaders?: () => Record<string, string>;
  /** Structural view of the official `@opencode/client`. */
  readonly clientFactory?: () => any;
  readonly providerID?: string;
  readonly modelID?: string;
  readonly variant?: string;
  readonly messages?: ReadonlyArray<unknown>;
  readonly tools?: ReadonlyArray<unknown>;
  readonly cacheKey?: string;
  readonly maxOutputTokens?: number;
  readonly signal?: AbortSignal;
  readonly ensureBridgeDirectory?: EnsureBridgeDirectory;
  /** Defaults to the process-wide runtime. */
  readonly runtime?: LlmBridgeRuntime;
  /** Optional Y6 Swarm ProviderTransport; when bound for `providerID`, forwards RPC HTTP via isolated loopback bridge. */
  readonly providerTransport?: ProviderTransport;
}

export interface CleanBridgeResult {
  readonly firstTextMs?: number;
  readonly text?: string;
  readonly toolCalls?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: unknown }>;
  readonly finishReason?: string;
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number; readonly cacheReadInputTokens?: number };
  readonly source?: string;
}

export async function generateCleanCompletion({ buildOpenCodeUrl, getOpenCodeAuthHeaders, clientFactory,
  providerID, modelID, variant, messages, tools, cacheKey = randomUUID(), maxOutputTokens, signal,
  runtime = defaultRuntime, ensureBridgeDirectory = runtime.ensureDirectory, providerTransport,
}: GenerateCleanCompletionInput): Promise<CleanBridgeResult> {
  signal?.throwIfAborted();
  const providedClient = clientFactory?.();
  const baseUrl = providedClient ? null : buildOpenCodeUrl!('/', '').replace(/\/$/, '');
  const client: any = providedClient ?? OpenCode.make({ baseUrl: baseUrl!, headers: getOpenCodeAuthHeaders!() });
  const directory = await ensureBridgeDirectory({ client });
  const options = { location: { directory }, signal };
  const rpc: any = client.rpc(LlmBridge);
  // Loading this isolated Location activates only its own plugin file, without global config writes.
  await client.plugin.list({ location: { directory } }, { signal });
  let ready: { version?: number };
  let reloaded = false;
  for (let attempt = 0; ; attempt++) {
    try { ready = await rpc.ready({}, options); break; }
    catch (error) {
      if (signal?.aborted || (error as { type?: unknown })?.type !== 'rpc.unavailable') throw error;
      if (attempt >= 20) {
        if (reloaded || typeof client.debug?.location?.evict !== 'function') throw error;
        reloaded = true;
        const reload = runtime.reloadLocation({ key: baseUrl ?? client, client, directory, ensureBridgeDirectory });
        // Interrupting this wait leaves the shared repair running for its other callers.
        await runAbortable(Effect.tryPromise({ try: () => reload, catch: (cause) => cause }), signal);
        attempt = -1;
        continue;
      }
      await runAbortable(Effect.sleep('250 millis'), signal);
    }
  }
  signal?.throwIfAborted();
  if (ready.version !== LLM_BRIDGE_VERSION) throw new Error('Incompatible Yuri LLM bridge');
  let providerBridge: { readonly url: string; readonly token: string } | undefined;
  if (providerTransport && providerID && (await providerTransport.hasBinding(providerID))) {
    signal?.throwIfAborted();
    if (runtime.ensureProviderBridge) {
      providerBridge = await runtime.ensureProviderBridge(providerTransport);
    }
  }
  try {
    const result = await rpc.generate({ providerID, modelID, ...(variant ? { variant } : {}), messages,
      ...(tools ? { tools } : {}), cacheKey, ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(providerBridge ? { providerBridge } : {}),
    }, options);
    signal?.throwIfAborted();
    return { ...result, source: 'opencode.llm.bridge' };
  } catch (error) {
    if (!signal?.aborted) {
      const failure = error as { type?: unknown; data?: any } | undefined;
      const data = failure?.data && typeof failure.data === 'object' ? failure.data : null;
      console.warn('[yuri.llm] clean inference failed', {
        providerID,
        modelID,
        errorType: typeof failure?.type === 'string' ? failure.type : 'unknown',
        ...(typeof data?.reason === 'string' ? { reason: data.reason } : {}),
        ...(Number.isInteger(data?.status) ? { status: data.status } : {}),
        ...(typeof data?.diagnostic === 'string' ? { diagnostic: data.diagnostic } : {}),
      });
    }
    throw error;
  }
}
