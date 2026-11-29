import { expect, test } from 'vitest';
import { remoteProjectCatalogFrom } from './projects-remote-catalog';

const host = (id: string, state = 'connected') => ({ id, name: `Host ${id}`, state, instanceId: `instance-${id}` });
const project = (hostId: string) => ({ hostId, id: `id-${hostId}`, remoteProjectId: 'same-id', instanceId: `instance-${hostId}`,
  path: '/same/repo', paths: ['/same/repo', 'D:\\raw workspace'], remoteState: 'ok' });

test('keeps matching remote directories scoped to each host, including registered offline projects', () => {
  const catalog = remoteProjectCatalogFrom({ supported: true, hubId: 'hub', hosts: [host('a'), host('b', 'offline')],
    projects: [project('a'), { ...project('b'), remoteState: 'host-unavailable', ignored: 'private_fixture_marker' }] });
  expect(catalog.incomplete).toBe(false);
  expect(catalog.groups.map(({ id, unavailable, projects }) => [id, unavailable, projects[0]?.paths])).toEqual([
    ['a', false, ['/same/repo', 'D:\\raw workspace']],
    ['b', true, ['/same/repo', 'D:\\raw workspace']],
  ]);
  expect(JSON.stringify(catalog)).not.toContain('private_fixture_marker');
});

test('isolates identity mismatches, duplicate hosts and malformed directory DTOs', () => {
  const catalog = remoteProjectCatalogFrom({ supported: true, hubId: 'hub', hosts: [host('a'), host('b'), host('c'), host('c'), host('d')],
    projects: [project('a'), { ...project('b'), instanceId: 'other-instance' }, project('c'), { ...project('d'), paths: ['/valid', null] }] });
  expect(catalog.incomplete).toBe(true);
  expect(catalog.groups.map(({ id, unavailable, projects }) => [id, unavailable, projects.length])).toEqual([
    ['a', false, 1], ['b', true, 0], ['d', true, 0],
  ]);
});

test('treats unsupported separately from empty success and rejects invalid envelopes', () => {
  expect(remoteProjectCatalogFrom({ supported: false, hubId: 'hub', hosts: [host('a')], projects: [project('a')] }))
    .toEqual({ hubId: 'hub', supported: false, incomplete: false, groups: [] });
  expect(remoteProjectCatalogFrom({ supported: true, hubId: 'hub', hosts: [], projects: [] }).supported).toBe(true);
  expect(() => remoteProjectCatalogFrom({ supported: true, hubId: 'hub', projects: [] })).toThrow();
});
