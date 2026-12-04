import { host, mount, View } from 'nsh';
import { NativeStartup } from '../native-startup';
import { createHost } from './host.js';
import { remoteDesktopFixturePNG } from '../remote-desktop-fixture-images';

const fixture = createHost();
const originalCall = host.call;
const fake = (name: string) => ['connection.list', 'runtime.request', 'runtime.stop', 'runtime.stream'].includes(name)
  || name.startsWith('authorization.cache.') || name.startsWith('resources.');
const sourcePath = '/workspace/project/packages/preview.ts';
const screenshotPath = '/private/var/folders/fixture/shot one.png';
const relatedSourcePath = '/workspace/another-worktree/packages/related.ts';

host.available = () => true;
host.call = async <T,>(name: string, data?: unknown, options?: { timeout?: number }): Promise<T> => {
  if (!fake(name)) return originalCall<T>(name, data, options);
  const input = data as { path?: string; expectedHost?: { hostID: string; lease: string } };
  if (name === 'runtime.request' && input.path?.startsWith('/api/session/ses_1/message')) return { status: 200, body: { complete: true, data: [
    { id: 'm-user', type: 'user', content: [{ type: 'text', text: 'Open the related files' }] },
    { id: 'm-links', type: 'assistant', finish: 'stop', content: [{ type: 'text', text: [
      'These files show the completed changes.',
      '[Open project source](packages/preview.ts:2)',
      `[Open worktree source](${relatedSourcePath}:2)`,
      '[Open temporary screenshot](file:///private/var/folders/fixture/shot%20one.png)',
    ].join('\n\n') }] },
  ] } } as T;
  if (name === 'resources.read') {
    if (input.expectedHost?.hostID !== 'fixture' || input.expectedHost.lease !== 'synthetic-chat-lease') throw new Error('Invalid fixture authority');
    if (input.path === sourcePath) return { kind: 'text', lease: 'source', text: 'First\nExpected source line', size: 26 } as T;
    if (input.path === relatedSourcePath) return { kind: 'text', lease: 'worktree', text: 'First\nExpected worktree line', size: 28 } as T;
    if (input.path === screenshotPath) return { kind: 'image', lease: 'photo', thumbnail: remoteDesktopFixturePNG, width: 1, height: 1, size: 68 } as T;
    throw new Error('Unexpected fixture resource');
  }
  if (name.startsWith('resources.')) return undefined as T;
  return fixture.call(name, input) as T;
};
mount(() => <View testID="fixture-chat-surface" class="flex-1" onPress={() => {}}><NativeStartup /></View>);
