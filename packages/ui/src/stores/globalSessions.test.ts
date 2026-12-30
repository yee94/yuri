import { describe, expect, test } from 'vitest'
import type { OpenCodeClient } from '@/lib/opencode/v2-types'
import { isVisibleGlobalSession, listGlobalSessionPages } from './globalSessions'

describe('listGlobalSessionPages', () => {
  test('hides explicitly linked CLI workers but not ordinary sessions with worker-like titles', () => {
    expect(isVisibleGlobalSession({ title: 'Worker', metadata: { yuri: { worker: { parentSessionID: 'root' } } } })).toBe(false)
    expect(isVisibleGlobalSession({ title: 'Worker', metadata: { yuri: { worker: { parentSessionID: '' } } } })).toBe(true)
    expect(isVisibleGlobalSession({ title: 'Worker' })).toBe(true)
  })
  test('follows cursor continuations after alias filtering leaves an empty or short page', async () => {
    const calls: Array<string | undefined> = []
    const apiClient = { session: { list: async (input: { cursor?: string }) => {
      calls.push(input.cursor)
      if (!input.cursor) return { data: [], cursor: { next: 'short' } }
      if (input.cursor === 'short') return { data: [{ id: 'alias-1', directory: '/repo', time: { created: 1, updated: 3 } }], cursor: { next: 'last' } }
      return { data: [{ id: 'alias-2', directory: '/repo', time: { created: 1, updated: 2 } }], cursor: {} }
    } } } as unknown as OpenCodeClient
    const sessions = await listGlobalSessionPages(apiClient, { directory: '/repo', archived: false, pageSize: 20, maxItems: 20 })
    expect(sessions.map((session) => session.id)).toEqual(['alias-1', 'alias-2'])
    expect(calls).toEqual([undefined, 'short', 'last'])
  })

  test('retries resolved transient SDK errors before returning data', async () => {
    let attempts = 0
    const apiClient = {
      session: {
        list: async () => {
          attempts += 1
          if (attempts < 3) {
            const error = new Error('warming up 503') as Error & { status?: number }
            error.status = 503
            throw error
          }
          return {
            data: [{ id: 'ses_ready', directory: '/repo/app', time: { created: 1, updated: 2 } }],
            cursor: {},
          }
        },
      },
    } as unknown as OpenCodeClient

    const sessions = await listGlobalSessionPages(apiClient, {
      directory: '/repo/app',
      archived: false,
      pageSize: 20,
      maxItems: 20,
    })

    expect(attempts).toBe(3)
    expect(sessions.map((session) => session.id)).toEqual(['ses_ready'])
  })

  test('stops a directory-style load at the requested item limit', async () => {
    const calls: Array<Record<string, unknown>> = []
    const apiClient = {
      session: {
        list: async (input: { limit?: number; cursor?: string }) => {
          calls.push(input)
          return {
            data: Array.from({ length: input.limit ?? 0 }, (_, index) => ({
              id: `ses_${index}`,
              directory: '/repo/app',
              title: `Session ${index}`,
              time: { created: index, updated: 100 - index },
            })),
            cursor: { next: '80' },
          }
        },
      },
    } as unknown as OpenCodeClient

    const sessions = await listGlobalSessionPages(apiClient, {
      directory: '/repo/app',
      archived: false,
      pageSize: 500,
      maxItems: 20,
    })

    expect(sessions).toHaveLength(20)
    expect(calls).toEqual([{ directory: '/repo/app', limit: 20 }])
  })

  test('sanitizes session list records before returning them', async () => {
    const apiClient = {
      session: {
        list: async () => ({
          data: [
            {
              id: 'ses_1',
              directory: '/repo/app',
              title: 'Alpha',
              time: { created: 1, updated: 2 },
              metadata: {
                yuri: {
                  kind: 'review',
                  originalSessionID: 'ses_original',
                },
              },
              permission: [{ permission: 'todowrite' }],
              revert: { messageID: 'msg_1', snapshot: 'abc123', diff: 'diff --git a/x b/x' },
              summary: {
                additions: 5,
                deletions: 3,
                files: 2,
                diffs: [{ patch: '@@ -1 +1 @@', additions: 5, deletions: 3 }],
              },
            },
          ],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient

    const sessions = await listGlobalSessionPages(apiClient, { archived: false, pageSize: 500 })
    const session = sessions[0] as typeof sessions[number] & {
      metadata?: unknown
      permission?: unknown
      revert?: { messageID?: string; snapshot?: string; diff?: string }
      summary?: { additions?: number; deletions?: number; files?: number; diffs?: unknown[] }
    }

    expect(session.metadata).toEqual({
      yuri: {
        kind: 'review',
        originalSessionID: 'ses_original',
      },
    })
    expect(session.permission).toBe(undefined)
    expect(session.revert).toEqual({ messageID: 'msg_1' })
    expect(session.summary).toEqual({ additions: 5, deletions: 3, files: 2 })
  })

  test('treats time.archived 0 as active when filtering archived list pages', async () => {
    const apiClient = {
      session: {
        list: async () => ({
          data: [
            {
              id: 'ses_zero',
              directory: '/repo/app',
              time: { created: 1, updated: 2, archived: 0 },
            },
            {
              id: 'ses_true',
              directory: '/repo/app',
              time: { created: 1, updated: 2, archived: 9 },
            },
          ],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient

    const active = await listGlobalSessionPages(apiClient, { archived: false, pageSize: 50 })
    const archived = await listGlobalSessionPages(apiClient, { archived: true, pageSize: 50 })

    expect(active.map((session) => session.id)).toEqual(['ses_zero'])
    expect(archived.map((session) => session.id)).toEqual(['ses_true'])
  })

  test('hides system sessions by metadata and keeps ordinary sessions visible', () => {
    expect(isVisibleGlobalSession({
      title: '[Assistant] Ops',
      metadata: { yuri: { assistant: { assistantID: 'assistant_1', name: 'Ops' } } },
    } as never)).toBe(false)
    expect(isVisibleGlobalSession({
      title: 'Nightly build',
      metadata: { yuri: { scheduledTask: { taskID: 'task_1' } } },
    } as never)).toBe(false)
    expect(isVisibleGlobalSession({
      title: 'Title refresh helper',
      metadata: { yuri: { smallModel: { purpose: 'session-title' } } },
    } as never)).toBe(false)
    expect(isVisibleGlobalSession({
      title: '[yuri-llm] generate',
      metadata: { yuri: { llm: { purpose: 'chat-completions' } } },
    } as never)).toBe(false)
    expect(isVisibleGlobalSession({
      title: 'Assistant without an ownership ID',
      metadata: { yuri: { assistant: { name: 'no-id' } } },
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({
      title: 'Looks like small model',
      metadata: { yuri: { smallModel: { purpose: '' } } },
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({
      title: 'Looks like llm',
      metadata: { yuri: { llm: { purpose: '' } } },
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({
      title: 'Ordinary chat',
      metadata: { yuri: { kind: 'review' } },
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({ title: 'smartfetch-secondary' } as never)).toBe(false)
    expect(isVisibleGlobalSession({
      title: 'Login',
      metadata: { yuri: { assigned: { from: 'contact', assistantID: 'assistant_1' } } },
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({
      title: 'Login',
      metadata: {
        yuri: {
          assistant: { assistantID: 'assistant_1', name: 'Ops' },
          assigned: { from: 'contact' },
        },
      },
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({
      title: 'CNB Issue #13: Fix login',
      metadata: {
        yuri: {
          scheduledTask: { taskID: 'task_1', projectId: 'ws_1', runId: 'run_1', visible: true },
        },
      },
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({
      title: 'Trigger follow-up',
      metadata: {
        yuri: {
          assistant: { assistantID: 'assistant_1' },
          assistantTrigger: { triggerId: 'trg_1', assistantId: 'assistant_1', runId: 'run_1', visible: true },
        },
      },
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({
      title: 'Hidden adhoc helper',
      metadata: { yuri: { script: { runId: 'run_1', visible: false } } },
    } as never)).toBe(false)
  })

  test.each(['[Scheduled]', '[Assistant]', '[yuri-llm]'])('hides reserved background tag %s without metadata', (tag) => {
    expect(isVisibleGlobalSession({ title: `${tag} Background run` } as never)).toBe(false)
    expect(isVisibleGlobalSession({ title: tag } as never)).toBe(false)
    expect(isVisibleGlobalSession({ title: `Discuss ${tag}` } as never)).toBe(true)
    expect(isVisibleGlobalSession({ title: '[Feature] Ordinary chat' } as never)).toBe(true)
  })

  test('only actual forks ignore inherited scheduled visibility', () => {
    const source = { title: '[Scheduled] Review (fork #1)', metadata: { yuri: { scheduledTask: { taskID: 'task' } } } }
    const fork = { ...source, fork: { sessionID: 'source' } }
    expect(isVisibleGlobalSession(source)).toBe(false)
    expect(isVisibleGlobalSession({ ...source, fork: { sessionID: ' ' } })).toBe(false)
    expect(isVisibleGlobalSession(fork)).toBe(true)
    expect(isVisibleGlobalSession({ ...fork, title: 'New title' })).toBe(true)
    expect(isVisibleGlobalSession({ ...fork, title: '[Assistant] Internal' })).toBe(false)
    expect(isVisibleGlobalSession({ ...fork, parentID: 'parent' })).toBe(false)
  })

  test('hides subagent sessions with a parentID from the sidebar catalog', () => {
    expect(isVisibleGlobalSession({
      title: 'SA-1 事项总结梳理 (@explorer subagent)',
      parentID: 'ses_parent_scheduled',
    } as never)).toBe(false)
    expect(isVisibleGlobalSession({
      title: 'Ordinary chat',
      parentID: '',
    } as never)).toBe(true)
    expect(isVisibleGlobalSession({
      title: 'Ordinary chat',
    } as never)).toBe(true)
  })

  test('excludes SmartFetch secondary sessions while continuing pagination', async () => {
    const calls: Array<{ cursor?: string }> = []
    const apiClient = {
      session: {
        list: async (options: { cursor?: string }) => {
          calls.push(options)
          if (options.cursor === undefined) {
            return {
              data: [
                { id: 'ses_temporary_1', title: 'smartfetch-secondary', time: { created: 1, updated: 2 } },
                { id: 'ses_temporary_2', title: 'smartfetch-secondary', time: { created: 2, updated: 1 } },
              ],
              cursor: { next: '1' },
            }
          }
          return {
            data: [{ id: 'ses_visible', title: 'Visible session', time: { created: 3, updated: 0 } }],
            cursor: {},
          }
        },
      },
    } as unknown as OpenCodeClient

    const sessions = await listGlobalSessionPages(apiClient, { archived: false, pageSize: 2 })

    expect(sessions.map((session) => session.id)).toEqual(['ses_visible'])
    expect(calls).toHaveLength(2)
  })

  test('paginates through all session-list pages', async () => {
    const calls: Array<Record<string, unknown>> = []
    const apiClient = {
      session: {
        list: async (options: Record<string, unknown>) => {
          calls.push(options)
          if (options.cursor === undefined) {
            return {
              data: [
                { id: 'ses_root', time: { updated: 20 } },
                { id: 'ses_child_1', time: { updated: 10 } },
              ],
              cursor: { next: '10' },
            }
          }
          return {
            data: [
              { id: 'ses_child_2', time: { updated: 5 } },
            ],
            cursor: {},
          }
        },
      },
    } as unknown as OpenCodeClient

    const sessions = await listGlobalSessionPages(apiClient, {
      directory: '/repo',
      archived: false,
      roots: false,
      pageSize: 2,
    })

    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual({ directory: '/repo', limit: 2 })
    expect(calls[1]).toEqual({ directory: '/repo', limit: 2, cursor: '10' })
    expect(sessions.map((session) => session.id)).toEqual(['ses_root', 'ses_child_1', 'ses_child_2'])
  })

  test('keeps walking raw pages when a numeric cursor filters the first page empty', async () => {
    const calls: Array<Record<string, unknown>> = []
    const apiClient = {
      session: {
        list: async (options: Record<string, unknown>) => {
          calls.push(options)
          if (options.cursor === undefined) {
            return {
              data: [
                { id: 'ses_new', time: { updated: 90 } },
                { id: 'ses_newer', time: { updated: 81 } },
              ],
              cursor: { next: 'page-2' },
            }
          }
          return {
            data: [
              { id: 'ses_old', time: { updated: 60 } },
            ],
            cursor: {},
          }
        },
      },
    } as unknown as OpenCodeClient

    const sessions = await listGlobalSessionPages(apiClient, {
      directory: '/repo',
      archived: false,
      pageSize: 2,
      maxItems: 2,
      cursor: 81,
    })

    expect(calls).toHaveLength(2)
    expect(sessions.map((session) => session.id)).toEqual(['ses_old'])
  })
})
