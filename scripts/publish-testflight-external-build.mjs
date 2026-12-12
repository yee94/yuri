import { createPrivateKey, sign } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const ASC_API_URL = 'https://api.appstoreconnect.apple.com';
const BUILD_PROCESSING_TIMEOUT_MS = 60 * 60 * 1000;
const BUILD_PROCESSING_POLL_MS = 30 * 1000;
// App Store Connect can report a build as VALID well before beta group
// relationships accept it; observed delays have exceeded 20 minutes.
const BUILD_ASSOCIATION_RETRY_LIMIT = 40;
const EXTERNAL_GROUP_RECENT_BUILD_RETENTION = 3;

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

const keyId = requireEnv('APP_STORE_CONNECT_KEY_ID');
const issuerId = requireEnv('APP_STORE_CONNECT_ISSUER_ID');
const privateKeyPath = requireEnv('APP_STORE_CONNECT_PRIVATE_KEY_PATH');
const distribution = process.env.TESTFLIGHT_DISTRIBUTION || 'external';
if (!['internal', 'external', 'both'].includes(distribution)) throw new Error('Invalid TestFlight distribution.');
const publishExternal = distribution !== 'internal';
let betaGroupId = process.env.TESTFLIGHT_EXTERNAL_BETA_GROUP_ID?.trim();
const bundleId = requireEnv('TESTFLIGHT_BUNDLE_ID');
const buildNumber = requireEnv('TESTFLIGHT_BUILD_NUMBER');
const releaseVersion = requireEnv('TESTFLIGHT_VERSION');
const marketingVersion = publishExternal ? releaseVersion : releaseVersion.split('-')[0];

if (!/^\d+\.\d+\.\d+$/.test(marketingVersion)) {
  throw new Error('External TestFlight review requires a stable marketing version.');
}

if (!existsSync(privateKeyPath)) {
  throw new Error(`App Store Connect private key was not found at ${privateKeyPath}.`);
}

const privateKey = createPrivateKey(readFileSync(privateKeyPath));

function createToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ iss: issuerId, iat: now, exp: now + 20 * 60, aud: 'appstoreconnect-v1' }),
  ).toString('base64url');
  const input = `${header}.${payload}`;
  const signature = sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${input}.${signature}`;
}

async function api(path, init = {}) {
  const response = await fetch(`${ASC_API_URL}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${createToken()}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { response, body };
}

function assertSuccess(result, operation, acceptedStatuses = []) {
  if (result.response.ok || acceptedStatuses.includes(result.response.status)) return result.body;
  const detail = Array.isArray(result.body?.errors)
    ? result.body.errors.map((error) => error.detail || error.title).join('; ')
    : JSON.stringify(result.body);
  throw new Error(`${operation} failed (${result.response.status}): ${detail}`);
}

