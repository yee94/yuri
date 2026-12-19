import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GatewayRouter } from '../../core/router.ts';
import type { ConfigLocations } from '../../plugins/config-files.ts';
import type { DialUpstreamSocket } from '../realtime/upstream-ws.ts';
import { body, fail, json, route, text, type Body } from '../workspace/http.ts';
import {
  createAsrPluginRegistry,
  isPluginSttProviderId,
  type AsrProviderDescriptor,
  type YuriAsrProviderDefinition,
} from './asr-plugins.ts';
import { createDictationWsHandler } from './dictation-ws.ts';

const execFileAsync = promisify(execFile);
const VOLCENGINE = 'https://openspeech.bytedance.com';
const VOLCENGINE_TTS_WS_ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/tts/bidirection';
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const LEGACY_VOICE_PROVIDERS = new Set(['browser', 'local', 'say', 'openai', 'openai-compatible']);
export const ONLINE_TTS_PROVIDERS = ['volcengine'] as const;
export type OnlineTtsProvider = (typeof ONLINE_TTS_PROVIDERS)[number];

export interface TtsDirectStreamTicket {
  readonly transport: 'volcengine-direct';
  readonly provider: OnlineTtsProvider;
  readonly endpoint: string;
  readonly token: string;
  readonly appId: string;
  readonly expiresAt: number;
  readonly resourceId: string;
  readonly voice: string;
  /** Baseline synthesis rate sent to the provider (always 1.0; client performs pitch-preserving time-stretch). */
  readonly speed: number;
  /** Persisted user playback rate applied locally by the client audio engine. */
  readonly playbackRate: number;
  readonly pitch: number;
  readonly volume: number;
  readonly audioFormat: {
    readonly codec: 'pcm16le';
    readonly sampleRate: 24000;
    readonly channels: 1;
  };
}

interface TtsDirectTicketProvider {
  readonly id: OnlineTtsProvider;
  readonly name: string;
  readonly isConfigured: (saved: SpeechSettings) => boolean;
  readonly mintTicket: (saved: SpeechSettings, signal: AbortSignal) => Promise<TtsDirectStreamTicket>;
}

const defaults = {
  apiKey: '', voice: 'zh_female_vv_uranus_bigtts', resourceId: 'seed-tts-2.0', asrResourceId: 'volc.seedasr.sauc.duration',
  asrContext: '', showMessageTTSButtons: false, voiceProvider: 'volcengine', speechRate: 1, speechPitch: 1, speechVolume: 1,
  ttsInputMode: 'final', sayVoice: 'Samantha', localTtsVoiceId: 0, browserVoice: '', openaiVoice: 'nova', openaiApiKey: '',
  openaiCompatibleUrl: '', openaiCompatibleApiKey: '', openaiCompatibleVoice: 'af_sky', openaiCompatibleTtsModel: 'kokoro',
  dictationEnabled: false, sttProvider: 'local', sttServerUrl: 'http://localhost:8001/v1', sttApiKey: '',
  sttModel: 'deepdml/faster-whisper-large-v3-turbo-ct2', sttLocalModel: 'parakeet-tdt-0.6b-v2-int8', sttLanguage: '',
  summarizeMessageTTS: false, summarizeVoiceConversation: false, summarizeCharacterThreshold: 200, summarizeMaxLength: 500,
};
export type SpeechSettings = typeof defaults;

const enums: Record<string, string[]> = {
  voiceProvider: ['browser', 'local', 'openai', 'openai-compatible', 'say', 'volcengine'],
  sttProvider: ['local', 'openai-compatible', 'volcengine'],
  ttsInputMode: ['final', 'sanitized', 'raw', 'summarized'],
};
const ranges: Record<string, [number, number]> = {
  speechRate: [0.5, 2], speechPitch: [0.5, 2], speechVolume: [0, 1], localTtsVoiceId: [0, 10000],
  summarizeCharacterThreshold: [50, 2000], summarizeMaxLength: [50, 2000],
};
const requiredStrings = new Set(['voice', 'resourceId', 'asrResourceId']);

function normalizeVoiceProvider(provider: string): OnlineTtsProvider {
  return LEGACY_VOICE_PROVIDERS.has(provider) ? 'volcengine' : 'volcengine';
}

