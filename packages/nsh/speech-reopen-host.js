/** Synthetic Host only. No network, credentials, model calls or audio output. */
export function createHost() {
  const settings = { visible: true, provider: 'openai-compatible', mode: 'sanitized' };
  return { call(name) {
    if (name === 'speech.prepare') return settings;
    if (name === 'speech.stop' || name === 'speech.release' || name === 'speech.segment') return null;
    throw new Error('Unexpected speech fixture call');
  } };
}
