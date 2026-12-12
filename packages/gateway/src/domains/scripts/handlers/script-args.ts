import { AssignError, parseExecutionTarget, type ExecutionTarget } from '../../assistants/assign.ts';
import { ScriptCallError, type JsonObject, type JsonValue } from '../contract.ts';

export type { ExecutionTarget };

export const invalid = (message: string): ScriptCallError => new ScriptCallError('validation_error', message);

export const isPlainObject = (value: unknown): value is JsonObject =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * `undefined` means the local Hub. Anything else, including `null`, must be a complete
 * target; a malformed target never falls back to local execution.
 */
export function parseTarget(value: unknown): ExecutionTarget | undefined {
  try {
    return parseExecutionTarget(value);
  } catch (error) {
    if (error instanceof AssignError) throw new ScriptCallError(error.code, error.message);
    throw error;
  }
}

/** Maps errors thrown by wired services onto `ScriptCallError`, keeping existing codes. */
export function asScriptError(error: unknown, fallbackCode = 'upstream_error'): ScriptCallError {
  if (error instanceof ScriptCallError) return error;
  const record = (error && typeof error === 'object' ? error : {}) as { code?: unknown; message?: unknown };
  const code = typeof record.code === 'string' && /^[a-z][a-z0-9_]*$/.test(record.code) ? record.code : fallbackCode;
  const message = typeof record.message === 'string' && record.message.trim() ? record.message.trim() : code;
  return new ScriptCallError(code, message);
}

export async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
    throw asScriptError(error);
  }
}

export function requireArgCount(args: ReadonlyArray<JsonValue>, min: number, max: number, usage: string): void {
  if (args.length < min || args.length > max) throw invalid(`Expected ${usage}.`);
}

/** Optional trailing options object. Unknown keys are rejected so typos such as `traget` cannot drop a target. */
export function optionsArg(
  value: JsonValue | undefined,
  allowed: ReadonlyArray<string>,
  label: string,
): JsonObject {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw invalid(`${label} options must be an object.`);
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw invalid(`${label} does not accept: ${extra.join(', ')}.`);
  return value;
}

export function requireString(value: unknown, field: string, max = 4096): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${field} must be a non-empty string.`);
  if (value.length > max) throw invalid(`${field} exceeds ${max} characters.`);
  return value.trim();
}

/** Identifiers and paths: single line, no control characters. */
export function requireToken(value: unknown, field: string, max = 4096): string {
  const text = requireString(value, field, max);
  if (/[\x00-\x1f]/.test(text)) throw invalid(`${field} contains control characters.`);
  return text;
}

export function optionalToken(value: unknown, field: string, max = 4096): string | undefined {
  if (value === undefined) return undefined;
  return requireToken(value, field, max);
}

export function optionalString(value: unknown, field: string, max = 4096): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, field, max);
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw invalid(`${field} must be a boolean.`);
  return value;
}

export function optionalInteger(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${field} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

/**
 * Maps `project` (registered project ID) or `directory` to an authoritative directory on the
 * selected machine. Implementations must reject directories outside registered projects and
 * assistant workspaces, and throw `project_not_found` for unknown project IDs.
 */
export type ResolveDirectory = (input: {
  readonly project?: string;
  readonly directory?: string;
  readonly target?: ExecutionTarget;
  readonly signal: AbortSignal;
}) => Promise<string>;

/** `project` and `directory` are mutually exclusive; `required` demands one of them. */
export async function resolveScopeDirectory(
  resolve: ResolveDirectory,
  options: JsonObject,
  target: ExecutionTarget | undefined,
  signal: AbortSignal,
  required: boolean,
): Promise<string | undefined> {
  const project = optionalToken(options.project, 'project', 256);
  const directory = optionalToken(options.directory, 'directory');
  if (project && directory) throw invalid('Pass either project or directory, not both.');
  if (!project && !directory) {
    if (required) throw invalid('project or directory is required.');
    return undefined;
  }
  return guarded(() => resolve({ ...(project ? { project } : {}), ...(directory ? { directory } : {}), ...withTarget(target), signal }));
}

export const withTarget = (target: ExecutionTarget | undefined): { target?: ExecutionTarget } =>
  target ? { target } : {};