function normalizePatch(value: unknown): Partial<SpeechSettings> {
  const invalid = () => new TypeError('Invalid speech settings');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const patch: Body = {};
  for (const [field, fallback] of Object.entries(defaults)) {
    if (!Object.hasOwn(value, field)) continue;
    const input = (value as Body)[field];
    if (typeof input !== typeof fallback) throw invalid();
    if (typeof input === 'string') {
      const forbidden = field === 'asrContext' ? /\0/ : /[\r\n\0]/;
      if (input.length > (field === 'asrContext' ? 2000 : 4096) || forbidden.test(input)) throw invalid();
      if (requiredStrings.has(field) && !input.trim()) throw invalid();
    }
    if (enums[field]) {
      const valid = enums[field].includes(input as string) || (field === 'sttProvider' && isPluginSttProviderId(input));
      if (!valid) throw invalid();
    }
    const range = ranges[field];
    if (range && !((input as number) >= range[0] && (input as number) <= range[1])) throw invalid();
    patch[field] =
      field === 'voiceProvider'
        ? normalizeVoiceProvider((input as string).trim())
        : typeof input === 'string'
          ? input.trim()
          : input;
  }
  return patch as Partial<SpeechSettings>;
}

export function createSpeechSettingsStore(dataDir: string) {
  const directory = path.join(dataDir, 'speech');
  const file = path.join(directory, 'settings.json');
  const readOptional = (target: string) => {
    try {
      return normalizePatch(JSON.parse(fs.readFileSync(target, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // Never replace an unreadable persisted configuration with defaults.
      throw new Error('Unable to read speech settings');
    }
  };
  const read = (): SpeechSettings => ({
    ...defaults,
    ...(readOptional(file) ?? { ...readOptional(path.join(dataDir, 'settings.json')), ...readOptional(path.join(directory, 'volcengine.json')) }),
  });
  const publicView = ({ apiKey, openaiApiKey, openaiCompatibleApiKey, sttApiKey, ...preferences }: SpeechSettings) => ({
    ...preferences,
    configured: Boolean(apiKey),
    openaiApiKeyConfigured: Boolean(openaiApiKey),
    openaiCompatibleApiKeyConfigured: Boolean(openaiCompatibleApiKey),
    sttApiKeyConfigured: Boolean(sttApiKey),
  });
  const save = (patch: unknown) => {
    const next = { ...read(), ...normalizePatch(patch) };
    const temporary = `${file}.${randomUUID()}.tmp`;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    try {
      fs.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return publicView(next);
  };
  return { read, save, publicView: () => publicView(read()) };
}

export function normalizeCustomOpenAIBaseURL(value: string, env: NodeJS.ProcessEnv, desktop: boolean): { value?: string; error?: string } {
  if (!value.trim()) return {};
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return { error: 'Custom server URL is invalid' };
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return { error: 'Custom server URL must use http or https' };
  if (parsed.username || parsed.password) return { error: 'Custom server URL must not include credentials' };
  const flag = env.YURI_ALLOW_REMOTE_OPENAI_COMPAT_URLS?.trim().toLowerCase();
  const allowRemote = flag ? flag === '1' || flag === 'true' : desktop;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!allowRemote && !['localhost', '127.0.0.1', '::1', 'host.docker.internal'].includes(host)) {
    return { error: 'Remote custom server URLs are disabled. Set YURI_ALLOW_REMOTE_OPENAI_COMPAT_URLS=true to allow this host.' };
  }
  return { value: `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}` };
}

export function sanitizeForTTS(value: string): string {
  return value
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[(?:\\.|[^\]\\])*\]\((?:\\.|[^()\\]|\((?:\\.|[^()\\])*\))*\)/g, ' ')
    .replace(/[*_~`#]/g, '')
    .replace(/^\s*[$#>]\s*/gm, '')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?[ \t]*$/gm, '')
    .replace(/^[ \t]*\|[ \t]*:?-{1,}:?[ \t]*\|[ \t]*$/gm, '')
    .replace(/^[ \t]*(?:[-=*_\u2014\u2015\u2500\u2501\u2550\u00b7\u2022][ \t]*){3,}$/gm, '')
    .replace(/[|&;<>]/g, ' ')
    .replace(/\\/g, '')
    .replace(/[\[\]{}()]/g, '')
    .replace(/["']/g, '')
    .replace(/https?:\/\/[^\s]+/g, ' a link ')
    .replace(/\/[\w\-./]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const sanitizeForNote = (value: string) =>
  value
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__|\*|_)(.*?)\1/g, '$2')
    .replace(/\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

async function boundedBytes(response: Response): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_AUDIO_BYTES) throw new Error('Speech response exceeds the audio size limit');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export interface VoiceDeps {
  readonly dataDir: string;
  readonly desktop: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl: typeof fetch;
  readonly dial?: DialUpstreamSocket;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly cwd?: string;
  readonly configLocations?: () => ConfigLocations;
  readonly initialAsrPlugins?: ReadonlyArray<{ pluginId: string; definition: YuriAsrProviderDefinition }>;
  readonly onSpeechSettingsChanged?: () => void;
}

export function createVoiceService(deps: VoiceDeps) {
  const settings = createSpeechSettingsStore(deps.dataDir);
  const asrPlugins = createAsrPluginRegistry({
    dataDir: deps.dataDir,
    env: deps.env,
    fetchImpl: deps.fetchImpl,
    dial: deps.dial,
    platform: deps.platform,
    home: deps.home,
    cwd: deps.cwd,
    configLocations: deps.configLocations,
    initialProviders: deps.initialAsrPlugins,
  });
  const platform = deps.platform ?? process.platform;
  const noStore = { 'Cache-Control': 'no-store' };

  const notifyChanged = () => {
    try {
      deps.onSpeechSettingsChanged?.();
    } catch {
      // Event broadcast failure must not fail persisted settings writes.
    }
  };

  async function buildSttProviders(saved: SpeechSettings): Promise<AsrProviderDescriptor[]> {
    const builtins: AsrProviderDescriptor[] = [
      {
        id: 'volcengine',
        name: 'Volcengine',
        source: 'builtin',
        streaming: true,
        available: true,
        configured: Boolean(saved.apiKey),
      },
      {
        id: 'openai-compatible',
        name: 'OpenAI-compatible',
        source: 'builtin',
        streaming: true,
        available: true,
        configured: Boolean(saved.sttServerUrl.trim()),
      },
      {
        id: 'local',
        name: 'Local',
        source: 'builtin',
        streaming: true,
        available: false,
        configured: false,
        reason: 'local_unsupported',
      },
    ];
    const plugins = await asrPlugins.listDescriptors();
    return [...builtins, ...plugins];
  }

  async function publicSettingsView() {
    const saved = settings.read();
    const sttProviders = await buildSttProviders(saved);
    const ttsProviders = Object.values(directTtsProviders).map((provider) => ({
      id: provider.id,
      name: provider.name,
      streaming: true,
      available: true,
      configured: provider.isConfigured(saved),
    }));
    return {
      ...settings.publicView(),
      ttsProviders,
      sttProviders,
      sttPluginRevision: asrPlugins.getRevision(),
    };
  }

  const volcengineHeaders = (apiKey: string, resourceId: string) => ({
    'Content-Type': 'application/json',
    'X-Api-Key': apiKey,
    'X-Api-Resource-Id': resourceId,
    'X-Api-Request-Id': randomUUID(),
  });

  async function synthesizeVolcengine(input: string, saved: SpeechSettings, signal: AbortSignal) {
    const response = await deps.fetchImpl(`${VOLCENGINE}/api/v3/tts/unidirectional`, {
      method: 'POST',
      headers: volcengineHeaders(saved.apiKey, saved.resourceId),
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      body: JSON.stringify({
        user: { uid: 'yuri' },
        req_params: {
          text: input,
          speaker: saved.voice,
          audio_params: { format: 'mp3', sample_rate: 24000, speech_rate: Math.round((saved.speechRate - 1) * 100) },
        },
      }),
    });
    if (!response.ok) throw fail(502, 'speech_failed', `Volcengine HTTP ${response.status}; check the speech API Key and enabled service`);
    const audio: Buffer[] = [];
    let finished = false;
    for (const line of (await boundedBytes(response)).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const item = JSON.parse(line) as { code: number; data?: string };
      if (item.code !== 0 && item.code !== 20000000) throw fail(502, 'speech_failed', `Volcengine TTS failed (code ${Number(item.code) || 'unknown'})`);
      if (item.data) audio.push(Buffer.from(item.data, 'base64'));
      if (item.code === 20000000) {
        finished = true;
        break;
      }
    }
    if (!finished || !audio.length) throw fail(502, 'speech_failed', 'Volcengine audio response ended before synthesis completed');
    return Buffer.concat(audio);
  }

  async function speak(input: string, signal: AbortSignal): Promise<Response> {
    const saved = settings.read();
    const headers = { 'X-Speech-Pitch': String(saved.speechPitch), 'X-Speech-Volume': String(saved.speechVolume), 'Cache-Control': 'no-store' };
    if (!input) throw fail(400, 'validation_error', 'Text is required');
    if (input.length > 10_000) throw fail(400, 'validation_error', 'Speech text must contain 1–10000 characters');
    if (saved.voiceProvider === 'volcengine') {
      if (!saved.apiKey) throw fail(400, 'validation_error', 'Volcengine speech API Key is required');
      return new Response(new Uint8Array(await synthesizeVolcengine(input, saved, signal)), { headers: { ...headers, 'Content-Type': 'audio/mpeg' } });
    }
    if (saved.voiceProvider !== 'openai' && saved.voiceProvider !== 'openai-compatible') {
      throw fail(400, 'validation_error', 'Select a server speech provider in Voice settings');
    }
    const compatible = saved.voiceProvider === 'openai-compatible';
    const base = normalizeCustomOpenAIBaseURL(compatible ? saved.openaiCompatibleUrl : '', deps.env, deps.desktop);
    if (base.error) throw fail(400, 'validation_error', base.error);
    // The environment key is only ever sent to OpenAI itself, never to a custom server.
    const apiKey = (compatible ? saved.openaiCompatibleApiKey : saved.openaiApiKey) || (base.value ? '' : deps.env.OPENAI_API_KEY ?? '');
    if (!apiKey && !base.value) throw fail(503, 'tts_unavailable', 'TTS service not available. Provide an API key or a custom server URL.');
    const response = await deps.fetchImpl(`${base.value ?? 'https://api.openai.com/v1'}/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        model: compatible ? saved.openaiCompatibleTtsModel : 'gpt-4o-mini-tts',
        voice: compatible ? saved.openaiCompatibleVoice : saved.openaiVoice,
        input,
        speed: saved.speechRate,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    if (!response.ok) throw fail(502, 'speech_failed', `Speech provider returned HTTP ${response.status}`);
    return new Response(new Uint8Array(await boundedBytes(response)), {
      headers: { ...headers, 'Content-Type': response.headers.get('content-type') ?? 'audio/mpeg' },
    });
  }

  async function say(input: string): Promise<Response> {
    if (!input) throw fail(400, 'validation_error', 'Text is required');
    if (platform !== 'darwin') throw fail(503, 'say_unavailable', 'macOS say command not available on this platform');
    const saved = settings.read();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-say-'));
    const output = path.join(directory, 'speech.m4a');
    try {
      // `--` keeps text beginning with a dash from being parsed as an option.
      await execFileAsync('say', ['-v', saved.sayVoice, '-r', String(Math.round(100 + (saved.speechRate - 0.5) * 200)), '-o', output, '--data-format=aac', '--', input]);
      return new Response(new Uint8Array(fs.readFileSync(output)), { headers: { 'Content-Type': 'audio/mp4' } });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  async function transcribe(request: Request): Promise<Response> {
    const mime = (request.headers.get('content-type') ?? '').split(',')[0]!.trim();
    const audio = Buffer.from(await request.arrayBuffer());
    if (!mime.startsWith('audio/') || !audio.length) throw fail(400, 'validation_error', 'Audio data is required');
    if (audio.length > 20 * 1024 * 1024) throw fail(413, 'payload_too_large', 'Audio exceeds 20 MB');
    const saved = settings.read();
    if (isPluginSttProviderId(saved.sttProvider)) {
      try {
        const result = await asrPlugins.transcribeAudio(saved.sttProvider, {
          audio,
          contentType: mime,
          ...(saved.sttLanguage ? { language: saved.sttLanguage } : {}),
        });
        return json({ transcript: result.transcript ?? '' });
      } catch (error) {
        const status = (error as { status?: number }).status;
        throw fail(
          status && status >= 400 && status < 600 ? status : 502,
          'transcription_failed',
          error instanceof Error ? error.message : 'ASR plugin transcription failed',
        );
      }
    }
    if (saved.sttProvider === 'volcengine') {
      if (!saved.apiKey) throw fail(400, 'validation_error', 'Volcengine speech API Key is required');
      const response = await deps.fetchImpl(`${VOLCENGINE}/api/v3/auc/bigmodel/recognize/flash`, {
        method: 'POST',
        headers: { ...volcengineHeaders(saved.apiKey, 'volc.bigasr.auc_turbo'), 'X-Api-Sequence': '-1' },
        body: JSON.stringify({ user: { uid: 'yuri' }, audio: { data: audio.toString('base64') }, request: { model_name: 'bigmodel', enable_itn: true, enable_punc: true } }),
        signal: AbortSignal.timeout(60_000),
      });
      const status = response.headers.get('x-api-status-code');
      if (status === '20000003') return json({ transcript: '' });
      if (!response.ok || status !== '20000000') throw fail(502, 'transcription_failed', 'Volcengine ASR failed; check API Key and permissions');
      return json({ transcript: ((await response.json()) as { result?: { text?: string } }).result?.text ?? '' });
    }
    if (saved.sttProvider !== 'openai-compatible' || !saved.sttServerUrl) {
      throw fail(400, 'validation_error', 'Configure a file transcription provider in Voice settings');
    }
    const base = normalizeCustomOpenAIBaseURL(saved.sttServerUrl, deps.env, deps.desktop);
    if (!base.value) throw fail(400, 'validation_error', base.error ?? 'Custom server URL is invalid');
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(audio)], { type: mime }), `audio.${mime.split('/')[1]?.split(';')[0] || 'webm'}`);
    form.set('model', saved.sttModel);
    if (saved.sttLanguage) form.set('language', saved.sttLanguage);
    const response = await deps.fetchImpl(`${base.value}/audio/transcriptions`, {
      method: 'POST',
      headers: saved.sttApiKey ? { Authorization: `Bearer ${saved.sttApiKey}` } : {},
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw fail(502, 'transcription_failed', `Transcription provider returned HTTP ${response.status}`);
    return json({ transcript: ((await response.json()) as { text?: string }).text ?? '' });
  }

  async function mintVolcengineSts(apiKey: string, signal: AbortSignal): Promise<{ token: string; appId: string; expiresAt: number }> {
    const response = await deps.fetchImpl(`${VOLCENGINE}/api/v1/sts/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
      body: JSON.stringify({ duration: 300 }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error('exchange failed');
    const token = ((await response.json()) as { jwt_token?: string }).jwt_token ?? '';
    const { aud, exp } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (!Array.isArray(aud) || aud.length !== 1 || !Number.isInteger(exp) || exp <= now + 10 || exp > now + 360) throw new Error('invalid ticket');
    return { token, appId: aud[0], expiresAt: exp * 1000 };
  }

  // Extensible registry of online direct-stream TTS providers.
  // Each provider exchanges host credentials for a short-lived client ticket; audio streams directly to the client.
  const directTtsProviders: Record<OnlineTtsProvider, TtsDirectTicketProvider> = {
    volcengine: {
      id: 'volcengine',
      name: 'Volcengine',
      isConfigured: (saved) => Boolean(saved.apiKey),
      mintTicket: async (saved, signal) => {
        if (!saved.apiKey) throw fail(400, 'validation_error', 'Volcengine speech API Key is required');
        try {
          const sts = await mintVolcengineSts(saved.apiKey, signal);
          return {
            transport: 'volcengine-direct',
            provider: 'volcengine',
            endpoint: VOLCENGINE_TTS_WS_ENDPOINT,
            token: sts.token,
            appId: sts.appId,
            expiresAt: sts.expiresAt,
            resourceId: saved.resourceId,
            voice: saved.voice,
            speed: 1,
            playbackRate: saved.speechRate,
            pitch: 1,
            volume: 1,
            audioFormat: { codec: 'pcm16le', sampleRate: 24000, channels: 1 },
          };
        } catch (error) {
          if (error && typeof error === 'object' && 'status' in error) throw error;
          throw fail(502, 'speech_session_failed', 'Unable to create speech session');
        }
      },
    },
  };

  async function session(input: Body, signal: AbortSignal): Promise<Response> {
    const kind = input.kind;
    if (kind !== 'asr' && kind !== 'tts') throw fail(400, 'validation_error', 'Invalid speech session kind');
    const saved = settings.read();
    if (kind === 'tts') {
      const providerId = normalizeVoiceProvider(saved.voiceProvider);
      const provider = directTtsProviders[providerId];
      if (!provider) throw fail(400, 'validation_error', 'Unsupported TTS provider');
      const ticket = await provider.mintTicket(saved, signal);
      return json(ticket, 200, noStore);
    }
    const activeProvider = saved.sttProvider;
    if (isPluginSttProviderId(activeProvider)) {
      const requestedProvider = typeof input.provider === 'string' && input.provider.trim() ? input.provider.trim() : null;
      if (requestedProvider && requestedProvider !== activeProvider) {
        throw fail(409, 'speech_settings_changed', 'Selected ASR provider does not match active Host settings');
      }
      let direct;
      try {
        direct = await asrPlugins.issueDirectSession(activeProvider, {
          forceRefresh: input.forceRefresh === true,
          ...(saved.sttLanguage ? { language: saved.sttLanguage } : {}),
        });
      } catch (error) {
        throw fail(
          502,
          'speech_session_failed',
          error instanceof Error && error.message ? error.message : 'Unable to issue direct ASR plugin session',
        );
      }
      if (!direct) {
        throw fail(
          422,
          'asr_direct_unsupported',
          `ASR plugin "${activeProvider}" does not support direct streaming or has invalid upstream origins; update the plugin`,
        );
      }
      return json({
        transport: 'plugin-direct',
        providerId: direct.providerId,
        driverHash: direct.driverHash,
        audioFormat: direct.audioFormat,
        expiresAt: direct.expiresAt,
        allowedOrigins: direct.allowedOrigins,
        ticket: direct.ticket,
      }, 200, noStore);
    }
    if (activeProvider !== 'volcengine') return json({ transport: 'host' }, 200, noStore);
    if (!saved.apiKey) throw fail(400, 'validation_error', 'Volcengine speech API Key is required');
    try {
      const sts = await mintVolcengineSts(saved.apiKey, signal);
      return json({
        transport: 'volcengine-direct',
        token: sts.token,
        appId: sts.appId,
        expiresAt: sts.expiresAt,
        resourceId: saved.asrResourceId,
        asrContext: saved.asrContext,
      }, 200, noStore);
    } catch {
      throw fail(502, 'speech_session_failed', 'Unable to create speech session');
    }
  }

  // Local ASR/TTS models belong to the NSH client; the gateway ships no local inference.
  const localUnavailable = () =>
    json({ error: 'Local speech models are provided by the native client', retryable: false, reasonCode: 'local_unsupported' }, 503);

  function register(router: GatewayRouter) {
    for (const pattern of ['/api/voice/settings', '/api/voice/volcengine']) {
      router.get(pattern, route(async () => json(await publicSettingsView(), 200, noStore)));
      router.put(pattern, route(async (ctx) => {
        const patch = await body(ctx);
        try {
          if (typeof patch.sttProvider === 'string' && isPluginSttProviderId(patch.sttProvider)) {
            await asrPlugins.ensureLoaded();
            if (!asrPlugins.has(patch.sttProvider)) {
              throw fail(400, 'validation_error', `ASR plugin provider "${patch.sttProvider}" is not installed`);
            }
          }
          settings.save(patch);
          notifyChanged();
          return json(await publicSettingsView(), 200, noStore);
        } catch (error) {
          if (error instanceof TypeError) throw fail(400, 'validation_error', 'Invalid speech settings');
          throw error;
        }
      }));
    }

    router.get('/api/voice/asr-plugins', route(async () => {
      const saved = settings.read();
      const providers = await asrPlugins.listDescriptors();
      const configs = Object.fromEntries(providers.map((p) => [p.id, asrPlugins.getPublicConfig(p.id)]));
      return json({
        activeProvider: saved.sttProvider,
        dictationEnabled: saved.dictationEnabled,
        platform,
        providers,
        configs,
        loadErrors: asrPlugins.getLoadErrors(),
        revision: asrPlugins.getRevision(),
      }, 200, noStore);
    }));

    router.post('/api/voice/asr-plugins/reload', route(async () => {
      await asrPlugins.reload();
      notifyChanged();
      const saved = settings.read();
      const providers = await asrPlugins.listDescriptors();
      return json({
        activeProvider: saved.sttProvider,
        dictationEnabled: saved.dictationEnabled,
        platform,
        providers,
        loadErrors: asrPlugins.getLoadErrors(),
        revision: asrPlugins.getRevision(),
      }, 200, noStore);
    }));

    router.get('/api/voice/asr-plugins/:providerId/driver', route(async (ctx) => {
      const providerId = decodeURIComponent(ctx.params.providerId ?? '');
      const driver = await asrPlugins.getClientDriver(providerId);
      if (!driver) throw fail(404, 'not_found', `No client direct driver for ASR provider: ${providerId}`);
      const etag = `"${driver.hash}"`;
      const inm = ctx.request.headers.get('if-none-match')?.trim();
      if (inm === etag || inm === driver.hash) {
        return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'private, max-age=3600' } });
      }
      return json(driver, 200, { ETag: etag, 'Cache-Control': 'private, max-age=3600' });
    }));

    router.get('/api/voice/asr-plugins/:providerId/config', route(async (ctx) => {
      const providerId = decodeURIComponent(ctx.params.providerId ?? '');
      const descriptor = await asrPlugins.getDescriptor(providerId);
      if (!descriptor) throw fail(404, 'not_found', `Unknown ASR plugin provider: ${providerId}`);
      return json({
        provider: descriptor,
        config: asrPlugins.getPublicConfig(providerId),
        revision: asrPlugins.getRevision(),
      }, 200, noStore);
    }));

    router.put('/api/voice/asr-plugins/:providerId/config', route(async (ctx) => {
      const providerId = decodeURIComponent(ctx.params.providerId ?? '');
      const patch = await body(ctx);
      try {
        const config = await asrPlugins.saveConfig(providerId, patch);
        notifyChanged();
        const descriptor = await asrPlugins.getDescriptor(providerId);
        return json({
          provider: descriptor,
          config,
          revision: asrPlugins.getRevision(),
        }, 200, noStore);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 404) throw fail(404, 'not_found', (error as Error).message);
        if (error instanceof TypeError) throw fail(400, 'validation_error', error.message);
        throw error;
      }
    }));

    // Official GUI-plugin-compatible RPC endpoint (`POST /api/rpc/yuri.asr/:method`),
    // allowed across Desktop, iOS, Android, and Web GUI plugin WebViews without widening allowlists.
    // Follows @opencode/protocol RpcGroup wire envelope: request `{ input }`, response `{ output }`.
    router.post('/api/rpc/yuri.asr/:method', route(async (ctx) => {
      const method = ctx.params.method ?? '';
      const raw = await body(ctx).catch(() => ({} as Body));
      const input: Body = (raw && typeof raw === 'object' && 'input' in raw && raw.input && typeof raw.input === 'object')
        ? (raw.input as Body)
        : raw;
      const rpcOk = (output: unknown) => json({ output }, 200, noStore);
      if (method === 'list') {
        const saved = settings.read();
        const sttProviders = await buildSttProviders(saved);
        const pluginProviders = sttProviders.filter((p) => p.source === 'plugin');
        const configs = Object.fromEntries(pluginProviders.map((p) => [p.id, asrPlugins.getPublicConfig(p.id)]));
        return rpcOk({
          activeProvider: saved.sttProvider,
          dictationEnabled: saved.dictationEnabled,
          platform,
          providers: sttProviders,
          configs,
          loadErrors: asrPlugins.getLoadErrors(),
          revision: asrPlugins.getRevision(),
        });
      }
      if (method === 'getConfig') {
        const providerId = typeof input.providerId === 'string' ? input.providerId.trim() : '';
        const descriptor = await asrPlugins.getDescriptor(providerId);
        if (!descriptor) throw fail(404, 'not_found', `Unknown ASR plugin provider: ${providerId}`);
        return rpcOk({ provider: descriptor, config: asrPlugins.getPublicConfig(providerId), revision: asrPlugins.getRevision() });
      }
      if (method === 'saveConfig') {
        const providerId = typeof input.providerId === 'string' ? input.providerId.trim() : '';
        const patch = input.config && typeof input.config === 'object' ? input.config : {};
        try {
          const config = await asrPlugins.saveConfig(providerId, patch);
          if (input.activate === true) {
            settings.save({ sttProvider: providerId, dictationEnabled: true });
          }
          notifyChanged();
          const descriptor = await asrPlugins.getDescriptor(providerId);
          const saved = settings.read();
          return rpcOk({
            provider: descriptor,
            config,
            activeProvider: saved.sttProvider,
            dictationEnabled: saved.dictationEnabled,
            revision: asrPlugins.getRevision(),
          });
        } catch (error) {
          const status = (error as { status?: number }).status;
          if (status === 404) throw fail(404, 'not_found', (error as Error).message);
          if (error instanceof TypeError) throw fail(400, 'validation_error', error.message);
          throw error;
        }
      }
      if (method === 'activate') {
        const providerId = typeof input.providerId === 'string' ? input.providerId.trim() : '';
        const enableDictation = input.dictationEnabled === undefined ? true : Boolean(input.dictationEnabled);
        if (isPluginSttProviderId(providerId)) {
          await asrPlugins.ensureLoaded();
          if (!asrPlugins.has(providerId)) {
            throw fail(404, 'not_found', `ASR plugin provider "${providerId}" is not installed`);
          }
        }
        try {
          settings.save({ sttProvider: providerId, dictationEnabled: enableDictation });
          notifyChanged();
          return rpcOk(await publicSettingsView());
        } catch (error) {
          if (error instanceof TypeError) throw fail(400, 'validation_error', 'Invalid ASR provider');
          throw error;
        }
      }
      if (method === 'reload') {
        await asrPlugins.reload();
        notifyChanged();
        const saved = settings.read();
        const providers = await buildSttProviders(saved);
        return rpcOk({
          activeProvider: saved.sttProvider,
          dictationEnabled: saved.dictationEnabled,
          platform,
          providers,
          loadErrors: asrPlugins.getLoadErrors(),
          revision: asrPlugins.getRevision(),
        });
      }
      throw fail(404, 'not_found', `Unknown yuri.asr RPC method: ${method}`);
    }));
    router.post('/api/voice/token', route(() =>
      deps.env.OPENAI_API_KEY
        ? json({ allowed: true, provider: 'openai', message: 'OpenAI TTS is available' })
        : json({ allowed: false, error: 'OpenAI voice service not configured. Set OPENAI_API_KEY environment variable.' }, 503),
    ));
    router.post('/api/voice/session', route(async (ctx) => session(await body(ctx), ctx.request.signal)));
    router.get('/api/tts/status', route(() => {
      const saved = settings.read();
      const provider = directTtsProviders[normalizeVoiceProvider(saved.voiceProvider)];
      const available = Boolean(provider?.isConfigured(saved));
      return json({ available, provider: provider?.id ?? 'volcengine', voices: [] });
    }));
    router.post('/api/tts/speak', route(async (ctx) => speak(text((await body(ctx)).text), ctx.request.signal)));
    router.get('/api/tts/say/status', route(async () => {
      if (platform !== 'darwin') return json({ available: false, voices: [], reason: 'Not macOS' });
      try {
        const { stdout } = await execFileAsync('say', ['-v', '?']);
        const voices = stdout.split('\n').flatMap((line) => {
          const match = line.match(/^(.+?)\s+([a-z]{2}[_-][A-Z0-9]+)\s+#/);
          return match ? [{ name: match[1]!.trim(), locale: match[2]! }] : [];
        });
        return json({ available: true, voices });
      } catch {
        return json({ available: false, voices: [], reason: 'say command unavailable' });
      }
    }));
    router.post('/api/tts/say/speak', route(async (ctx) => say(text((await body(ctx)).text))));
    router.post('/api/stt/transcribe', route((ctx) => transcribe(ctx.request)));
    router.post('/api/text/summarize', route(async (ctx) => {
      const input = await body(ctx);
      if (!text(input.text)) throw fail(400, 'validation_error', 'Text is required');
      const sanitize = input.mode === 'note' ? sanitizeForNote : sanitizeForTTS;
      return json({ summary: sanitize(input.text as string), summarized: false, reason: 'Model-backed summarization is retired' });
    }));
    router.get('/api/dictation/status', route(async (ctx) => {
      const provider = ctx.query.get('provider') || settings.read().sttProvider;
      const saved = settings.read();
      if (isPluginSttProviderId(provider)) {
        const descriptor = await asrPlugins.getDescriptor(provider);
        return json({
          provider,
          available: Boolean(descriptor?.available && descriptor?.configured),
          models: [],
          ttsModels: [],
          ...(descriptor && !descriptor.available ? { reasonCode: descriptor.reason ?? 'asr_plugin_unavailable' } : {}),
          ...(descriptor && descriptor.available && !descriptor.configured ? { reasonCode: 'stt_not_configured' } : {}),
          ...(!descriptor ? { reasonCode: 'asr_plugin_not_found' } : {}),
        });
      }
      const available =
        provider === 'volcengine' ? Boolean(saved.apiKey) : provider === 'openai-compatible' ? Boolean(saved.sttServerUrl) : false;
      return json({ provider, available, models: [], ttsModels: [], ...(provider === 'local' ? { reasonCode: 'local_unsupported' } : {}) });
    }));
    router.get('/api/dictation/models', route(() => json({ models: [] })));
    router.post('/api/dictation/models/:modelId/download', route(localUnavailable));
    router.delete('/api/dictation/models/:modelId', route(localUnavailable));
    router.post('/api/dictation/tts/speak', route(async (ctx) => {
      const input = text((await body(ctx)).text);
      return settings.read().voiceProvider === 'local' ? localUnavailable() : speak(input, ctx.request.signal);
    }));
    router.ws('/api/dictation/ws', createDictationWsHandler({
      readSettings: () => settings.read(),
      normalizeBaseUrl: (url) => normalizeCustomOpenAIBaseURL(url, deps.env, deps.desktop),
      fetchImpl: deps.fetchImpl,
      dial: deps.dial,
      createPluginSession: (providerId, options) => asrPlugins.createStreamingSession(providerId, options),
      supportsOpusPassthrough: (providerId) => asrPlugins.supportsOpusFrames(providerId),
    }));
  }

  return { register, settings, asrPlugins };
}
