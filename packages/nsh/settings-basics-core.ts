import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { speechDefaults } from '../ui/src/lib/voice/speechSettings';

type SettingsBasicField = {
  key: string; title: I18nKey; kind: 'boolean' | 'text' | 'number' | 'multiline' | 'secret' | 'model';
  options?: readonly string[]; local?: boolean; managed?: boolean; min?: number; max?: number; label?: I18nKey;
  /** Shown only while one of these providers is selected (any match). */
  visibleWhen?: Partial<Record<'voiceProvider' | 'sttProvider', string>>;
};
const bf = (key: string, title: I18nKey, kind: SettingsBasicField['kind'], extra: Partial<SettingsBasicField> = {}): SettingsBasicField => ({ key, title, kind, ...extra });

export const settingsBasicFieldVisible = (field: Pick<SettingsBasicField, 'visibleWhen'>, data: Record<string, unknown>) =>
  !field.visibleWhen || Object.entries(field.visibleWhen).some(([k, provider]) => (data[k] ?? speechDefaults[k as keyof typeof speechDefaults]) === provider);

export const settingsVoiceGroups: readonly { label: I18nKey; fields: readonly SettingsBasicField[] }[] = [
  { label: 'settings.voice.page.section.playbackAndSummary', fields: [
    bf('showMessageTTSButtons', 'settings.voice.page.field.messageReadAloudButton', 'boolean'),
    bf('voiceProvider', 'settings.voice.page.section.playbackAndSummary', 'text', { label: 'settings.voice.page.field.provider', options: ['volcengine', 'local', 'openai', 'openai-compatible', 'browser', 'say'] }),
    bf('sayVoice', 'settings.voice.page.field.voice', 'text', { managed: true }),
    bf('browserVoice', 'settings.voice.page.field.voice', 'text', { managed: true }),
    bf('localTtsVoiceId', 'settings.voice.page.field.voice', 'number', { min: 0, max: 10, managed: true }),
    bf('openaiApiKey', 'settings.voice.page.field.apiKey', 'secret', { visibleWhen: { voiceProvider: 'openai' } }),
    bf('openaiVoice', 'settings.voice.page.field.voice', 'text', { visibleWhen: { voiceProvider: 'openai' } }),
    bf('openaiCompatibleUrl', 'settings.voice.page.field.serverUrl', 'text', { visibleWhen: { voiceProvider: 'openai-compatible' } }),
    bf('openaiCompatibleApiKey', 'settings.voice.page.field.apiKey', 'secret', { visibleWhen: { voiceProvider: 'openai-compatible' } }),
    bf('openaiCompatibleTtsModel', 'settings.voice.page.field.model', 'text', { visibleWhen: { voiceProvider: 'openai-compatible' } }),
    bf('openaiCompatibleVoice', 'settings.voice.page.field.voice', 'text', { visibleWhen: { voiceProvider: 'openai-compatible' } }),
    bf('voice', 'settings.voice.volcengine.speaker', 'text', { visibleWhen: { voiceProvider: 'volcengine' } }),
    bf('resourceId', 'settings.voice.volcengine.resource', 'text', { visibleWhen: { voiceProvider: 'volcengine' } }),
    bf('speechRate', 'settings.voice.page.field.speechRate', 'number'),
    bf('speechPitch', 'settings.voice.page.field.speechPitch', 'number'),
    bf('speechVolume', 'settings.voice.page.field.speechVolume', 'number'),
    bf('ttsInputMode', 'settings.voice.page.field.ttsInputMode', 'text', { options: ['final', 'sanitized', 'raw', 'summarized'] }),
  ] },
  { label: 'settings.voice.page.section.speechRecognition', fields: [
    bf('dictationEnabled', 'settings.voice.page.field.enableVoiceInput', 'boolean'),
    bf('sttProvider', 'settings.voice.page.section.speechRecognition', 'text', { label: 'settings.voice.page.field.provider', options: ['volcengine', 'local', 'openai-compatible'] }),
    bf('sttLocalModel', 'settings.voice.page.field.model', 'text', { managed: true }),
    bf('sttServerUrl', 'settings.voice.page.field.serverUrl', 'text', { visibleWhen: { sttProvider: 'openai-compatible' } }),
    bf('sttApiKey', 'settings.voice.page.field.apiKey', 'secret', { visibleWhen: { sttProvider: 'openai-compatible' } }),
    bf('sttModel', 'settings.voice.page.field.model', 'text', { visibleWhen: { sttProvider: 'openai-compatible' } }),
    bf('sttLanguage', 'settings.voice.page.field.language', 'text', { visibleWhen: { sttProvider: 'openai-compatible' } }),
    bf('asrResourceId', 'settings.voice.volcengine.asrResource', 'text', { visibleWhen: { sttProvider: 'volcengine' } }),
    bf('asrContext', 'settings.voice.volcengine.asrContext', 'multiline', { visibleWhen: { sttProvider: 'volcengine' } }),
  ] },
  { label: 'settings.voice.volcengine.name', fields: [
    bf('apiKey', 'settings.voice.volcengine.name', 'secret', { label: 'settings.voice.page.field.apiKey', visibleWhen: { voiceProvider: 'volcengine', sttProvider: 'volcengine' } }),
  ] },
];

