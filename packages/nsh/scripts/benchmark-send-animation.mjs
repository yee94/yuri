import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stageNativeApplication } from './stage-native-application.mjs';
import { resolveNshExecutable } from './nsh-toolchain.mjs';

const device = process.argv[2];
const runs = Number(process.argv[3] ?? 5);
if (!Number.isInteger(runs) || runs < 1) throw new Error('Usage: node packages/nsh/scripts/benchmark-send-animation.mjs [simulator] [runs]');
const directory = await mkdtemp(path.join(tmpdir(), 'nsh-send-animation-'));

function summarize(output) {
  const quantile = (values, percentile) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * percentile) - 1];
  };
  for (const kind of ['session', 'assistant']) {
    const samples = output.split('\n').filter(line => line.startsWith(`${kind} Send benchmark `))
      .map(line => JSON.parse(line.slice(`${kind} Send benchmark `.length)));
    if (samples.length !== runs) throw new Error(`Missing ${kind} samples (${samples.length}/${runs})`);
    const gaps = samples.flatMap(sample => sample.gaps);
    console.log(JSON.stringify({ kind, runs, durationMedianMs: quantile(samples.map(sample => sample.elapsed), .5),
      layoutCommits: samples.map(sample => sample.layoutCommits),
      gapMedianMs: quantile(gaps, .5), gapP95Ms: quantile(gaps, .95), gapMaxMs: Math.max(...gaps),
      gapsOver25Ms: gaps.filter(gap => gap > 25).length, frameSamples: gaps.length,
    }));
  }
}

function addProbe(source) {
  for (const [kind, contact, id] of [['session', false, 'flight-user'], ['assistant', true, 'sent']]) {
    const anchor = `// @send-benchmark ${kind}`;
    if (source.split(anchor).length !== 2) throw new Error(`Expected one ${kind} benchmark marker`);
    source = source.replace(anchor, `const benchmark = benchmarkFlight(flight, '${id}', '${contact ? 'answer' : 'prior-user'}');`);
    const marker = `testID="${contact ? 'workspace-flight-started' : 'session-flight-started'}"`;
    if (!source.includes(marker)) throw new Error(`Missing ${kind} flight marker`);
    source = source.replace(`<If when={flew()}><View ${marker}`, `<If when={!!benchmark()}><Text style={{ position: 'absolute', top: 52, left: 8 }}>{benchmark()}</Text></If><If when={flew()}><View ${marker}`);
  }
  return source + `
function benchmarkFlight(flight: ReturnType<typeof createNativeSendFlight>, id: string, priorID: string) {
  const result = signal('');
  const gaps: number[] = [];
  let frame = 0, started = 0, last = 0, layoutCommits = 0, previousHeight: number | undefined, priorOffset = false;
  effect(() => {
    const height = flight.rowHeight(id);
    if (height !== previousHeight && height !== 1 && flight.pose()) layoutCommits++;
    previousHeight = height;
    if (flight.rowOffset(priorID)) priorOffset = true;
  });
  effect(() => {
    if (flight.moving()) {
      started = last = performance.now();
      const tick = (now: number) => { gaps.push(now - last); last = now; frame = requestAnimationFrame(tick); };
      frame = requestAnimationFrame(tick);
    } else if (started) {
      cancelAnimationFrame(frame);
      result.set('Send benchmark ' + JSON.stringify({ elapsed: performance.now() - started, layoutCommits, priorOffset, gaps }));
    }
  });
  return result;
}
`;
}

try {
  const stage = await stageNativeApplication({ root: path.join(directory, 'source'), entry: 'packages/nsh/assistants-workspace-fixture.tsx' });
  const fixture = path.join(stage.cwd, stage.manifest.sourceEntry);
  await writeFile(fixture, addProbe(await readFile(fixture, 'utf8')));
  const test = 'send-animation.test.ts';
  await writeFile(path.join(stage.cwd, test), `
    import { open, test } from 'nsh/test';
    for (const [kind, route, send] of [
      ['session', 'workspace-open-session-flight', 'session-flight-send'],
      ['assistant', 'assistant-open-artwork-fixture', 'workspace-send'],
    ]) for (let run = 0; run < ${runs}; run++) test(kind + ' ' + run, async () => {
      const app = await open(${JSON.stringify(`./${stage.entry}`)});
      await app.press('id:' + route);
      await app.waitFor('id:' + send);
      await app.press('id:' + send);
      await app.waitUntil(() => app.texts().some(text => text.startsWith('Send benchmark ')));
      const line = app.texts().find(text => text.startsWith('Send benchmark '));
      const sample = JSON.parse(line.slice('Send benchmark '.length));
      if (sample.layoutCommits !== 1 || !sample.priorOffset || sample.gaps.length < 5) throw new Error('Incomplete send transition sample: ' + line);
      console.log(kind + ' ' + line);
    });
  `);
  const result = spawnSync(await resolveNshExecutable(), ['test', test, '--release', '--target', 'ios', ...(device ? ['--device', device] : [])], {
    cwd: stage.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status === 0) summarize(`${result.stdout}\n${result.stderr}`);
  process.exitCode = result.status ?? 1;
} finally {
  await rm(directory, { recursive: true, force: true });
}
