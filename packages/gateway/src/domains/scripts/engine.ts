import variant from '@jitl/quickjs-wasmfile-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import {
  BOOTSTRAP_FILE,
  INTERNAL_LOG,
  INTERNAL_SKIP,
  SCRIPT_FILE,
  buildBootstrapSource,
  wrapUserSource,
  type RunGlobals,
} from './bootstrap.ts';
import {
  SCRIPT_LIMITS,
  ScriptCallError,
  type JsonObject,
  type JsonValue,
  type ScriptCallContext,
  type ScriptHandlerMap,
  type ScriptRunError,
  type ScriptRunStatus,
  type ScriptTraceEntry,
} from './contract.ts';

export type ScriptLimits = { -readonly [K in keyof typeof SCRIPT_LIMITS]: number };

export interface ScriptEngineInput {
  readonly source: string;
  readonly handlers: ScriptHandlerMap;
  readonly callContext: Omit<ScriptCallContext, 'signal'>;
  readonly run: Omit<RunGlobals, 'id' | 'trigger' | 'caller'>;
  readonly signal: AbortSignal;
  readonly limits?: Partial<ScriptLimits>;
  readonly now?: () => number;
}

export interface ScriptEngineResult {
  readonly status: Exclude<ScriptRunStatus, 'running'>;
  readonly result?: JsonValue;
  readonly error?: ScriptRunError;
  readonly skipReason?: string;
  readonly trace: ReadonlyArray<ScriptTraceEntry>;
  readonly logs: string;
  /** Guest `run.state` after the run; present only for `success` / `skipped`. */
  readonly state?: JsonObject;
  /** Set when QuickJS refused to dispose cleanly (leaked handle); the shared WASM module is then reloaded. */
  readonly disposeError?: string;
}

let modulePromise: Promise<QuickJSWASMModule> | null = null;

function loadModule(): Promise<QuickJSWASMModule> {
  modulePromise ??= newQuickJSWASMModuleFromVariant(variant).catch((error: unknown) => {
    modulePromise = null;
    throw error;
  });
  return modulePromise;
}

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function truncateBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text;
  const marker = '...';
  const cut = new TextDecoder().decode(encoder.encode(text).subarray(0, Math.max(0, max - marker.length)));
  return `${cut.replace(/\uFFFD+$/, '')}${marker}`;
}

function lineFromStack(stack: unknown): number | undefined {
  if (typeof stack !== 'string') return undefined;
  const marker = stack.indexOf(`${SCRIPT_FILE}:`);
  if (marker < 0) return undefined;
  const line = Number.parseInt(stack.slice(marker + SCRIPT_FILE.length + 1), 10);
  return line > 0 ? line : undefined;
}

interface GuestError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly code?: string;
}

function describeGuestError(ctx: QuickJSContext, handle: QuickJSHandle): GuestError {
  const read = (key: string): unknown => {
    const prop = ctx.getProp(handle, key);
    try {
      return ctx.dump(prop);
    } catch {
      return undefined;
    } finally {
      prop.dispose();
    }
  };
  if (ctx.typeof(handle) !== 'object') {
    let value: unknown;
    try {
      value = ctx.dump(handle);
    } catch {
      value = undefined;
    }
    return { name: 'Error', message: typeof value === 'string' ? value : JSON.stringify(value) ?? 'unknown error' };
  }
  const name = read('name');
  const message = read('message');
  const stack = read('stack');
  const code = read('code');
  return {
    name: typeof name === 'string' ? name : 'Error',
    message: typeof message === 'string' ? message : String(message ?? ''),
    stack: typeof stack === 'string' ? stack : undefined,
    code: typeof code === 'string' ? code : undefined,
  };
}

function failureOf(error: unknown): { code: string; message: string } {
  if (error instanceof ScriptCallError) return { code: error.code, message: error.message };
  return { code: 'internal_error', message: error instanceof Error ? error.message : String(error) };
}

