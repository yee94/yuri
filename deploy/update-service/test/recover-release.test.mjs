import assert from 'node:assert/strict';
import { test } from 'vitest';
import { validateRecovery } from '../../../scripts/recover-release.mjs';

function makeJobs(overrides = {}) {
  const base = [
    { name: 'create-release', conclusion: 'success' },
    { name: 'build-desktop-native-macos (aarch64-apple-darwin)', conclusion: 'success' },
    { name: 'build-desktop-native-windows (x64)', conclusion: 'success' },
    { name: 'build-portable-linux (x64)', conclusion: 'success' },
    { name: 'build-portable-linux (arm64)', conclusion: 'success' },
    { name: 'publish-portable-linux', conclusion: 'success' },
    { name: 'Publish npm packages', conclusion: 'success' },
    { name: 'nsh-native-beta / upload', conclusion: 'success' },
    { name: 'nsh-native-beta / distribute', conclusion: 'success' },
    { name: 'nsh-native-beta / android', conclusion: 'failure' },
  ];
  return base.map(job => (job.name in overrides ? { ...job, ...overrides[job.name] } : job));
}

test('validateRecovery accepts NSH release jobs without legacy Capacitor mobile-release jobs', () => {
  const result = validateRecovery({
    repository: 'yee94/yuri',
    version: '0.4.0-beta.70',
    tagSha: 'abc123',
    release: { id: 42, tag_name: 'v0.4.0-beta.70', draft: true },
    run: {
      repository: { full_name: 'yee94/yuri' },
      path: '.github/workflows/release.yml',
      status: 'completed',
      conclusion: 'failure',
      event: 'push',
      head_sha: 'abc123',
      run_number: 1200,
    },
    jobs: makeJobs(),
  });
  assert.deepEqual(result, {
    source_sha: 'abc123',
    build_number: '1200',
    release_id: '42',
    nsh_android_required: 'true',
    nsh_android_pending: 'true',
    windows_desktop_pending: 'false',
    linux_pending: 'false',
  });
});

test('a draft with failed Linux packaging must rebuild both archives before publication', () => {
  const input = {
    repository: 'yee94/yuri', version: '0.4.0-beta.90', tagSha: 'abc123',
    release: { id: 42, tag_name: 'v0.4.0-beta.90', draft: true },
    run: { repository: { full_name: 'yee94/yuri' }, path: '.github/workflows/release.yml',
      status: 'completed', conclusion: 'failure', event: 'push', head_sha: 'abc123', run_number: 1200 },
    jobs: makeJobs({
      'build-portable-linux (x64)': { conclusion: 'failure' },
      'build-portable-linux (arm64)': { conclusion: 'failure' },
      'publish-portable-linux': { conclusion: 'skipped' },
      'nsh-native-beta / android': { conclusion: 'success' },
    }),
  };
  assert.equal(validateRecovery(input).linux_pending, 'true');
  assert.throws(() => validateRecovery({ ...input, jobs: input.jobs.filter(job => !job.name.includes('arm64')) }), /Linux/);
});

test('validateRecovery rejects incomplete required build jobs', () => {
  assert.throws(() => validateRecovery({
    repository: 'yee94/yuri',
    version: '0.4.0',
    tagSha: 'abc123',
    release: { id: 42, tag_name: 'v0.4.0', draft: true },
    run: {
      repository: { full_name: 'yee94/yuri' },
      path: '.github/workflows/release.yml',
      status: 'completed',
      conclusion: 'failure',
      event: 'push',
      head_sha: 'abc123',
      run_number: 1201,
    },
    jobs: makeJobs({ 'Publish npm packages': { conclusion: 'failure' } }),
  }), /Cannot reuse incomplete build or publication: Publish npm packages/);
});
