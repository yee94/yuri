import { expect, it } from 'vitest';
import type { Network } from './contracts.ts';
import { createWorkspaceHost } from './workspace.ts';

const network = (accountId: string): Network => ({
  self: { issuerId: 'issuer', accountId, appId: 'yuri', networkId: 'personal', deviceId: 'a', instanceId: 'b' },
  list: () => [],
  publish: () => { throw new Error('unexpected announcement'); },
  request: () => { throw new Error('unexpected remote request'); },
});

it('isolates workspaces and never returns a late response from the previous account', async () => {
  const directories: string[] = [];
  const retired: string[] = [];
  let release!: () => void;
  let started!: () => void;
  const block = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { started = resolve; });
  const host = createWorkspaceHost('store', async (net, dir) => {
    directories.push(dir);
    return {
      async handle(_req, { principal }) {
        started();
        await block;
        return Response.json({ account: principal.accountId });
      },
      close() { retired.push(net.self.accountId); },
    };
  });
  const a = network('../a');
  const b = network('b');
  const page = () => host.handle(new Request('http://localhost/api/yuri/swarm/catalog/page'));
  await host.activate(a);
  const pending = page();
  await reading;
  await host.activate(b);
  release();
  expect((await pending).status).toBe(409);
  expect(await (await page()).json()).toEqual({ account: 'b' });
  expect(directories[0]).not.toContain('..');
  expect(directories[0]).not.toBe(directories[1]);
  await host.activate(null);
  expect((await page()).status).toBe(503);
  await host.close();
  expect(retired).toEqual(['../a', 'b']);
});
