export type BuiltinSttProvider = 'local' | 'openai-compatible' | 'volcengine';
export type SttProvider = BuiltinSttProvider | `plugin:${string}`;

const BUILTIN_STT_PROVIDERS: readonly string[] = ['local', 'openai-compatible', 'volcengine'];
const PLUGIN_STT_PROVIDER_RE = /^plugin:[a-z0-9][a-z0-9._:-]{0,120}$/;

export function isPluginSttProvider(value: unknown): value is `plugin:${string}` {
    return typeof value === 'string' && PLUGIN_STT_PROVIDER_RE.test(value);
}

export function isValidSttProvider(value: unknown): value is SttProvider {
    return typeof value === 'string' && (BUILTIN_STT_PROVIDERS.includes(value) || isPluginSttProvider(value));
}

export type AsrProviderInfo = {
    id: SttProvider;
    name: string;
    description?: string;
    source: 'builtin' | 'plugin';
    pluginId?: string;
    streaming: boolean;
    available: boolean;
    configured: boolean;
    reason?: string;
    installUrl?: string;
};

export function parseAsrProviders(value: unknown): AsrProviderInfo[] {
    if (!Array.isArray(value)) return [];
    const out: AsrProviderInfo[] = [];
    for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const row = item as Record<string, unknown>;
        if (!isValidSttProvider(row.id) || typeof row.name !== 'string' || !row.name.trim()) continue;
        const rawInstallUrl = typeof row.installUrl === 'string' ? row.installUrl.trim() : '';
        out.push({
            id: row.id,
            name: row.name.trim(),
            ...(typeof row.description === 'string' && row.description.trim() ? { description: row.description.trim() } : {}),
            source: row.source === 'plugin' ? 'plugin' : 'builtin',
            ...(typeof row.pluginId === 'string' && row.pluginId.trim() ? { pluginId: row.pluginId.trim() } : {}),
            streaming: row.streaming !== false,
            available: row.available !== false,
            configured: row.configured !== false,
            ...(typeof row.reason === 'string' && row.reason.trim() ? { reason: row.reason.trim() } : {}),
            ...(rawInstallUrl && /^https?:\/\/\S+$/i.test(rawInstallUrl) ? { installUrl: rawInstallUrl } : {}),
        });
    }
    return out;
}

export type OnlineTtsProvider = 'volcengine';
export const ONLINE_TTS_PROVIDERS: readonly OnlineTtsProvider[] = ['volcengine'];
const LEGACY_TTS_PROVIDERS = new Set(['browser', 'local', 'say', 'openai', 'openai-compatible']);

export function normalizeVoiceProvider(value: unknown): OnlineTtsProvider | null {
    if (value === 'volcengine') return 'volcengine';
    if (typeof value === 'string' && LEGACY_TTS_PROVIDERS.has(value)) return 'volcengine';
    return null;
}

export const speechDefaults = {
    asrContext: 'The speaker is discussing software development and technical tasks with an AI assistant. Speech may mix Mandarin Chinese and English within the same sentence. The conversation may cover requirements, system design, implementation, debugging, testing, deployment, and maintenance. Common software engineering terms include alpha, beta, release, stable, version, build, branch, commit, merge, pull request, code review, bug, fix, hotfix, patch, refactor, rollback, deploy, CI/CD, API, SDK, and CLI. Technical terms, product names, acronyms, and code identifiers may be spoken in English within otherwise Chinese sentences.',
    showMessageTTSButtons: false,
    voiceProvider: 'volcengine' as OnlineTtsProvider | 'browser' | 'local' | 'openai' | 'openai-compatible' | 'say',
    speechRate: 1, speechPitch: 1, speechVolume: 1,
    ttsInputMode: 'final' as 'final' | 'sanitized' | 'raw' | 'summarized',
    sayVoice: 'Samantha', localTtsVoiceId: 0, browserVoice: '',
    openaiVoice: 'nova', openaiApiKey: '', openaiApiKeyConfigured: false,
    openaiCompatibleUrl: '', openaiCompatibleApiKey: '', openaiCompatibleApiKeyConfigured: false,
    openaiCompatibleVoice: 'af_sky', openaiCompatibleTtsModel: 'kokoro',
    dictationEnabled: false,
    sttProvider: 'local' as SttProvider,
    sttServerUrl: 'http://localhost:8001/v1', sttApiKey: '', sttApiKeyConfigured: false,
    sttModel: 'deepdml/faster-whisper-large-v3-turbo-ct2', sttLocalModel: 'parakeet-tdt-0.6b-v2-int8', sttLanguage: '',
    summarizeMessageTTS: false, summarizeVoiceConversation: false, summarizeCharacterThreshold: 200, summarizeMaxLength: 500,
    configured: false, apiKey: '', voice: 'zh_female_vv_uranus_bigtts', resourceId: 'seed-tts-2.0', asrResourceId: 'volc.seedasr.sauc.duration',
};

export type SpeechSettings = typeof speechDefaults;
export type SpeechSettingsPatch = Partial<Omit<SpeechSettings, 'configured' | 'openaiApiKeyConfigured' | 'openaiCompatibleApiKeyConfigured' | 'sttApiKeyConfigured'>>;

export const speechSecretFields = new Set(['apiKey', 'openaiApiKey', 'openaiCompatibleApiKey', 'sttApiKey']);

export function parseSpeechSettings(value: unknown): SpeechSettings {
    if (!value || typeof value !== 'object') throw new Error('Invalid speech settings');
    const record = value as Record<string, unknown>;
    const result = { ...speechDefaults };
    for (const key of Object.keys(speechDefaults) as Array<keyof SpeechSettings>) {
        if (speechSecretFields.has(key)) continue;
        if (key === 'asrContext' && record[key] === undefined) { result.asrContext = ''; continue; }
        if (typeof record[key] !== typeof speechDefaults[key]) throw new Error('Invalid speech settings');
        Object.assign(result, { [key]: record[key] });
    }
    const normalizedVoiceProvider = normalizeVoiceProvider(result.voiceProvider);
    if (!normalizedVoiceProvider
        || !isValidSttProvider(result.sttProvider)
        || !['final', 'sanitized', 'raw', 'summarized'].includes(result.ttsInputMode)) throw new Error('Invalid speech settings');
    result.voiceProvider = normalizedVoiceProvider;
    return result;
}
