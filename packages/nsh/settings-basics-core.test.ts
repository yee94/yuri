import { expect, it } from 'vitest';
import { settingsBasicFields, settingsBasicFieldVisible } from './settings-basics-core';

const visible = (data: Record<string, unknown>) => settingsBasicFields('voice').filter(field => !field.managed && settingsBasicFieldVisible(field, data)).map(field => field.key);
const speechCommon = ['speechRate', 'speechPitch', 'speechVolume', 'ttsInputMode'];

it('shows only the fields of the selected playback and recognition providers', () => {
  expect(visible({ voiceProvider: 'volcengine', sttProvider: 'local' })).toEqual(expect.arrayContaining(['voice', 'resourceId', 'apiKey', ...speechCommon]));
  expect(visible({ voiceProvider: 'volcengine', sttProvider: 'local' })).not.toEqual(expect.arrayContaining(['openaiApiKey', 'openaiCompatibleUrl', 'sttServerUrl', 'asrResourceId']));
  expect(visible({ voiceProvider: 'openai', sttProvider: 'local' })).toEqual(expect.arrayContaining(['openaiApiKey', 'openaiVoice']));
  expect(visible({ voiceProvider: 'openai', sttProvider: 'local' })).not.toEqual(expect.arrayContaining(['apiKey', 'voice', 'resourceId', 'openaiCompatibleUrl']));
  expect(visible({ voiceProvider: 'openai-compatible', sttProvider: 'local' })).toEqual(expect.arrayContaining(['openaiCompatibleUrl', 'openaiCompatibleApiKey', 'openaiCompatibleTtsModel', 'openaiCompatibleVoice']));
  expect(visible({ voiceProvider: 'openai-compatible', sttProvider: 'local' })).not.toContain('openaiApiKey');
});

it('hides every provider-specific playback field for providers without credentials', () => {
  for (const voiceProvider of ['browser', 'local', 'say']) expect(visible({ voiceProvider, sttProvider: 'local' })).toEqual(['showMessageTTSButtons', 'voiceProvider', ...speechCommon, 'dictationEnabled', 'sttProvider']);
});

it('keys recognition fields on the recognition provider and shares one Volcengine key', () => {
  expect(visible({ voiceProvider: 'browser', sttProvider: 'volcengine' })).toEqual(expect.arrayContaining(['asrResourceId', 'asrContext', 'apiKey']));
  expect(visible({ voiceProvider: 'browser', sttProvider: 'volcengine' })).not.toContain('sttServerUrl');
  expect(visible({ voiceProvider: 'browser', sttProvider: 'openai-compatible' })).toEqual(expect.arrayContaining(['sttServerUrl', 'sttApiKey', 'sttModel', 'sttLanguage']));
  expect(visible({ voiceProvider: 'browser', sttProvider: 'openai-compatible' })).not.toEqual(expect.arrayContaining(['apiKey', 'asrResourceId']));
});

it('falls back to the default providers before settings load', () => {
  expect(visible({})).toEqual(['showMessageTTSButtons', 'voiceProvider', ...speechCommon, 'dictationEnabled', 'sttProvider']);
});
