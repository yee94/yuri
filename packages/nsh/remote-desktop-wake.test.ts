import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

test.skipIf(process.platform !== 'darwin')('macOS wakes before capture and on sleep during control, without injecting a wake click', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nsh-display-wake-'));
  const probe = path.join(directory, 'probe');
  try {
    const frameworks = ['AVFoundation', 'AppKit', 'ApplicationServices', 'CoreGraphics', 'CoreImage', 'CoreMedia', 'CoreVideo', 'IOKit', 'ImageIO', 'QuartzCore', 'ScreenCaptureKit', 'VideoToolbox'];
    execFileSync('clang', ['-fobjc-arc', '-mmacosx-version-min=12.3', ...frameworks.flatMap(name => ['-framework', name]),
      fileURLToPath(new URL('./tests/remote-desktop/display-wake.m', import.meta.url)), '-o', probe]);
    execFileSync(probe);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 30_000);
