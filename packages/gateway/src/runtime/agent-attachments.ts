import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../core/values.ts';

const formats: Record<string, string> = { jpg: 'jpeg', jpeg: 'jpeg', png: 'png', webp: 'webp', gif: 'gif' };

export async function turnAttachment(file: Record<string, unknown>, dataDir: string) {
  const source = isRecord(file.source) ? file.source.uri : undefined;
  const uri = [file.uri, file.url, source].find((v): v is string => typeof v === 'string' && Boolean(v));
  const inline = uri?.match(/^data:([^;,]+);base64,([A-Za-z0-9+/]+=*)$/i);
  const stored = !file.data && uri && !inline ? await uploadedImage(uri, dataDir) : undefined;
  const data = typeof file.data === 'string' && file.data || inline?.[2] || stored?.data;
  const mime = stored?.mime ?? inline?.[1] ?? String(file.mime ?? '');
  return { mime, data, uri };
}

/** Only resolve the content-addressed files produced by the Host's prompt attachment upload. */
export async function uploadedImage(uri: string, dataDir: string) {
  if (!uri.startsWith('file:') && !path.isAbsolute(uri)) return;
  const file = uri.startsWith('file:') ? fileURLToPath(uri) : path.resolve(uri);
  const match = /^([a-f0-9]{64})\.(jpg|jpeg|png|webp|gif)$/i.exec(path.basename(file));
  if (!match) return;
  const roots = [path.resolve(dataDir, 'prompt-attachments'), path.resolve(os.tmpdir(), 'yuri-prompt-attachments')];
  const root = roots.find(dir => dir === path.dirname(file));
  if (!root) return;
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 28_000_000 || (await fs.lstat(root)).isSymbolicLink()) throw new Error('Invalid uploaded image');
  const bytes = await fs.readFile(file);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== match[1]) throw new Error('Image digest mismatch');
  return { mime: `image/${formats[match[2]!.toLowerCase()]}`, data: bytes.toString('base64') };
}
