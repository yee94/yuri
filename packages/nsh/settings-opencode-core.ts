import { record, text, type Row } from './model';
import { readSettingsCollection, settingsObject, settingsRows, type SettingsRequest } from './settings-protocol';

export type OpencodeGlobalConfigDoc = {
  fileName: string;
  content: string;
};

export type OpencodeMcpRow = {
  name: string;
  type: string;
  enabled: boolean;
  status: string;
};

/**
 * Strip JSONC comments and trailing commas outside string literals, then verify
 * the root value is a plain JSON object (matching Gateway PUT /api/config/global/:target).
 */
export function validateOpencodeGlobalJsonc(raw: string): boolean {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      if (i >= raw.length) return false;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  // Remove trailing commas before } or ] outside strings.
  let clean = '';
  inString = false;
  escaped = false;
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx]!;
    if (inString) {
      clean += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ',') {
      let look = idx + 1;
      while (look < out.length && /\s/.test(out[look]!)) look += 1;
      if (out[look] === '}' || out[look] === ']') continue;
    }
    clean += ch;
  }

  try {
    const parsed: unknown = JSON.parse(clean);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

export async function readOpencodeGlobalConfig(request: SettingsRequest): Promise<OpencodeGlobalConfigDoc> {
  const data = settingsObject(await request('/api/config/global/opencode'));
  return {
    fileName: text(data.fileName) || 'opencode.json',
    content: typeof data.content === 'string' ? data.content : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n',
  };
}

export async function saveOpencodeGlobalConfig(request: SettingsRequest, content: string): Promise<OpencodeGlobalConfigDoc> {
  if (!validateOpencodeGlobalJsonc(content)) {
    throw new Error('INVALID_JSONC');
  }
  const data = settingsObject(await request('/api/config/global/opencode', 'PUT', { content }));
  return {
    fileName: text(data.fileName) || 'opencode.json',
    content: typeof data.content === 'string' ? data.content : content,
  };
}

export async function readOpencodeMcpRows(request: SettingsRequest, directory?: string): Promise<OpencodeMcpRow[]> {
  const location = directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
  const [configuredRes, runtimeRes] = await Promise.allSettled([
    readSettingsCollection(request, 'mcp', directory),
    request(`/api/mcp${location}`).then(res => settingsRows(settingsObject(res).data)),
  ]);
  const configured = configuredRes.status === 'fulfilled' ? configuredRes.value : [];
  const runtime = runtimeRes.status === 'fulfilled' ? runtimeRes.value : [];
  const statusMap = new Map<string, string>();
  for (const row of runtime) {
    const name = text(row.name);
    if (!name) continue;
    statusMap.set(name, text(record(row.status).status) || text(row.status));
  }
  const seen = new Set<string>();
  const merged: OpencodeMcpRow[] = [];
  for (const row of configured) {
    const name = text(row.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    merged.push({
      name,
      type: text(row.type) || 'local',
      enabled: row.enabled !== false,
      status: statusMap.get(name) || '',
    });
  }
  for (const row of runtime) {
    const name = text(row.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    merged.push({
      name,
      type: text(row.type) || 'local',
      enabled: true,
      status: statusMap.get(name) || '',
    });
  }
  return merged;
}
