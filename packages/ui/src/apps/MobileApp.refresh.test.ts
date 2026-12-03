import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const sourcePath = join(dirname(fileURLToPath(import.meta.url)), 'MobileApp.tsx')

test('overflow refresh uses the authoritative user transcript path', async () => {
  const source = await readFile(sourcePath, 'utf8')

  expect(source).not.toContain('useGlobalSessionStatus(currentSessionId')
  expect(source).toContain('const refreshCurrentTranscript = useEvent(() => {')
  expect(source).toContain('await transcriptQueryClient.fetchQuery(antigravitySessionOptions(getAntigravityScope(), sessionID))')
  expect(source).toContain('await sync.refreshSessionTranscript(sessionID, { directory })')
   expect(source).toContain('if (!sessionID || isTranscriptRefreshing) return')
  expect(source).toContain("key: 'refresh-transcript'")
   expect(source).toContain('disabled: isTranscriptRefreshing,')
    expect(source).toContain("t('sessions.sidebar.session.menu.refreshTranscript')")
    expect(source).toContain("t('sessions.sidebar.session.menu.refreshTranscriptSuccess')")
    expect(source).toContain("t('sessions.sidebar.session.menu.refreshTranscriptFailed')")
  expect(source).not.toContain('ensureTranscriptInitial')
  expect(source).toContain("useMobileTranscriptSyncHint(currentSessionId ?? '', effectiveDirectory || undefined)")
  expect(source).toContain('const statusLabel = syncHint ?? secondaryLabel')
  expect(source).toContain('directory={remoteScope.enabled ? remoteScope.entry?.location.directory : target.directory}')
})
