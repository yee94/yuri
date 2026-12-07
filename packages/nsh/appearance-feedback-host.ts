import { createHost as baseHost } from './appearance-test-host';

export function createHost() {
  const base = baseHost();
  let reads = 0;
  return {
    call(name: string, input: { path?: string }) {
      const result = base.call(name, input);
      if (name === 'runtime.request' && input.path === '/api/config/settings' && 'body' in result) {
        reads++;
        if (reads === 1) return { status: 503, body: { error: 'raw-url-and-settings-sensitive-sentinel' } };
        if (reads >= 3) return { ...result, body: { ...result.body, showReasoningTraces: false, fontSize: 125 } };
      }
      if (name === 'appearance.apply' && reads === 3) throw new Error('Synthetic native palette failure');
      return result;
    },
  };
}
