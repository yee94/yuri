import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ONBOARDING_DESKTOP_TOOL_IDS,
  detectOnboardingDesktopTools,
} from './desktop-tools.js';

let home;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-onboarding-tools-test-'));
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

test('exports stable desktop tool IDs', () => {
  expect(ONBOARDING_DESKTOP_TOOL_IDS).toEqual(['ego-lite', 'cue']);
});

test('detects installed binary in PATH and reports missing tool as missing without executing binaries', async () => {
  const bin = path.join(home, 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'ego-browser'), 'this fixture must never execute', { mode: 0o700 });
  // A directory named cue is not an executable file.
  await fs.mkdir(path.join(bin, 'cue'), { recursive: true });

  const result = await detectOnboardingDesktopTools({
    home,
    env: { PATH: bin },
    platform: 'linux',
  });

  expect(result).toEqual({
    'ego-lite': 'installed',
    cue: 'missing',
  });
});

test('detects executable symlinks in user-local bin dirs and maps permission errors to unknown', async () => {
  const localBin = path.join(home, '.local', 'bin');
  await fs.mkdir(localBin, { recursive: true });

  const realCue = path.join(home, 'cue-real');
  await fs.writeFile(realCue, 'fixture', { mode: 0o700 });
  await fs.symlink(realCue, path.join(localBin, 'cue'));

  // Non-executable file fails fs.access(..., X_OK) with EACCES -> 'unknown', never 'missing'.
  await fs.writeFile(path.join(localBin, 'ego-browser'), 'not executable', { mode: 0o600 });

  const result = await detectOnboardingDesktopTools({
    home,
    env: { PATH: '' },
    platform: 'linux',
  });

  expect(result).toEqual({
    'ego-lite': 'unknown',
    cue: 'installed',
  });
});

test('detects macOS .app bundles in user Applications directory', async () => {
  const egoMacOsDir = path.join(home, 'Applications', 'Ego Lite.app', 'Contents', 'MacOS');
  const cueMacOsDir = path.join(home, 'Applications', 'Cue.app', 'Contents', 'MacOS');
  await fs.mkdir(egoMacOsDir, { recursive: true });
  await fs.mkdir(cueMacOsDir, { recursive: true });
  await fs.writeFile(path.join(egoMacOsDir, 'Ego Lite'), 'fixture', { mode: 0o700 });
  await fs.writeFile(path.join(cueMacOsDir, 'Cue'), 'fixture', { mode: 0o700 });

  const result = await detectOnboardingDesktopTools({
    home,
    env: { PATH: '' },
    platform: 'darwin',
  });

  expect(result).toEqual({
    'ego-lite': 'installed',
    cue: 'installed',
  });
});

test('detects ego-lite macOS bundle variants (ego lite.app and ego-lite.app)', async () => {
  const variantDir = path.join(home, 'Applications', 'ego-lite.app', 'Contents', 'MacOS');
  await fs.mkdir(variantDir, { recursive: true });
  await fs.writeFile(path.join(variantDir, 'ego-lite'), 'fixture', { mode: 0o700 });

  const result = await detectOnboardingDesktopTools({
    home,
    env: { PATH: '' },
    platform: 'darwin',
  });

  expect(result['ego-lite']).toBe('installed');
});

test('detects Windows LOCALAPPDATA install path and .exe executables on win32', async () => {
  const localAppData = path.join(home, 'AppData', 'Local');
  const egoDir = path.join(localAppData, 'Programs', 'ego-lite');
  const winBin = path.join(home, 'win-bin');
  await fs.mkdir(egoDir, { recursive: true });
  await fs.mkdir(winBin, { recursive: true });
  await fs.writeFile(path.join(egoDir, 'ego-browser.exe'), 'fixture', { mode: 0o600 });
  await fs.writeFile(path.join(winBin, 'cue.cmd'), 'fixture', { mode: 0o600 });

  const result = await detectOnboardingDesktopTools({
    home,
    env: { PATH: winBin, LOCALAPPDATA: localAppData },
    platform: 'win32',
  });

  expect(result).toEqual({
    'ego-lite': 'installed',
    cue: 'installed',
  });
});
