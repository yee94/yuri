import { beforeEach, expect, test, vi } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

import { checkGitHubStar, starGitHubRepository } from './github-star.mjs';

beforeEach(() => { execFile.mockReset(); });

test.each([
  [null, '', 'starred'],
  [new Error('exit 1'), 'gh: Not Found (HTTP 404)', 'cli'],
  [new Error('exit 4'), 'gh: To get started, run gh auth login', 'browser'],
  [new Error('ENOENT'), '', 'browser'],
])('checks Star status with a read-only, noninteractive request (%s, %s)', async (error, stderr, expected) => {
  execFile.mockImplementation((_file, _args, _options, callback) => callback(error, '', stderr));
  await expect(checkGitHubStar()).resolves.toBe(expected);
  expect(execFile).toHaveBeenCalledExactlyOnceWith(
    process.platform === 'win32' ? 'gh.exe' : 'gh',
    ['api', '--hostname', 'github.com', '--method', 'GET', 'user/starred/yee94/yuri', '--silent'],
    expect.objectContaining({ windowsHide: true, timeout: 8000, env: expect.objectContaining({ GH_PROMPT_DISABLED: '1' }) }),
    expect.any(Function),
  );
});

test('stars the fixed repository and falls back to its browser page if the CLI write fails', async () => {
  const open = vi.fn().mockResolvedValue(undefined);
  execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(null, '', ''));
  await expect(starGitHubRepository(true, open)).resolves.toBe('starred');
  expect(execFile.mock.calls[0][1]).toEqual([
    'api', '--hostname', 'github.com', '--method', 'PUT', 'user/starred/yee94/yuri', '--silent',
  ]);
  expect(open).not.toHaveBeenCalled();

  execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error('timeout'), '', ''));
  await expect(starGitHubRepository(true, open)).resolves.toBe('opened');
  await expect(starGitHubRepository(false, open)).resolves.toBe('opened');
  expect(execFile).toHaveBeenCalledTimes(2);
  expect(open.mock.calls).toEqual([['https://github.com/yee94/yuri'], ['https://github.com/yee94/yuri']]);
});
