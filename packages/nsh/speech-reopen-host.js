/** Synthetic Host only. No network, credentials, model calls or audio output. */
export function createHost() {
  let prepares = 0;
  const settings = { visible: true, provider: 'openai-compatible', mode: 'sanitized' };
  return { call(name) {
    // The first owner prepares at once; later owners revalidate slowly so the test can observe the gap.
    if (name === 'speech.prepare') return ++prepares === 1 ? settings : new Promise(resolve => setTimeout(() => resolve(settings), 800));
    if (name === 'speech.stop' || name === 'speech.release') return null;
    throw new Error('Unexpected speech fixture call');
  } };
}
