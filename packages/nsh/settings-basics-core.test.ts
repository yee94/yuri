import { expect, it } from 'vitest';
import { settingsBasicFields, settingsBasicFieldVisible } from './settings-basics-core';

const visible = (data: Record<string, unknown>) =>
  settingsBasicFields('voice').filter(field => !field.managed && settingsBasicFieldVisible(field, data)).map(field => field.key);

it('shows only online streaming playback fields and hides removed speed/pitch/volume and legacy TTS fields', () => {
  const fields = visible({ voiceProvider: 'volcengine', sttProvider: 'local' });
  expect(fields).toEqual(expect.arrayContaining(['showMessageTTSButtons', 'voiceProvider', 'voice', 'resourceId', 'ttsInputMode', 'apiKey']));
  for (const removed of ['speechRate', 'speechPitch', 'speechVolume', 'openaiApiKey', 'openaiVoice', 'openaiCompatibleUrl', 'sayVoice', 'browserVoice', 'localTtsVoiceId']) {
    expect(fields).not.toContain(removed);
  }
});

it('keys recognition fields on the recognition provider and shares one Volcengine key', () => {
  expect(visible({ voiceProvider: 'volcengine', sttProvider: 'volcengine' })).toEqual(
    expect.arrayContaining(['voice', 'resourceId', 'asrResourceId', 'asrContext', 'apiKey']),
  );
  expect(visible({ voiceProvider: 'volcengine', sttProvider: 'volcengine' })).not.toContain('sttServerUrl');
  expect(visible({ voiceProvider: 'volcengine', sttProvider: 'openai-compatible' })).toEqual(
    expect.arrayContaining(['sttServerUrl', 'sttApiKey', 'sttModel', 'sttLanguage', 'apiKey']),
  );
});

it('falls back to the default providers before settings load', () => {
  expect(visible({})).toEqual([
    'showMessageTTSButtons',
    'voiceProvider',
    'voice',
    'resourceId',
    'ttsInputMode',
    'dictationEnabled',
    'sttProvider',
    'apiKey',
  ]);
});
