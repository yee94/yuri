import { record, text, type Row } from './model';
import { diagnoseJsoncObject } from './settings-collection-jsonc';
export { diagnoseJsoncObject };
import { readSettingsCollection, settingsObject, settingsRows, type SettingsRequest } from './settings-protocol';

export type YuriGlobalConfigDoc = {
  fileName: string;
  content: string;
};

export type OpencodeGlobalConfigDoc = YuriGlobalConfigDoc;

export type OpencodeMcpRow = {
  name: string;
  type: string;
  enabled: boolean;
  status: string;
};

const YURI_GLOBAL_CONFIG_ENDPOINT = '/api/config/global/yuri';
const DEFAULT_YURI_GLOBAL_CONFIG_FILE_NAME = 'yuri.jsonc';
const DEFAULT_YURI_GLOBAL_CONFIG_CONTENT = '{\n}\n';

export function validateYuriGlobalJsonc(raw: string): boolean {
  return diagnoseJsoncObject(raw) === null;
}

export const validateOpencodeGlobalJsonc = validateYuriGlobalJsonc;

export async function readYuriGlobalConfig(request: SettingsRequest): Promise<YuriGlobalConfigDoc> {
  const data = settingsObject(await request(YURI_GLOBAL_CONFIG_ENDPOINT));
  return {
    fileName: text(data.fileName) || DEFAULT_YURI_GLOBAL_CONFIG_FILE_NAME,
    content: typeof data.content === 'string' ? data.content : DEFAULT_YURI_GLOBAL_CONFIG_CONTENT,
  };
}

export async function saveYuriGlobalConfig(request: SettingsRequest, content: string): Promise<YuriGlobalConfigDoc> {
  if (!validateYuriGlobalJsonc(content)) {
    throw new Error('INVALID_JSONC');
  }
  const data = settingsObject(await request(YURI_GLOBAL_CONFIG_ENDPOINT, 'PUT', { content }));
  return {
    fileName: text(data.fileName) || DEFAULT_YURI_GLOBAL_CONFIG_FILE_NAME,
    content: typeof data.content === 'string' ? data.content : content,
  };
}

export const readOpencodeGlobalConfig = readYuriGlobalConfig;
export const saveOpencodeGlobalConfig = saveYuriGlobalConfig;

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
