import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { uploadedImage } from './agent-attachments.ts';

it('accepts verified Host uploads and never follows unrelated paths, network URLs or replaced content', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-files-'));
  try {
    const root = path.join(dir, 'prompt-attachments');
    await fs.mkdir(root);
    const bytes = Buffer.from('image fixture');
    const name = `${crypto.createHash('sha256').update(bytes).digest('hex')}.png`;
    const file = path.join(root, name);
    await fs.writeFile(file, bytes);
    expect(await uploadedImage(pathToFileURL(file).href, dir)).toEqual({ mime: 'image/png', data: bytes.toString('base64') });
    expect(await uploadedImage(`https://example.invalid/${name}`, dir)).toBeUndefined();
    expect(await uploadedImage(path.join(dir, name), dir)).toBeUndefined();
    await fs.writeFile(file, 'other');
    await expect(uploadedImage(file, dir)).rejects.toThrow('digest');
    if (process.platform !== 'win32') {
      await fs.rename(file, path.join(dir, name));
      await fs.symlink(path.join(dir, name), file);
      await expect(uploadedImage(file, dir)).rejects.toThrow('Invalid');
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
