import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Feature, Identity, Network } from './contracts.ts';
import { bindResponse } from './stream.ts';

type Workspace = { network: Network; feature: Feature; controller: AbortController };
type OpenWorkspace = (network: Network, directory: string, signal: AbortSignal) => Promise<Feature>;

function directoryFor(root: string, id: Identity) {
  const key = [id.issuerId, id.accountId, id.networkId, id.appId, id.deviceId, id.instanceId];
  if (key.some(part => typeof part !== 'string' || !part.trim())) throw new Error('Incomplete workspace identity');
  return path.join(root, 'spaces', createHash('sha256').update(JSON.stringify(key)).digest('hex'));
}

/** One writer per local identity. Revoke access synchronously, serialize storage teardown and reopen. */
export function createWorkspaceHost(root: string, open: OpenWorkspace) {
  let active: Workspace | undefined;
  let current: AbortController | undefined;
  let transition = Promise.resolve();
  let closed = false;

  function activate(network: Network | null) {
    if (closed || active?.network === network) return transition;
    current?.abort();
    const previous = active;
    active = undefined;
    const controller = new AbortController();
    current = controller;
    transition = transition.catch(() => {}).then(async () => {
      await previous?.feature.close();
      if (!network || controller.signal.aborted) return;
      const feature = await open(network, directoryFor(root, network.self), controller.signal);
      if (controller.signal.aborted) await feature.close();
      else active = { network, controller, feature };
    });
    return transition;
  }

  async function handle(request: Request) {
    const workspace = active;
    if (!workspace) return Response.json({ code: 'workspace_unavailable' }, { status: 503 });
    const { network, feature, controller } = workspace;
    const signal = AbortSignal.any([request.signal, controller.signal]);
    const response = await feature.handle(new Request(request, { signal }), { principal: network.self, signal });
    if (active === workspace) return bindResponse(response, signal);
    void response.body?.cancel().catch(() => {});
    return Response.json({ code: 'workspace_changed' }, { status: 409 });
  }

  return {
    activate, handle,
    get ready() { return !!active; },
    close() {
      const done = activate(null);
      closed = true;
      return done;
    },
  };
}
