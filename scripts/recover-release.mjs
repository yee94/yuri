import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function validateRecovery({ run, jobs, release, tagSha, repository, version }) {
  if (run.repository?.full_name !== repository || run.path !== '.github/workflows/release.yml'
    || run.status !== 'completed' || !['push', 'workflow_dispatch'].includes(run.event)) {
    throw new Error('Recovery requires a completed Release run from this repository.');
  }
  if (run.head_sha !== tagSha || release.tag_name !== `v${version}`) {
    throw new Error('Recovery requires the original tagged source commit.');
  }
  if (release.draft !== true) {
    const finalize = jobs.filter(job => job.name === 'finalize-release');
    const steps = finalize[0]?.steps ?? [];
    const failed = steps.filter(step => step.conclusion === 'failure');
    if (release.draft !== false || run.conclusion !== 'failure' || finalize.length !== 1
      || finalize[0].conclusion !== 'failure'
      || !steps.some(step => step.name === 'Publish release' && step.conclusion === 'success')
      || failed.length !== 1 || failed[0].name !== 'Deploy update service to Vercel') {
      throw new Error('Recovery requires an existing draft or a verified post-publication deployment failure.');
    }
  }
  const requiredJobs = [
    ['create-release', 1],
    ['build-desktop-native-macos (', 1],
    ['build-portable-linux (', 2],
    ['publish-portable-linux', 1],
    ['Publish npm packages', 1],
    ['mobile-release / Android signed release', 1],
  ];
  for (const [prefix, count] of requiredJobs) {
    const matches = jobs.filter(job => job.name.startsWith(prefix));
    if (matches.length !== count || matches.some(job => job.conclusion !== 'success')) {
      throw new Error(`Cannot reuse incomplete build or publication: ${prefix}`);
    }
  }
  const windowsDesktop = jobs.filter(job => job.name.startsWith('build-desktop-native-windows ('));
  if (windowsDesktop.length !== 1) throw new Error('Ambiguous or missing Windows desktop build evidence.');
  const windowsDesktopPending = windowsDesktop[0].conclusion !== 'success';
  if (windowsDesktopPending && release.draft !== true) {
    throw new Error('Cannot rebuild Windows desktop for an already-published release.');
  }
  const ios = jobs.filter(job => job.name === 'mobile-release / iOS TestFlight upload');
  if (ios.length > 1 || (!version.includes('-') && ios.length !== 1)) {
    throw new Error('Missing or ambiguous iOS upload evidence.');
  }
  for (const job of ios) {
    if (job.conclusion === 'skipped' && version.includes('-')) continue;
    const upload = job.steps?.find(step => step.name === 'Upload to TestFlight');
    if (upload?.conclusion !== 'success') throw new Error('iOS upload did not succeed.');
    if (job.conclusion === 'success') continue;
    const failed = job.steps.filter(step => step.conclusion === 'failure');
    if (job.conclusion !== 'failure' || failed.length !== 1 || failed[0].name !== 'Publish build to external TestFlight group') {
      throw new Error('Only the legacy external-review failure can be recovered without rebuilding iOS.');
    }
  }
  const nshAndroid = jobs.filter(job => job.name === 'nsh-native-beta / android');
  if (nshAndroid.length > 1) throw new Error('Ambiguous NSH Android build evidence.');
  if (nshAndroid.length === 1) {
    const upload = jobs.filter(job => job.name === 'nsh-native-beta / upload');
    const distribute = jobs.filter(job => job.name === 'nsh-native-beta / distribute');
    const skipped = upload[0]?.conclusion === 'skipped' && distribute[0]?.conclusion === 'skipped';
    const distributed = upload[0]?.conclusion === 'success' && distribute[0]?.conclusion === 'success';
    if (upload.length !== 1 || distribute.length !== 1 || (!skipped && !distributed)) {
      throw new Error('Recovery requires completed or intentionally skipped NSH TestFlight distribution.');
    }
  }
  if (!Number.isSafeInteger(run.run_number) || run.run_number <= 0) throw new Error('Invalid original build number.');
  return {
    source_sha: run.head_sha, build_number: String(run.run_number), release_id: String(release.id),
    nsh_android_required: String(nshAndroid.length === 1),
    nsh_android_pending: String(nshAndroid.length === 1 && nshAndroid[0].conclusion !== 'success'),
    windows_desktop_pending: String(windowsDesktopPending),
  };
}

function main() {
  const { GH_TOKEN, GITHUB_REPOSITORY: repository, RECOVERY_RUN_ID: runId, VERSION: version, GITHUB_OUTPUT: output } = process.env;
  if (!GH_TOKEN || !/^\d+$/.test(runId) || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) {
    throw new Error('Authenticated recovery requires a numeric source run and a valid release version.');
  }
  const api = path => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8' }));
  const run = api(`repos/${repository}/actions/runs/${runId}`);
  const pages = JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp', `repos/${repository}/actions/runs/${runId}/jobs?per_page=100`], { encoding: 'utf8' }));
  const matches = execFileSync('gh', [
    'api', '--paginate', `repos/${repository}/releases?per_page=100`,
    '--jq', `.[] | select(.tag_name == ${JSON.stringify(`v${version}`)}) | {id, tag_name, draft} | @json`,
  ], { encoding: 'utf8' }).split('\n').filter(Boolean).map(line => JSON.parse(line));
  if (matches.length !== 1) throw new Error('Expected exactly one existing release for recovery.');
  const release = matches[0];
  const tagSha = api(`repos/${repository}/commits/v${version}`).sha;
  const result = validateRecovery({ run, jobs: pages.flatMap(page => page.jobs), release, tagSha, repository, version });
  appendFileSync(output, Object.entries(result).map(([key, value]) => `${key}=${value}\n`).join(''));
  console.log(`Reusing verified artifacts from Release run ${runId}, build ${result.build_number}, commit ${result.source_sha}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
