import crypto from 'node:crypto';
import os from 'node:os';
import { guard } from 'radashi';
import { isRecord } from '../../core/values.ts';

export interface RawSessionV2Row {
  id: string;
  project_id: string | null;
  parent_id: string | null;
  directory: string | null;
  title: string | null;
  metadata: string | null;
  cost: number | null;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_reasoning: number | null;
  tokens_cache_read: number | null;
  tokens_cache_write: number | null;
  agent: string | null;
  model: string | null;
  time_created: number | null;
  time_updated: number | null;
  time_archived: number | null;
  time_idle: number | null;
  idle_outcome: string | null;
}

export function rawSessionV2ToBuiltinInfo(row: RawSessionV2Row): Record<string, unknown> {
  const directory = row.directory || os.homedir();
  const model = guard(() => JSON.parse(row.model ?? 'null') as unknown);
  const metadata = guard(() => JSON.parse(row.metadata ?? 'null') as unknown);
  const created = typeof row.time_created === 'number' ? row.time_created : Date.now();
  const updated = typeof row.time_updated === 'number' ? row.time_updated : created;
  return {
    id: row.id,
    ...(row.parent_id ? { parentID: row.parent_id } : {}),
    projectID:
      row.project_id || `prj_${crypto.createHash('sha256').update(directory).digest('hex').slice(0, 16)}`,
    ...(row.agent ? { agent: row.agent } : {}),
    ...(isRecord(model) && typeof model.providerID === 'string'
      ? {
          model: {
            providerID: model.providerID,
            id: typeof model.id === 'string' ? model.id : String(model.modelID ?? ''),
            ...(typeof model.variant === 'string' ? { variant: model.variant } : {}),
          },
        }
      : {}),
    cost: typeof row.cost === 'number' ? row.cost : 0,
    tokens: {
      input: row.tokens_input ?? 0,
      output: row.tokens_output ?? 0,
      reasoning: row.tokens_reasoning ?? 0,
      cache: {
        read: row.tokens_cache_read ?? 0,
        write: row.tokens_cache_write ?? 0,
      },
    },
    ...(row.idle_outcome === 'succeeded' || row.idle_outcome === 'failed' || row.idle_outcome === 'interrupted'
      ? { outcome: row.idle_outcome }
      : {}),
    time: {
      created,
      updated,
      ...(typeof row.time_idle === 'number' ? { idle: row.time_idle } : {}),
      ...(typeof row.time_archived === 'number' && row.time_archived > 0 ? { archived: row.time_archived } : {}),
    },
    ...(row.title ? { title: row.title } : {}),
    ...(isRecord(metadata) ? { metadata } : {}),
    location: { directory },
  };
}
