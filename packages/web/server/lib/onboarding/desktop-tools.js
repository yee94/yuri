import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const ONBOARDING_DESKTOP_TOOL_IDS = Object.freeze(['ego-lite', 'cue']);

const TOOL_COMMANDS = {
  'ego-lite': ['ego-browser'],
  cue: ['cue'],
};

const MACOS_APP_BUNDLES = {
  'ego-lite': [
    ['ego lite.app', 'Contents', 'MacOS', 'ego lite'],
    ['Ego Lite.app', 'Contents', 'MacOS', 'Ego Lite'],
    ['ego-lite.app', 'Contents', 'MacOS', 'ego-lite'],
  ],
  cue: [
    ['Cue.app', 'Contents', 'MacOS', 'Cue'],
  ],
};

// Pure filesystem probing only — never spawn child processes or execute binaries.
export async function detectOnboardingDesktopTools({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const safeEnv = env ?? {};
  const windows = platform === 'win32';
  const rawPath = safeEnv.PATH || (windows ? safeEnv.Path : '') || '';
  const searchDirs = [
    ...new Set([
      ...rawPath.split(windows ? ';' : ':').filter(Boolean),
      path.join(home, '.local', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.npm-global', 'bin'),
    ]),
  ];
  const extensions = windows ? ['', '.exe', '.cmd', '.bat', '.com'] : [''];

  const entries = await Promise.all(
    ONBOARDING_DESKTOP_TOOL_IDS.map(async (toolId) => {
      const commands = TOOL_COMMANDS[toolId] ?? [];
      const candidates = searchDirs.flatMap((directory) =>
        commands.flatMap((command) =>
          extensions.map((extension) => path.join(directory, `${command}${extension}`)),
        ),
      );

      if (platform === 'darwin') {
        const appRoots = ['/Applications', path.join(home, 'Applications')];
        for (const root of appRoots) {
          for (const segments of MACOS_APP_BUNDLES[toolId] ?? []) {
            candidates.push(path.join(root, ...segments));
          }
        }
      }

      if (windows && toolId === 'ego-lite' && safeEnv.LOCALAPPDATA) {
        candidates.push(path.join(safeEnv.LOCALAPPDATA, 'Programs', 'ego-lite', 'ego-browser.exe'));
      }

      let unknown = false;
      for (const candidate of candidates) {
        try {
          if (!(await fs.stat(candidate)).isFile()) continue;
          await fs.access(candidate, windows ? constants.F_OK : constants.X_OK);
          return [toolId, 'installed'];
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) unknown = true;
        }
      }

      return [toolId, unknown ? 'unknown' : 'missing'];
    }),
  );

  return Object.fromEntries(entries);
}
