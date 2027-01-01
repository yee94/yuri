import { describe, expect, it } from 'vitest';
import { createLocalProjection, indexCounts } from './task-center-local-core';

describe('task center local sources', () => {
  it('keeps directory units, excludes paths and skips incomplete or impossible progress', () => {
    const sample = { active: true, completed: 3, total: 5, failedDirectories: ['/private'], pendingDirectories: ['a'] };
    expect(indexCounts(sample)).toEqual({ active: true, completed: 3, total: 5, failed: 1, pending: 1 });
    expect(indexCounts({ ...sample, total: 2 })).toBeNull();
    expect(indexCounts({})).toBeNull();
  });
  it('keeps references on unchanged progress and never treats 100% as installation success', () => {
    const project = createLocalProjection(() => 42);
    const input = { client: { phase: 'downloading', version: '1.0', percent: 100, retry: true } };
    const first = project(input);
    expect(first[0]).toMatchObject({ state: 'running', actions: [], progress: { completed: 100, unit: 'percent' } });
    for (let i = 0; i < 100; i++) expect(project(input)).toBe(first);
    const failure = project({ client: { ...input.client, phase: 'downloadFailed' } });
    expect(failure[0].revision).toBeGreaterThan(first[0].revision);
    expect(failure[0].actions).toEqual(['retry']);
    expect(project({ client: { ...input.client, phase: 'ready' } })[0].state).toBe('completed');
  });
  it('retains an observed completion without inventing old tasks and clears stale authority', () => {
    const project = createLocalProjection();
    const index = { active: false, completed: 4, total: 4, pending: 0, failed: 0 };
    expect(project({ index })).toEqual([]);
    const before = project({ index: { ...index, active: true, completed: 3, pending: 1 } });
    expect(before[0].progress?.unit).toBe('directories');
    expect(project({ index })[0]).toMatchObject({ id: before[0].id, state: 'completed' });
    expect(project({})).toEqual([]);
    expect(project({ index })).toEqual([]);
  });
  it('exposes no filesystem data, download errors or install URLs', () => {
    const project = createLocalProjection();
    const voice = { id: 'whisper-base-int8', downloading: false, installed: false, downloadProgress: null, downloadError: '/private/download' };
    const tasks = project({ voice: [voice], host: { phase: 'downloading', percent: 31, version: '2.0' } });
    expect(tasks.map(t => t.kind)).toEqual(['host-update', 'voice-download']);
    expect(JSON.stringify(tasks)).not.toContain('/private');
    expect(tasks[1].actions).toEqual(['retry']);
    expect(project({ voice: [voice], offline: true })[0]).toMatchObject({ state: 'failed', actions: [] });
    expect(project({ voice: [{ ...voice, downloading: true, downloadError: null }], offline: true })[0]).toMatchObject({ state: 'unknown', actions: [] });
  });
});
