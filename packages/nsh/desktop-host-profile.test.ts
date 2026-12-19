import { describe, expect, it, vi } from 'vitest';
import {
  HostProfileRequestError,
  fetchFleetSnapshot,
  fleetNodeForConnection,
  formatHardwareBadge,
  formatHardwareSummary,
  formatTagsInput,
  parseTagsInput,
  probeHostProfile,
  fetchHostModels,
  parseHostAnnotations,
  saveHostMetadata,
  summarizeFleetNodeChips,
  validateHostProfileDraft,
  type FleetSnapshot,
  type HostProfileDraft,
  type MachineProfile,
} from './desktop-host-profile-core';

const machine = (patch: Partial<MachineProfile> = {}): MachineProfile => ({
  os: 'darwin',
  osVersion: '15.1',
  arch: 'arm64',
  hostname: 'mbp',
  kind: 'macbook',
  cpuCores: 10,
  memoryGB: 32,
  probedAt: 1,
  ...patch,
});

const draft = (patch: Partial<HostProfileDraft> = {}): HostProfileDraft => ({
  alias: '',
  tags: [],
  description: '',
  agentAccess: 'delegate',
  defaultWorkdir: '',
  defaultModel: '',
  ...patch,
});

const annotations = { tags: ['gpu'], description: '', agentAccess: 'delegate', updatedAt: 5 };

describe('desktop-host-profile tags', () => {
  it('parses commas, whitespace and full-width separators, deduping case-insensitively in order', () => {
    expect(parseTagsInput('linux, GPU  cuda，Docker\u3001gpu;\nLinux')).toEqual(['linux', 'GPU', 'cuda', 'Docker']);
    expect(parseTagsInput('   ')).toEqual([]);
    expect(parseTagsInput('a\u0000b c')).toEqual(['ab', 'c']);
  });

  it('formats tags back to a comma separated input', () => {
    expect(formatTagsInput(['linux', ' gpu ', ''])).toBe('linux, gpu');
    expect(parseTagsInput(formatTagsInput(['a', 'b']))).toEqual(['a', 'b']);
  });
});

describe('desktop-host-profile hardware summary', () => {
  it('summarizes macOS and Linux GPU machines', () => {
    expect(formatHardwareSummary(machine())).toBe('macOS · arm64 · 10c · 32GB');
    expect(
      formatHardwareSummary(
        machine({
          os: 'linux',
          arch: 'x64',
          cpuCores: 16,
          memoryGB: 64,
          gpus: [{ name: 'RTX 4090', memoryGB: 24 }, { name: 'RTX 4090', memoryGB: 24 }],
        }),
      ),
    ).toBe('Linux · x64 · 16c · 64GB · 2x RTX 4090');
    expect(formatHardwareSummary(machine({ os: 'win32', gpus: [{ name: 'A' }, { name: 'B' }] }))).toBe(
      'Windows · arm64 · 10c · 32GB · A, B',
    );
  });

  it('returns empty strings when unprobed and a compact badge when probed', () => {
    expect(formatHardwareSummary(undefined)).toBe('');
    expect(formatHardwareBadge(undefined)).toBe('');
    expect(formatHardwareBadge(machine())).toBe('macOS arm64');
  });
});

