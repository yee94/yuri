import { execFile } from 'node:child_process';
import { homedir } from 'node:os';

const REPOSITORY = 'yee94/yuri';

function runStarRequest(method) {
  return new Promise((resolve) => {
    execFile(process.platform === 'win32' ? 'gh.exe' : 'gh', [
      'api', '--hostname', 'github.com', '--method', method,
      `user/starred/${REPOSITORY}`, '--silent',
    ], {
      cwd: homedir(),
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '', GH_FORCE_TTY: '', NO_COLOR: '1' },
      timeout: 8000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }, (error, _stdout, stderr) => {
      if (!error) return resolve('ok');
      resolve(/\(HTTP 404\)/.test(stderr) ? 'not-starred' : 'unavailable');
    });
  });
}

export async function checkGitHubStar() {
  const result = await runStarRequest('GET');
  if (result === 'ok') return 'starred';
  return result === 'not-starred' ? 'cli' : 'browser';
}

export async function starGitHubRepository(useCli, openExternal) {
  if (useCli && await runStarRequest('PUT') === 'ok') return 'starred';
  await openExternal(`https://github.com/${REPOSITORY}`);
  return 'opened';
}