function query(params) {
  return new URLSearchParams(params).toString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getApp() {
  const apps = [];
  let page = `/v1/apps?${query({ 'filter[bundleId]': bundleId, 'fields[apps]': 'bundleId', limit: '200' })}`;
  while (page) {
    const result = assertSuccess(await api(page), 'Find App Store Connect app');
    apps.push(...(result?.data ?? []).filter(app => app.attributes?.bundleId === bundleId));
    page = result?.links?.next?.replace(ASC_API_URL, '') ?? null;
  }
  if (apps.length !== 1) throw new Error(`Expected one App Store Connect app for ${bundleId}; found ${apps.length}.`);
  return apps[0];
}

async function findBuild(appId) {
  const result = await api(
    `/v1/builds?${query({
      'filter[app]': appId,
      'filter[version]': buildNumber,
      'fields[builds]': 'processingState,version,uploadedDate,usesNonExemptEncryption',
      limit: '10',
    })}`,
  );
  const candidates = assertSuccess(result, 'Find uploaded TestFlight build')?.data ?? [];
  const builds = [];
  for (const build of candidates) {
    const train = assertSuccess(await api(`/v1/builds/${build.id}/preReleaseVersion`), 'Read build marketing version');
    if (train?.data?.attributes?.version === marketingVersion) builds.push(build);
  }
  if (builds.length > 1) {
    throw new Error(`Expected one build with number ${buildNumber}; found ${builds.length}.`);
  }
  return builds[0] ?? null;
}

async function ensureExportCompliance(build) {
  const uses = build?.attributes?.usesNonExemptEncryption;
  if (uses === true || uses === false) return;
  console.log(`TestFlight build ${buildNumber} is held for export compliance; answering usesNonExemptEncryption=false.`);
  const result = await api(`/v1/builds/${build.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      data: { type: 'builds', id: build.id, attributes: { usesNonExemptEncryption: false } },
    }),
  });
  assertSuccess(result, 'Answer TestFlight export compliance');
}

async function waitForProcessedBuild(appId) {
  const deadline = Date.now() + BUILD_PROCESSING_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const build = await findBuild(appId);
    if (!build) {
      console.log(`TestFlight build ${buildNumber} is not visible yet; retrying in 30 seconds.`);
    } else {
      const state = build.attributes?.processingState;
      if (state === 'VALID') {
        await ensureExportCompliance(build);
        return build;
      }
      if (state === 'FAILED' || state === 'INVALID') {
        throw new Error(`TestFlight build ${buildNumber} processing finished with ${state}.`);
      }
      console.log(`TestFlight build ${buildNumber} processing state: ${state ?? 'unknown'}; retrying in 30 seconds.`);
    }
    await sleep(BUILD_PROCESSING_POLL_MS);
  }
  throw new Error(`Timed out waiting for TestFlight build ${buildNumber} to finish processing.`);
}

async function isBuildAssociated(groupId, buildId, visibility) {
  const relationship = `/v1/betaGroups/${groupId}/relationships/builds`;
  let page = `${relationship}?limit=200`;
  while (page) {
    const body = assertSuccess(await api(page), `Verify ${visibility} TestFlight build association`);
    if (body?.data?.some((item) => item.id === buildId)) return true;
    page = body?.links?.next?.replace(ASC_API_URL, '') ?? null;
  }
  const buildGroups = await api(`/v1/builds/${buildId}?${query({ include: 'betaGroups', 'fields[builds]': 'betaGroups', 'fields[betaGroups]': 'name' })}`);
  if (buildGroups.response.ok) {
    const refs = buildGroups.body?.data?.relationships?.betaGroups?.data ?? [];
    if (refs.some((item) => item.id === groupId)) return true;
  }
  return false;
}

async function associateBuild(groupId, buildId, visibility, { refreshBuild = null, diagnose = null } = {}) {
  const relationship = `/v1/betaGroups/${groupId}/relationships/builds`;
  if (await isBuildAssociated(groupId, buildId, visibility)) return buildId;
  let result;
  for (let attempt = 1; ; attempt += 1) {
    result = await api(relationship, {
      method: 'POST',
      body: JSON.stringify({ data: [{ type: 'builds', id: buildId }] }),
    });
    if (result.response.ok || result.response.status === 409) break;
    if (result.response.status === 404) {
      if (await isBuildAssociated(groupId, buildId, visibility)) return buildId;
      // Some App Store Connect internal/new builds reject POST on /betaGroups/{id}/relationships/builds
      // with 404 while accepting the inverse relationship endpoint on /builds/{id}/relationships/betaGroups.
      const inverse = await api(`/v1/builds/${buildId}/relationships/betaGroups`, {
        method: 'POST',
        body: JSON.stringify({ data: [{ type: 'betaGroups', id: groupId }] }),
      });
      if (inverse.response.ok || inverse.response.status === 409) {
        result = inverse;
        break;
      }
      if (attempt < BUILD_ASSOCIATION_RETRY_LIMIT) {
        // App Store Connect can briefly reject a just-processed build id while it
        // finishes making it available to TestFlight groups; re-resolve and retry.
        console.log(`TestFlight build ${buildId} is not attachable yet; refreshing build and retrying in 30 seconds.`);
        await sleep(BUILD_PROCESSING_POLL_MS);
        if (refreshBuild) buildId = (await refreshBuild())?.id ?? buildId;
        if (await isBuildAssociated(groupId, buildId, visibility)) return buildId;
        continue;
      }
    }
    break;
  }
  if (!result.response.ok && result.response.status !== 409 && diagnose) {
    await diagnose(buildId).catch((error) => console.log(`TestFlight association diagnostics failed: ${error instanceof Error ? error.message : error}`));
  }
  assertSuccess(result, `Add TestFlight build to ${visibility} group`, [409]);
  if (await isBuildAssociated(groupId, buildId, visibility)) return buildId;
  throw new Error(`TestFlight ${visibility} group does not contain the uploaded build.`);
}

async function diagnoseAssociation(appId, appBuildNumber, groupId, buildId) {
  const show = async (label, path, pick) => {
    const { response, body } = await api(path);
    const detail = response.ok
      ? JSON.stringify(pick(body))
      : JSON.stringify(body?.errors?.[0]?.detail ?? body).slice(0, 300);
    console.log(`TestFlight diagnostics ${label}: HTTP ${response.status} ${detail}`);
  };
  console.log(`TestFlight diagnostics: app=${appId} group=${groupId} build=${buildId} number=${appBuildNumber}`);
  await show('build', `/v1/builds/${buildId}`, (body) => ({
    id: body?.data?.id,
    version: body?.data?.attributes?.version,
    state: body?.data?.attributes?.processingState,
    expired: body?.data?.attributes?.expired,
    audience: body?.data?.attributes?.buildAudienceType,
    usesNonExemptEncryption: body?.data?.attributes?.usesNonExemptEncryption,
  }));
  await show('build.betaDetail', `/v1/builds/${buildId}/buildBetaDetail`, (body) => body?.data?.attributes ?? null);
  await show('build.betaGroups', `/v1/builds/${buildId}?include=betaGroups&fields[builds]=betaGroups&fields[betaGroups]=name,isInternalGroup,hasAccessToAllBuilds`, (body) => ({
    refs: body?.data?.relationships?.betaGroups?.data ?? [],
    included: (body?.included ?? []).map((item) => ({ id: item.id, ...item.attributes })),
  }));
  await show('group', `/v1/betaGroups/${groupId}`, (body) => ({
    id: body?.data?.id,
    name: body?.data?.attributes?.name,
    isInternalGroup: body?.data?.attributes?.isInternalGroup,
    hasAccessToAllBuilds: body?.data?.attributes?.hasAccessToAllBuilds,
  }));
  await show('build.app', `/v1/builds/${buildId}/app`, (body) => ({
    id: body?.data?.id,
    bundleId: body?.data?.attributes?.bundleId,
  }));
  await show('group.app', `/v1/betaGroups/${groupId}/app`, (body) => ({
    id: body?.data?.id,
    bundleId: body?.data?.attributes?.bundleId,
  }));
  await show('app.builds', `/v1/builds?filter[app]=${appId}&filter[version]=${appBuildNumber}&limit=5`, (body) =>
    (body?.data ?? []).map((item) => item.id));
}

async function removeOldExternalGroupBuilds(currentBuildId) {
  const result = await api(
    `/v1/betaGroups/${betaGroupId}/builds?${query({
      limit: '200',
      'fields[builds]': 'uploadedDate,version',
    })}`,
  );
  const body = assertSuccess(result, 'List external TestFlight group builds');
  if (body?.links?.next) throw new Error('External TestFlight group build listing is incomplete; keeping all builds.');
  const builds = (body?.data ?? []).slice()
    .sort((left, right) => {
      const leftUploaded = Date.parse(left.attributes?.uploadedDate ?? 0);
      const rightUploaded = Date.parse(right.attributes?.uploadedDate ?? 0);
      return rightUploaded - leftUploaded;
    });
  const retained = new Set([
    currentBuildId,
    ...builds.slice(0, EXTERNAL_GROUP_RECENT_BUILD_RETENTION).map((build) => build.id),
  ]);
  let removedCount = 0;
  for (const build of builds) {
    if (retained.has(build.id) || !Number.isFinite(Date.parse(build.attributes?.uploadedDate))) continue;
    try {
      const detail = assertSuccess(await api(`/v1/builds/${build.id}/buildBetaDetail`), 'Read external TestFlight build state');
      if (detail?.data?.attributes?.externalBuildState !== 'WAITING_FOR_BETA_REVIEW') continue;
      const removed = await api(`/v1/betaGroups/${betaGroupId}/relationships/builds`, {
        method: 'DELETE',
        body: JSON.stringify({ data: [{ type: 'builds', id: build.id }] }),
      });
      assertSuccess(removed, 'Remove waiting build from external TestFlight group');
      removedCount += 1;
    } catch (error) {
      console.warn(`External TestFlight build ${build.id} cleanup deferred: ${error instanceof Error ? error.message : error}`);
    }
  }
  return removedCount;
}

function reviewErrorText(result) {
  if (!Array.isArray(result.body?.errors)) return '';
  return result.body.errors.map((error) => `${error.detail ?? ''} ${error.title ?? ''}`).join(' ');
}

function isSubmissionLimitReached(result) {
  return result.response.status === 422
    && reviewErrorText(result).includes('Submission limit has been reached');
}

function isTrainAlreadyInReview(result) {
  if (result.response.status !== 422) return false;
  const text = reviewErrorText(result);
  return text.includes('already in beta review') || text.includes('same train');
}

async function submitBetaReview(build) {
  const existing = await api(`/v1/builds/${build.id}/betaAppReviewSubmission`);
  if (existing.response.ok && existing.body?.data) return 'already-submitted';
  if (existing.response.status !== 404) assertSuccess(existing, 'Read Beta App Review submission');

  const result = await api('/v1/betaAppReviewSubmissions', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        type: 'betaAppReviewSubmissions',
        relationships: { build: { data: { type: 'builds', id: build.id } } },
      },
    }),
  });
  if (isSubmissionLimitReached(result)) return 'deferred-submission-limit';
  if (isTrainAlreadyInReview(result)) return 'deferred-train-in-review';
  assertSuccess(result, 'Submit build for Beta App Review');
  return 'submitted';
}

async function getPublicLink() {
  const result = await api(`/v1/betaGroups/${betaGroupId}`);
  const group = assertSuccess(result, 'Read external TestFlight group')?.data;
  return group?.attributes?.publicLink || null;
}

async function main() {
  const app = await getApp();
  const groups = assertSuccess(await api(`/v1/apps/${app.id}/betaGroups?${query({ limit: '200' })}`), 'List app TestFlight groups');
  if (publishExternal && !betaGroupId) {
    const invitation = requireEnv('TESTFLIGHT_PUBLIC_URL');
    const matches = (groups?.data ?? []).filter(({ attributes }) => attributes?.isInternalGroup === false
      && attributes.publicLinkEnabled === true && attributes.publicLink === invitation);
    if (groups?.links?.next || matches.length !== 1) {
      throw new Error(`Expected one enabled external TestFlight group matching the public invitation for ${bundleId}.`);
    }
    betaGroupId = matches[0].id;
  }
  if (publishExternal && (groups?.links?.next || !groups?.data?.some(group => group.id === betaGroupId && group.attributes?.isInternalGroup === false))) {
    throw new Error(`Configured external TestFlight group does not belong to ${bundleId} or is not external.`);
  }
  const build = await waitForProcessedBuild(app.id);
  if (distribution !== 'external') {
    const configuredId = process.env.TESTFLIGHT_INTERNAL_BETA_GROUP_ID?.trim();
    const candidates = (groups?.data ?? []).filter((group) => group.attributes?.isInternalGroup
      && (!configuredId || group.id === configuredId));
    if (candidates.length !== 1 || groups?.links?.next) {
      throw new Error('Expected one internal TestFlight group; configure TESTFLIGHT_INTERNAL_BETA_GROUP_ID and check group access.');
    }
    await associateBuild(candidates[0].id, build.id, 'internal', {
      refreshBuild: () => waitForProcessedBuild(app.id),
      diagnose: (buildId) => diagnoseAssociation(app.id, buildNumber, candidates[0].id, buildId),
    });
    console.log(`Internal TestFlight build ${marketingVersion} (${buildNumber}): verified`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Internal TestFlight\n\n- Build: ${marketingVersion} (${buildNumber})\n- Group association: verified\n`);
    }
  }
  if (!publishExternal) return;
  build.id = await associateBuild(betaGroupId, build.id, 'external', {
    refreshBuild: () => waitForProcessedBuild(app.id),
    diagnose: (buildId) => diagnoseAssociation(app.id, buildNumber, betaGroupId, buildId),
  });
  const reviewStatus = await submitBetaReview(build);
  let removedBuildCount = 0;
  if (reviewStatus === 'submitted' || reviewStatus === 'already-submitted') {
    try {
      removedBuildCount = await removeOldExternalGroupBuilds(build.id);
    } catch (error) {
      console.warn(`External TestFlight group cleanup deferred: ${error instanceof Error ? error.message : error}`);
    }
  }
  const publicLink = await getPublicLink();

  console.log(`External TestFlight build ${buildNumber}: ${reviewStatus}`);
  console.log(`Removed ${removedBuildCount} old waiting-for-review build(s) from the external TestFlight group.`);
  console.log(`Public TestFlight link: ${publicLink ?? 'not enabled'}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## External TestFlight\n\n- Build: \`${buildNumber}\`\n- Beta review: \`${reviewStatus}\`\n- Old waiting-for-review builds removed: \`${removedBuildCount}\`\n- Public link: ${publicLink ?? 'not enabled'}\n`,
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