describe('desktop-host-profile validation', () => {
  it('only patches model changes and clears an explicit override to inherit', () => {
    const initial = parseHostAnnotations({ ...annotations, defaultModel: 'provider/org/model' });
    expect(initial.defaultModel).toBe('provider/org/model');
    expect(validateHostProfileDraft(draft())).not.toHaveProperty('patch.defaultModel');
    expect(validateHostProfileDraft(draft({ defaultModel: 'provider/org/model' }), initial)).not.toHaveProperty('patch.defaultModel');
    expect(validateHostProfileDraft(draft({ defaultModel: '  ' }), initial)).toMatchObject({ ok: true, patch: { defaultModel: null } });
    expect(validateHostProfileDraft(draft({ defaultModel: ' other/model ' }))).toMatchObject({ ok: true, patch: { defaultModel: 'other/model' } });
    for (const defaultModel of ['plain', 'a/', '/b', 'x/y z', 'x/\u0000y', `p/${'m'.repeat(257)}`]) {
      expect(validateHostProfileDraft(draft({ defaultModel }))).toMatchObject({ ok: false, code: 'model_invalid' });
    }
  });

  it('loads suggestions without adopting the host default and distinguishes failure from an empty list', async () => {
    const request = vi.fn().mockResolvedValue({ models: ['a/b', 'a/b', 'invalid', 'b/c'], defaultModel: 'b/c' });
    expect(await fetchHostModels(request, 'ssh/1')).toEqual(['a/b', 'b/c']);
    expect(request).toHaveBeenCalledWith('/api/hosts/ssh%2F1/models', 'GET');
    expect(await fetchHostModels(async () => ({ models: [] }), 'self')).toEqual([]);
    await expect(fetchHostModels(async () => ({}), 'self')).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('builds a normalized patch and clears empty optional fields', () => {
    const result = validateHostProfileDraft(
      draft({ alias: ' gpu-4090 ', tags: ['gpu', 'GPU', 'cuda'], description: ' fast box ', defaultWorkdir: ' /srv/work ', agentAccess: 'full' }),
    );
    expect(result).toEqual({
      ok: true,
      patch: {
        alias: 'gpu-4090',
        tags: ['gpu', 'cuda'],
        description: 'fast box',
        agentAccess: 'full',
        defaultWorkdir: '/srv/work',
      },
    });
    const cleared = validateHostProfileDraft(draft());
    expect(cleared).toMatchObject({ ok: true, patch: { alias: null, defaultWorkdir: null, tags: [] } });
  });

  it('rejects invalid alias, tags, description and workdir values', () => {
    expect(validateHostProfileDraft(draft({ alias: 'has space' }))).toMatchObject({ ok: false, code: 'alias_invalid', field: 'alias' });
    expect(validateHostProfileDraft(draft({ alias: 'a'.repeat(65) }))).toMatchObject({ ok: false, code: 'alias_too_long' });
    expect(validateHostProfileDraft(draft({ tags: Array.from({ length: 25 }, (_, i) => `t${i}`) }))).toMatchObject({ ok: false, code: 'tags_too_many' });
    expect(validateHostProfileDraft(draft({ tags: ['x'.repeat(49)] }))).toMatchObject({ ok: false, code: 'tag_too_long' });
    expect(validateHostProfileDraft(draft({ description: 'x'.repeat(1001) }))).toMatchObject({ ok: false, code: 'description_too_long' });
    expect(validateHostProfileDraft(draft({ description: 'bad\u0000text' }))).toMatchObject({ ok: false, code: 'description_invalid' });
    expect(validateHostProfileDraft(draft({ description: 'ok\n\tline' }))).toMatchObject({ ok: true });
    expect(validateHostProfileDraft(draft({ defaultWorkdir: 'relative/path' }))).toMatchObject({ ok: false, code: 'workdir_invalid', field: 'defaultWorkdir' });
    expect(validateHostProfileDraft(draft({ defaultWorkdir: '/a/b' }))).toMatchObject({ ok: true });
    expect(validateHostProfileDraft(draft({ defaultWorkdir: 'C:\\Users\\me' }))).toMatchObject({ ok: true });
    expect(validateHostProfileDraft(draft({ agentAccess: 'root' as never }))).toMatchObject({ ok: false, code: 'access_invalid' });
  });
});

describe('desktop-host-profile HTTP helpers', () => {
  const snapshotBody = {
    supported: true,
    hubId: 'hub-1',
    self: { id: 'self', role: 'hub', name: 'My Mac', source: 'local', state: 'connected', available: true, machine: machine(), annotations: { ...annotations, agentAccess: 'full' }, projects: [] },
    hosts: [
      { id: 'ssh-1', role: 'remote', name: 'gpu box', source: 'ssh', state: 'connected', available: true, annotations: { ...annotations, alias: 'gpu-4090', tags: ['linux', 'gpu'], agentAccess: 'read-only' }, projects: [{ id: 'p', path: '/w' }] },
      { id: 'rel-1', name: 'relay', source: 'relay', state: 'offline', available: false, annotations: {}, projects: [] },
    ],
  };

  it('fetches and normalizes the fleet snapshot', async () => {
    const request = vi.fn().mockResolvedValue(snapshotBody);
    const snapshot = await fetchFleetSnapshot(request);
    expect(request).toHaveBeenCalledWith('/api/hosts/fleet', 'GET');
    expect(snapshot.supported).toBe(true);
    expect(snapshot.self.id).toBe('self');
    expect(snapshot.self.machine?.cpuCores).toBe(10);
    expect(snapshot.hosts.map(h => h.id)).toEqual(['ssh-1', 'rel-1']);
    expect(snapshot.hosts[1]?.annotations).toMatchObject({ agentAccess: 'delegate', tags: [], description: '' });
    expect(snapshot.hosts[0]?.projects).toEqual([{ id: 'p', path: '/w' }]);
  });

  it('rejects malformed fleet responses and maps request failures to coded errors', async () => {
    await expect(fetchFleetSnapshot(vi.fn().mockResolvedValue({ nope: true }))).rejects.toMatchObject({
      name: 'HostProfileRequestError',
      code: 'invalid_response',
    });
    await expect(
      fetchFleetSnapshot(vi.fn().mockRejectedValue(Object.assign(new Error('HTTP 401'), { status: 401 }))),
    ).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
    await expect(fetchFleetSnapshot(vi.fn().mockRejectedValue(new Error('boom')))).rejects.toMatchObject({
      code: 'request_failed',
      message: 'boom',
    });
  });

  it('saves host metadata with PATCH on an encoded path', async () => {
    const request = vi.fn().mockResolvedValue({ hostId: 'ssh/1', annotations: { ...annotations, alias: 'gpu' } });
    const patch = { alias: 'gpu', tags: ['gpu'] };
    const saved = await saveHostMetadata(request, 'ssh/1', patch);
    expect(request).toHaveBeenCalledWith('/api/hosts/ssh%2F1/metadata', 'PATCH', patch);
    expect(saved).toEqual({ hostId: 'ssh/1', annotations: { alias: 'gpu', tags: ['gpu'], description: '', agentAccess: 'delegate', updatedAt: 5 } });
  });

  it('surfaces alias conflicts, missing hosts and invalid save responses', async () => {
    const conflict = Object.assign(new Error('HTTP 409'), { status: 409 });
    await expect(saveHostMetadata(vi.fn().mockRejectedValue(conflict), 'a', {})).rejects.toMatchObject({ code: 'alias_conflict' });
    const coded = Object.assign(new Error('HTTP 409'), { status: 409, code: 'alias_conflict' });
    await expect(saveHostMetadata(vi.fn().mockRejectedValue(coded), 'a', {})).rejects.toBeInstanceOf(HostProfileRequestError);
    const missing = Object.assign(new Error('HTTP 404'), { status: 404 });
    await expect(saveHostMetadata(vi.fn().mockRejectedValue(missing), 'a', {})).rejects.toMatchObject({ code: 'host_not_found' });
    await expect(saveHostMetadata(vi.fn().mockResolvedValue({}), 'a', {})).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('probes a host with POST and returns the fresh machine profile', async () => {
    const request = vi.fn().mockResolvedValue({ hostId: 'self', machine: machine(), fleetCapabilities: { hostExec: true, sessionWait: false } });
    const probed = await probeHostProfile(request, 'self');
    expect(request).toHaveBeenCalledWith('/api/hosts/self/probe', 'POST', {});
    expect(probed.machine?.arch).toBe('arm64');
    expect(probed.fleetCapabilities).toEqual({ hostExec: true, sessionWait: false });

    const empty = await probeHostProfile(vi.fn().mockResolvedValue({ hostId: 'x' }), 'x');
    expect(empty).toEqual({ hostId: 'x' });
    await expect(
      probeHostProfile(vi.fn().mockRejectedValue(Object.assign(new Error('HTTP 502'), { status: 502 })), 'x'),
    ).rejects.toMatchObject({ code: 'request_failed', status: 502 });
  });
});

describe('desktop-host-profile fleet lookups', () => {
  const snapshot = {
    supported: true,
    hubId: 'h',
    self: { id: 'self', name: 'Mac' },
    hosts: [{ id: 'ssh-1', name: 'gpu box' }, { id: 'rel-1', name: 'Relay Box' }],
  } as unknown as FleetSnapshot;

  it('matches connections to fleet nodes by id, local self, then name', () => {
    expect(fleetNodeForConnection(snapshot, { id: 'local', label: 'This Computer' })?.id).toBe('self');
    expect(fleetNodeForConnection(snapshot, { id: 'ssh-1', label: 'x' })?.id).toBe('ssh-1');
    expect(fleetNodeForConnection(snapshot, { id: 'conn-9', label: 'Relay Box' })?.id).toBe('rel-1');
    expect(fleetNodeForConnection(snapshot, { id: 'conn-9', label: 'nope' })).toBeUndefined();
    expect(fleetNodeForConnection(null, { id: 'local', label: '' })).toBeUndefined();
  });

  it('summarizes chips with hardware, alias, tags and non-default access only', () => {
    const labels = { access: (a: string) => `access:${a}` };
    const node = {
      id: 'ssh-1',
      machine: machine({ os: 'linux', arch: 'x64' }),
      annotations: { alias: 'gpu', tags: ['a', 'b', 'c', 'd'], description: '', agentAccess: 'full', updatedAt: 1 },
    } as never;
    expect(summarizeFleetNodeChips(node, labels)).toEqual(['Linux x64', '@gpu', 'a', 'b', 'c', 'access:full']);
    const quiet = { id: 'self', annotations: { tags: [], description: '', agentAccess: 'full', updatedAt: 0 } } as never;
    expect(summarizeFleetNodeChips(quiet, labels)).toEqual([]);
    expect(summarizeFleetNodeChips(undefined, labels)).toEqual([]);
  });
});