export async function runScriptEngine(input: ScriptEngineInput): Promise<ScriptEngineResult> {
  const limits: ScriptLimits = { ...SCRIPT_LIMITS, ...input.limits };
  const now = input.now ?? Date.now;

  const trace: ScriptTraceEntry[] = [];
  const logLines: string[] = [];
  let logBytes = 0;
  let logTruncated = false;
  let callCount = 0;
  let pendingHostCalls = 0;
  const pendingTrace = new Map<number, { line: number; name: string; args: string; startedAt: number }>();
  const deferreds = new Set<QuickJSDeferredPromise>();

  let cancelled = input.signal.aborted;
  let skipReason: string | undefined;
  let callLimitHit = false;
  let callLimitLine = 0;
  let cpuExceeded = false;
  let sliceExceeded = false;
  let finishing = false;
  let finished = false;
  let cpuMs = 0;
  let sliceStart: number | null = null;
  let dirty = false;
  let wake: (() => void) | null = null;

  const notify = (): void => {
    dirty = true;
    const resume = wake;
    wake = null;
    resume?.();
  };
  const onAbort = (): void => {
    cancelled = true;
    notify();
  };
  input.signal.addEventListener('abort', onAbort, { once: true });

  const addLog = (level: string, message: string): void => {
    if (logTruncated) return;
    const line = `[${level}] ${message}`;
    const size = byteLength(line) + 1;
    if (logLines.length >= limits.maxLogLines || logBytes + size > limits.maxLogBytes) {
      logTruncated = true;
      logLines.push('[truncated] log output limit reached');
      return;
    }
    logLines.push(line);
    logBytes += size;
  };

  const timed = <T>(fn: () => T): T => {
    sliceStart = performance.now();
    try {
      return fn();
    } finally {
      cpuMs += performance.now() - sliceStart;
      sliceStart = null;
    }
  };

  const mod = await loadModule();
  const rt: QuickJSRuntime = mod.newRuntime();
  let ctx: QuickJSContext | null = null;
  let promiseHandle: QuickJSHandle | null = null;

  const finalize = (outcome: Omit<ScriptEngineResult, 'trace' | 'logs' | 'disposeError'>): ScriptEngineResult => {
    finished = true;
    for (const [seq, info] of pendingTrace) {
      trace.push({
        seq,
        line: info.line,
        name: info.name,
        args: info.args,
        ok: false,
        error: { code: 'cancelled', message: 'run ended before the call settled' },
        startedAt: info.startedAt,
        durationMs: Math.max(0, now() - info.startedAt),
      });
    }
    pendingTrace.clear();
    trace.sort((a, b) => a.seq - b.seq);
    let disposeError: string | undefined;
    try {
      for (const deferred of deferreds) if (deferred.alive) deferred.dispose();
      deferreds.clear();
      if (promiseHandle?.alive) promiseHandle.dispose();
      if (ctx?.alive) ctx.dispose();
      if (rt.alive) rt.dispose();
    } catch (error) {
      disposeError = error instanceof Error ? error.message : String(error);
      modulePromise = null;
    }
    input.signal.removeEventListener('abort', onAbort);
    return { ...outcome, trace, logs: logLines.join('\n'), ...(disposeError ? { disposeError } : {}) };
  };

  try {
    rt.setMemoryLimit(limits.memoryBytes);
    rt.setMaxStackSize(limits.stackBytes);
    rt.setInterruptHandler(() => {
      if (finishing) return false;
      if (cancelled || skipReason !== undefined || callLimitHit) return true;
      if (sliceStart === null) return false;
      const sliceMs = performance.now() - sliceStart;
      if (cpuMs + sliceMs > limits.guestCpuMs) {
        cpuExceeded = true;
        return true;
      }
      if (sliceMs > limits.guestSliceMs) {
        sliceExceeded = true;
        return true;
      }
      return false;
    });
    const context = rt.newContext();
    ctx = context;

    const callContext: ScriptCallContext = { ...input.callContext, signal: input.signal };

    const settleDeferred = (deferred: QuickJSDeferredPromise, ok: boolean, text: string): void => {
      if (finished || !deferred.alive) return;
      const value = context.newString(text);
      if (ok) deferred.resolve(value);
      else deferred.reject(value);
      value.dispose();
      deferreds.delete(deferred);
      deferred.dispose();
    };

    const hostCall = context.newFunction('__yuriCall', (nameHandle, argsHandle, lineHandle) => {
      const name = context.getString(nameHandle);
      const argsJson = context.getString(argsHandle);
      const line = context.getNumber(lineHandle);

      if (name === INTERNAL_LOG) {
        try {
          const [level, message] = JSON.parse(argsJson) as [string, string];
          addLog(String(level), truncateBytes(String(message), limits.maxLogBytes));
        } catch {
          // Malformed log payloads are dropped.
        }
        return context.undefined;
      }
      if (name === INTERNAL_SKIP) {
        const [reason] = JSON.parse(argsJson) as [string];
        skipReason ??= String(reason).trim() || 'skipped';
        return context.undefined;
      }

      const seq = ++callCount;
      const startedAt = now();
      // Fleet commands, prompts and remote reports must stay out of the persisted call trace.
      const fleetCall = name.startsWith('fleet.');
      const argsSummary = fleetCall ? '[redacted]' : truncateBytes(argsJson, limits.maxTraceFieldBytes);
      const deferred = context.newPromise();
      deferreds.add(deferred);

      const record = (entry: Pick<ScriptTraceEntry, 'ok' | 'result' | 'error'>): void => {
        if (finished) return;
        trace.push({
          seq,
          line,
          name,
          args: argsSummary,
          ...entry,
          startedAt,
          durationMs: Math.max(0, now() - startedAt),
        });
      };

      const fail = (failure: { code: string; message: string }): void => {
        record({ ok: false, error: failure });
        settleDeferred(deferred, false, JSON.stringify(failure));
      };

      // The returned handle must stay alive until this function returns, so synchronous failures settle on a microtask.
      const failLater = (failure: { code: string; message: string }): QuickJSHandle => {
        record({ ok: false, error: failure });
        pendingHostCalls++;
        queueMicrotask(() => {
          pendingHostCalls--;
          settleDeferred(deferred, false, JSON.stringify(failure));
          notify();
        });
        return deferred.handle;
      };

      if (seq > limits.maxCalls) {
        callLimitHit = true;
        callLimitLine = line;
        return failLater({ code: 'call_limit', message: `script exceeded ${limits.maxCalls} yuri calls` });
      }

      const handler = Object.hasOwn(input.handlers, name) ? input.handlers[name] : undefined;
      if (!handler) return failLater(/^plugins[.\[]/.test(name)
        ? { code: 'plugin_unavailable', message: 'Plugin tool is unavailable.' }
        : { code: 'unknown_method', message: `unknown method yuri.${name}` });
      const sensitive = fleetCall || ('sensitive' in handler && handler.sensitive === true);

      let args: ReadonlyArray<JsonValue>;
      try {
        args = JSON.parse(argsJson) as ReadonlyArray<JsonValue>;
      } catch (error) {
        return failLater(failureOf(error));
      }
      pendingHostCalls++;
      pendingTrace.set(seq, { line, name, args: argsSummary, startedAt });

      const settle = (outcome: { ok: true; value: string } | { ok: false; failure: { code: string; message: string } }): void => {
        pendingHostCalls--;
        notify();
        if (finished) return;
        pendingTrace.delete(seq);
        if (outcome.ok) {
          record({ ok: true, result: sensitive ? '[redacted]' : truncateBytes(outcome.value, limits.maxTraceFieldBytes) });
          settleDeferred(deferred, true, outcome.value);
        } else {
          fail(outcome.failure);
        }
      };

      new Promise<JsonValue>((resolve) => resolve(handler(args, callContext))).then(
        (value) => {
          let text: string;
          try {
            text = JSON.stringify(value ?? null);
          } catch (error) {
            settle({ ok: false, failure: failureOf(error) });
            return;
          }
          settle({ ok: true, value: text });
        },
        (error: unknown) => settle({ ok: false, failure: failureOf(error) }),
      );
      return deferred.handle;
    });
    context.setProp(context.global, '__yuriCall', hostCall);
    hostCall.dispose();

    const bootstrap = buildBootstrapSource({
      handlerNames: Object.keys(input.handlers),
      run: {
        id: input.callContext.runId,
        trigger: input.callContext.trigger,
        caller: input.callContext.caller,
        scheduledAt: input.run.scheduledAt,
        lastRun: input.run.lastRun,
        state: input.run.state,
        event: input.run.event ?? input.callContext.event ?? null,
        assistantId: input.run.assistantId ?? input.callContext.assistantId ?? input.callContext.assistantTrigger?.assistantId ?? null,
      },
    });

    const classifyFailure = (errorHandle: QuickJSHandle): ScriptEngineResult => {
      const guest = describeGuestError(context, errorHandle);
      errorHandle.dispose();
      if (cancelled) return finalize({ status: 'cancelled' });
      if (skipReason !== undefined) return readFinalState('skipped');
      if (callLimitHit) {
        return finalize({
          status: 'error',
          error: { code: 'call_limit', message: `script exceeded ${limits.maxCalls} yuri calls`, ...(callLimitLine ? { line: callLimitLine } : {}) },
        });
      }
      if (cpuExceeded) {
        return finalize({
          status: 'error',
          error: { code: 'cpu_limit', message: `script exceeded ${limits.guestCpuMs}ms of CPU time` },
        });
      }
      if (sliceExceeded) {
        return finalize({
          status: 'error',
          error: {
            code: 'cpu_slice_exceeded',
            message: `script computed for more than ${limits.guestSliceMs}ms without awaiting a yuri call`,
          },
        });
      }
      if (guest.name === 'InternalError' && /out of memory/i.test(guest.message)) {
        return finalize({ status: 'error', error: { code: 'memory_limit', message: 'script exceeded the memory limit' } });
      }
      const line = lineFromStack(guest.stack);
      const code = guest.code ?? (guest.name === 'SyntaxError' ? 'syntax_error' : 'script_error');
      const message = guest.name === 'YuriError' || guest.name === 'Error' ? guest.message : `${guest.name}: ${guest.message}`;
      return finalize({ status: 'error', error: { code, message, ...(line ? { line } : {}) } });
    };

    function readFinalState(status: 'success' | 'skipped', result?: JsonValue): ScriptEngineResult {
      finishing = true;
      const base = status === 'skipped' ? { status, skipReason } : { status, ...(result !== undefined ? { result } : {}) };
      const evaluated = timed(() => context.evalCode('JSON.stringify(run.state)', 'state.js'));
      if ('error' in evaluated && evaluated.error) {
        evaluated.error.dispose();
        return finalize({ status: 'error', error: { code: 'invalid_state', message: 'run.state is not JSON serializable' } });
      }
      const handle = (evaluated as { value: QuickJSHandle }).value;
      const text = context.typeof(handle) === 'string' ? context.getString(handle) : undefined;
      handle.dispose();
      if (text === undefined) return finalize({ ...base, state: {} });
      if (byteLength(text) > limits.maxStateBytes) {
        return finalize({
          status: 'error',
          error: { code: 'state_too_large', message: `run.state exceeds ${limits.maxStateBytes} bytes` },
        });
      }
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return finalize({ status: 'error', error: { code: 'invalid_state', message: 'run.state must be a JSON object' } });
      }
      return finalize({ ...base, state: parsed as JsonObject });
    }

    const prelude = timed(() => context.evalCode(bootstrap, BOOTSTRAP_FILE));
    if ('error' in prelude && prelude.error) {
      const guest = describeGuestError(context, prelude.error);
      prelude.error.dispose();
      return finalize({ status: 'error', error: { code: 'internal_error', message: `bootstrap failed: ${guest.message}` } });
    }
    (prelude as { value: QuickJSHandle }).value.dispose();

    const evaluated = timed(() => context.evalCode(wrapUserSource(input.source), SCRIPT_FILE));
    if ('error' in evaluated && evaluated.error) return classifyFailure(evaluated.error);
    promiseHandle = (evaluated as { value: QuickJSHandle }).value;

    for (;;) {
      const jobs = timed(() => rt.executePendingJobs());
      if ('error' in jobs && jobs.error) return classifyFailure(jobs.error);
      if (cancelled) return finalize({ status: 'cancelled' });

      const state = context.getPromiseState(promiseHandle);
      if (state.type === 'fulfilled') {
        let result: JsonValue | undefined;
        try {
          const dumped = context.dump(state.value) as JsonValue | undefined;
          state.value.dispose();
          if (dumped !== undefined) {
            const text = JSON.stringify(dumped);
            if (byteLength(text) > limits.maxResultBytes) {
              return finalize({
                status: 'error',
                error: { code: 'result_too_large', message: `result exceeds ${limits.maxResultBytes} bytes` },
              });
            }
            result = dumped;
          }
        } catch {
          return finalize({
            status: 'error',
            error: { code: 'result_not_serializable', message: 'script result is not JSON serializable' },
          });
        }
        return readFinalState('success', result);
      }
      if (state.type === 'rejected') return classifyFailure(state.error);

      if (skipReason !== undefined) return readFinalState('skipped');
      if (callLimitHit) {
        return finalize({
          status: 'error',
          error: { code: 'call_limit', message: `script exceeded ${limits.maxCalls} yuri calls`, ...(callLimitLine ? { line: callLimitLine } : {}) },
        });
      }
      if (pendingHostCalls === 0 && !rt.hasPendingJob()) {
        return finalize({
          status: 'error',
          error: { code: 'script_stalled', message: 'script is waiting on a promise that can never settle' },
        });
      }
      if (!dirty) await new Promise<void>((resolve) => { wake = resolve; });
      dirty = false;
    }
  } catch (error) {
    return finalize({ status: 'error', error: { code: 'internal_error', message: failureOf(error).message } });
  }
}
