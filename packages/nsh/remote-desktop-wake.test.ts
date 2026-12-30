import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

function runMacProbe(source: string) {
  const directory = mkdtempSync(path.join(tmpdir(), 'nsh-remote-desktop-'));
  const probe = path.join(directory, 'probe');
  try {
    const frameworks = ['AVFoundation', 'AppKit', 'ApplicationServices', 'CoreGraphics', 'CoreImage', 'CoreMedia', 'CoreVideo', 'IOKit', 'ImageIO', 'QuartzCore', 'ScreenCaptureKit', 'VideoToolbox'];
    execFileSync('clang', ['-std=gnu23', '-fobjc-arc', '-mmacosx-version-min=12.3', ...frameworks.flatMap(name => ['-framework', name]),
      fileURLToPath(new URL(`./tests/remote-desktop/${source}`, import.meta.url)), '-o', probe]);
    execFileSync(probe);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test.skipIf(process.platform !== 'darwin')('macOS wakes before capture and on sleep during control, without injecting a wake click', () => {
  runMacProbe('display-wake.m');
}, 30_000);

test.skipIf(process.platform !== 'darwin')('macOS privacy curtain preserves local exit controls and follows Reduce Motion', () => {
  runMacProbe('privacy-curtain.m');
}, 30_000);

test.skipIf(process.platform !== 'darwin')('macOS remote desktop round trips text, PNG and TIFF on an isolated pasteboard', () => {
  runMacProbe('clipboard.m');
}, 30_000);

test.skipIf(process.platform !== 'darwin')('macOS remote desktop locks screen before closing curtain on disconnect and adapts bitrate', () => {
  runMacProbe('lock-on-disconnect.m');
}, 30_000);