export const settingsBasicSections: readonly { page: 'sessions' | 'notifications' | 'behavior' | 'voice'; fields: readonly SettingsBasicField[] }[] = [
  { page: 'sessions', fields: [
    bf('showDeletionDialog', 'settings.yuri.defaults.field.showDeletionDialog', 'boolean'),
    bf('smallModelUseDefault', 'settings.yuri.defaults.smallModel.useDefault', 'boolean'),
    bf('smallModelOverride', 'settings.yuri.defaults.smallModel.overrideModel', 'model'),
  ] },
  { page: 'notifications', fields: [
    bf('nativeNotificationsEnabled', 'settings.notifications.page.delivery.enableLabel', 'boolean'),
    bf('notificationMode', 'settings.notifications.page.delivery.focusedLabel', 'text', { options: ['always', 'hidden-only'] }),
    bf('notifyOnCompletion', 'settings.notifications.page.events.completionLabel', 'boolean'),
    bf('notifyOnSubtasks', 'settings.notifications.page.events.subtaskLabel', 'boolean'),
    bf('notifyOnError', 'settings.notifications.page.events.errorLabel', 'boolean'),
    bf('notifyOnQuestion', 'settings.notifications.page.events.questionLabel', 'boolean'),
    bf('notifyOnPermission', 'settings.notifications.page.events.permissionLabel', 'boolean'),
    bf('notifyOnScheduledTasks', 'settings.notifications.page.events.scheduledTasksLabel', 'boolean'),
    bf('notifyOnAssistants', 'settings.notifications.page.events.assistantsLabel', 'boolean'),
    bf('notifyOnGoals', 'settings.notifications.page.events.goalsLabel', 'boolean'),
  ] },
  { page: 'behavior', fields: [
    bf('responseStyleEnabled', 'settings.behavior.page.responseStyle.enableAria', 'boolean'),
    bf('responseStylePreset', 'settings.behavior.page.responseStyle.preset', 'text', { options: ['concise', 'detailed', 'mentor', 'pushback', 'noFiller', 'matchEnergy', 'warmPeer', 'custom'] }),
    bf('responseStyleCustomInstructions', 'settings.behavior.page.responseStyle.customPlaceholder', 'multiline'),
  ] },
  { page: 'voice', fields: settingsVoiceGroups.flatMap(g => g.fields) },
];
export const settingsBasicFields = (page: string) => settingsBasicSections.find(s => s.page === page)?.fields || [];
export const settingsBasicTarget = (page: string, field: SettingsBasicField) => `${page}.${field.key}`;
