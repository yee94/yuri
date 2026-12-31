import { expect, it } from 'vitest';
import { projectSlimRecord, slimRelayMessageRow } from './message-projection.ts';

it('keeps the Fleet destination when trimming shell results from history', () => {
  const record = { info: { role: 'assistant', finish: 'stop' }, parts: [{ type: 'tool', tool: 'shell', state: {
    status: 'completed', input: { command: 'bun /fixture/fleet.mjs binding host-read' },
    content: [{ type: 'text', text: JSON.stringify({ hostId: 'swarm:b', hostName: 'GPU Studio', text: 'a'.repeat(9000) }) }],
  } }] };
  for (const slim of [projectSlimRecord(record), slimRelayMessageRow(record)]) {
    expect(slim).toMatchObject({ parts: [{ slim: true, state: { fleetTarget: 'GPU Studio' } }] });
    expect(JSON.stringify(slim)).not.toContain('a'.repeat(100));
  }
});
