import { isRecord } from '../core/values.ts';

export const acpPresets = {
  gemini: { name: 'Gemini CLI', command: 'gemini', args: ['--experimental-acp'] },
  commandcode: { name: 'Command Code', command: 'commandcode', args: ['acp'] },
  cursor: { name: 'Cursor CLI', command: 'cursor-agent', args: ['acp'] },
  dsh: { name: 'DeepSeek Harness', command: 'dsh', args: ['--profile', 'acp'] },
} as const;

// Host launch configuration only. Session bodies and remote clients never supply executable paths.
export function configuredTerminals(raw?: string) {
  const result = new Map<`acp-${string}`, { name: string; command: string; args: string[] }>();
  if (!raw) return result;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return result; }
  if (!Array.isArray(value)) return result;
  for (const row of value) {
    if (!isRecord(row) || typeof row.id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(row.id) ||
      typeof row.name !== 'string' || !row.name.trim() || typeof row.command !== 'string' || !row.command.trim() ||
      (row.args !== undefined && (!Array.isArray(row.args) || !row.args.every(arg => typeof arg === 'string')))) continue;
    result.set(`acp-${row.id}`, { name: row.name.trim(), command: row.command, args: row.args ?? [] });
  }
  return result;
}
export const customTerminals = configuredTerminals(process.env.YURI_ACP_ENGINES);
export const externalTerminals = new Map<string, { name: string; command: string; args: readonly string[] }>([
  ...Object.entries(acpPresets), ...customTerminals,
]);
export const engines = ['claude-code', 'codex', 'pi', 'omp', 'amp', 'devin', 'antigravity', 'grok', 'gemini', 'commandcode', 'cursor', 'dsh', ...customTerminals.keys()] as const;
export type Engine = typeof engines[number];
/** A driver may signal this only before submitting a new prompt to the engine. */
export class ResumeUnavailable extends Error {
  constructor() { super('Native session is unavailable'); }
}
export const isEngine = (value: string): value is Engine => engines.some(engine => engine === value);
export const engineProvider = (engine: Engine) => `yuri-cli-${engine}`;
export function isEngineModel(model: unknown): boolean {
  return isRecord(model) && typeof model.providerID === 'string' && model.providerID.startsWith('yuri-cli-');
}
export function modelEngine(model?: { providerID?: string } | null): Engine | undefined {
  return engines.find(engine => engineProvider(engine) === model?.providerID);
}
export interface AgentTurn {
  extensions?: import('../plugins/agent-contract.ts').AgentExtensions;
  directory: string;
  prompt: string;
  images: readonly { mime: string; data: string }[];
  model?: string;
  agent?: string;
  resume?: string;
  signal: AbortSignal;
  onText: (delta: string) => void;
  onImage?: (mime: string, data: string) => void;
  onTool: (id: string, name: string, state: 'running' | 'completed' | 'error', detail: string) => void;
  approve: (id: string, description: string) => Promise<boolean>;
}
export type RunTurn = (turn: AgentTurn) => Promise<{ resume?: string }>;
