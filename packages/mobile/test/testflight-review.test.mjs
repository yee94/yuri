import { afterEach, expect, test } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function runReview({ alreadySubmitted = false, rejectReview = false, submissionLimit = false, publicLink = true, version = '0.1.0', distribution = 'external', missingLink = false, conflict = false, groupBuilds = [{ id: 'current' }], detailFailure = false, nextPage = false, bundleId = 'com.example.app.nsh', externalGroupId = 'group' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'testflight-review-'));
  roots.push(root);
  const keyPath = path.join(root, 'key.p8');
  writeFileSync(keyPath, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const script = new URL('../../../scripts/publish-testflight-external-build.mjs', import.meta.url).href;
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    const calls = [];
    const removed = [];
    globalThis.fetch = async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      calls.push([init.method ?? 'GET', pathname]);
      let status = 200;
      let body;
      if (pathname === '/v1/apps') body = { data: [
        { id: 'native', attributes: { bundleId: 'com.example.app.nsh' } },
        { id: 'app', attributes: { bundleId: 'com.example.app' } },
      ] };
      else if (pathname === '/v1/apps/native/betaGroups') body = { data: [
        { id: 'native-internal', attributes: { isInternalGroup: true } },
        { id: 'group', attributes: { isInternalGroup: false } },
      ] };
      else if (pathname === '/v1/apps/app/betaGroups') body = { data: [
        { id: 'yuriai-internal', attributes: { isInternalGroup: true } },
        { id: 'yuriai-external', attributes: { isInternalGroup: false } },
      ] };
      else if (pathname === '/v1/builds') {
        const expectedApp = ${JSON.stringify(bundleId)}.endsWith('.nsh') ? 'native' : 'app';
        if (searchParams.get('filter[app]') !== expectedApp) throw new Error('Wrong app selected');
        body = { data: [
          { id: 'other-train', attributes: { processingState: 'VALID' } },
          { id: 'current', attributes: { processingState: 'VALID' } },
        ] };
      }
      else if (pathname.endsWith('/preReleaseVersion')) body = { data: { attributes: { version: pathname.includes('other-train') ? '0.0.9' : '0.1.0' } } };
      else if (pathname.endsWith('/relationships/builds')) {
        if (!init.method) body = { data: ${missingLink ? '[]' : "[{ id: 'current' }]"} };
        else if (init.method === 'DELETE') {
          removed.push(...JSON.parse(init.body).data.map(build => build.id));
          status = 204;
        } else {
          if (JSON.parse(init.body).data[0].id !== 'current') throw new Error('Wrong marketing version selected');
          status = ${conflict ? 409 : 204};
        }
      }
      else if (pathname.endsWith('/builds')) body = { data: ${JSON.stringify(groupBuilds)}, links: { next: ${nextPage ? "'/v1/betaGroups/group/builds?cursor=next'" : 'null'} } };
      else if (pathname.endsWith('/buildBetaDetail')) {
        status = ${detailFailure ? 503 : 200};
        const build = ${JSON.stringify(groupBuilds)}.find(build => pathname === '/v1/builds/' + build.id + '/buildBetaDetail');
        body = { data: { attributes: { externalBuildState: build?.state } } };
      }
      else if (pathname.endsWith('/betaAppReviewSubmission')) {
        status = ${alreadySubmitted ? 200 : 404};
        body = ${alreadySubmitted ? "{ data: { id: 'existing-review' } }" : '{}'};
      }
      else if (pathname === '/v1/betaAppReviewSubmissions') {
        status = ${rejectReview || submissionLimit ? 422 : 201};
        body = ${submissionLimit ? "{ errors: [{ detail: 'Submission limit has been reached' }] }" : rejectReview ? "{ errors: [{ detail: 'Beta App Description is required' }] }" : "{ data: { id: 'new-review' } }"};
      }
      else if (pathname === '/v1/betaGroups/group') body = { data: { attributes: { publicLink: ${publicLink ? "'https://testflight.apple.com/join/example'" : 'null'} } } };
      else throw new Error('Unexpected request: ' + url);
      return new Response(status === 204 ? null : JSON.stringify(body), { status });
    };
    process.on('exit', () => { console.log(JSON.stringify(calls)); console.log('Removed IDs: ' + JSON.stringify(removed)); });
    await import(${JSON.stringify(script)});
  `], {
    encoding: 'utf8',
    env: { ...process.env, APP_STORE_CONNECT_KEY_ID: 'test', APP_STORE_CONNECT_ISSUER_ID: 'test', APP_STORE_CONNECT_PRIVATE_KEY_PATH: keyPath,
      TESTFLIGHT_BUNDLE_ID: bundleId, TESTFLIGHT_BUILD_NUMBER: '5', TESTFLIGHT_VERSION: version,
      TESTFLIGHT_DISTRIBUTION: distribution, TESTFLIGHT_INTERNAL_BETA_GROUP_ID: '',
      TESTFLIGHT_EXTERNAL_BETA_GROUP_ID: externalGroupId, GITHUB_STEP_SUMMARY: '' },
  });
}

test('submits the existing build from the exact marketing version', () => {
  const result = runReview();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('build 5: submitted');
  expect(result.stdout).toContain('["POST","/v1/betaAppReviewSubmissions"]');
});

test('retrying an already-submitted build does not submit or upload it again', () => {
  const result = runReview({ alreadySubmitted: true });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('already-submitted');
  expect(result.stdout).not.toContain('["POST","/v1/betaAppReviewSubmissions"]');
});

test('missing review metadata stays a visible failure in the independent workflow', () => {
  const result = runReview({ rejectReview: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Beta App Description is required');
});

test('prereleases cannot enter the external review workflow', () => {
  const result = runReview({ version: '0.1.1-beta.1' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('stable marketing version');
});

test('an email-only group does not turn successful review submission into failure', () => {
  const result = runReview({ alreadySubmitted: true, publicLink: false });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('already-submitted');
  expect(result.stdout).toContain('Public TestFlight link: not enabled');
});

test('native beta distributes the exact marketing build internally without external review', () => {
  const result = runReview({ distribution: 'internal', version: '0.1.0-beta.2' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Internal TestFlight build 0.1.0 (5): verified');
  expect(result.stdout).not.toContain('/v1/betaAppReviewSubmissions');
  expect(result.stdout).not.toContain('/v1/betaGroups/group');
});

test('stable builds distribute internally and externally', () => {
  const result = runReview({ distribution: 'both' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Internal TestFlight build 0.1.0 (5): verified');
  expect(result.stdout).toContain('["POST","/v1/betaAppReviewSubmissions"]');
});

test('stable YuriAI builds only associate the YuriAI internal group', () => {
  const result = runReview({ bundleId: 'com.example.app', distribution: 'internal' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('["POST","/v1/betaGroups/yuriai-internal/relationships/builds"]');
  expect(result.stdout).not.toContain('yuriai-external');
  expect(result.stdout).not.toContain('/v1/betaAppReviewSubmissions');
});

test('external review rejects groups from another app and internal groups', () => {
  for (const externalGroupId of ['yuriai-external', 'native-internal']) {
    const result = runReview({ externalGroupId });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not belong to com.example.app.nsh or is not external');
    expect(result.stdout).not.toContain('["POST",');
  }
});

test('external review waits for a verified group association before submitting', () => {
  const result = runReview({ conflict: true, missingLink: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('external group does not contain the uploaded build');
  expect(result.stdout).not.toContain('/v1/betaAppReviewSubmissions');
});

test('a conflict is only successful if the internal association exists', () => {
  expect(runReview({ distribution: 'internal', conflict: true }).status).toBe(0);
  const result = runReview({ distribution: 'internal', conflict: true, missingLink: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('does not contain the uploaded build');
});

const rollingBuilds = [
  ['current', 'WAITING_FOR_BETA_REVIEW'],
  ['pending-newer', 'WAITING_FOR_BETA_REVIEW'],
  ['pending-new', 'WAITING_FOR_BETA_REVIEW'],
  ['pending-old', 'WAITING_FOR_BETA_REVIEW'],
  ['approved', 'BETA_APPROVED'],
  ['testing', 'TESTING'],
  ['approved-older', 'BETA_APPROVED'],
  ['testing-older', 'TESTING'],
  ['in-review', 'IN_BETA_REVIEW'],
  ['unknown', undefined],
].map(([id, state], index) => ({ id, state, attributes: { uploadedDate: new Date(Date.UTC(2026, 0, 20 - index)).toISOString() } }));

test('rapid releases roll only waiting builds, never approved, testing, in-review or unknown builds', () => {
  const result = runReview({ groupBuilds: rollingBuilds });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Removed IDs: ["pending-old"]');
});

test('unavailable beta state preserves all group builds without blocking submission', () => {
  const result = runReview({ groupBuilds: rollingBuilds, detailFailure: true });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('build 5: submitted');
  expect(result.stdout).toContain('Removed IDs: []');
});

test('an incomplete group listing does not remove builds', () => {
  const result = runReview({ groupBuilds: rollingBuilds, nextPage: true });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Removed IDs: []');
});

test('failed or deferred submission never triggers cleanup', () => {
  const failed = runReview({ groupBuilds: rollingBuilds, rejectReview: true });
  expect(failed.status).toBe(1);
  expect(failed.stdout).toContain('Removed IDs: []');
  const deferred = runReview({ groupBuilds: rollingBuilds, submissionLimit: true });
  expect(deferred.status, deferred.stderr).toBe(0);
  expect(deferred.stdout).toContain('deferred-submission-limit');
  expect(deferred.stdout).toContain('Removed IDs: []');
});

test('retention uses upload order and always protects the current build on retry', () => {
  const builds = rollingBuilds.map(build => build.id === 'current'
    ? { ...build, attributes: { uploadedDate: '2025-01-01T00:00:00Z' } }
    : build).reverse();
  const result = runReview({ groupBuilds: builds, alreadySubmitted: true });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Removed IDs: []');
});

test('builds without a valid upload date are not cleanup candidates', () => {
  const builds = rollingBuilds.map(build => build.id === 'pending-old'
    ? { ...build, attributes: { uploadedDate: 'unknown' } }
    : build);
  const result = runReview({ groupBuilds: builds });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Removed IDs: []');
});
