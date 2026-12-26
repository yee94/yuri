import { Image, View } from 'nsh';
import claude from './assets/model-icons/claude.svg';
import cursor from './assets/model-icons/cursor.svg';
import deepseek from './assets/model-icons/deepseek.svg';
import doubao from './assets/model-icons/doubao.svg';
import gemini from './assets/model-icons/gemini.png';
import antigravity from './assets/model-icons/antigravity.png';
import zcode from './assets/model-icons/zcode.png';
import qoder from './assets/provider-logos/qoder.svg';
import workbuddy from './assets/provider-logos/workbuddy.svg';
import magpie from './assets/provider-logos/magpie.svg';
import opencode from './assets/provider-logos/opencode.svg';
import glm from './assets/model-icons/glm.svg';
import gpt from './assets/model-icons/gpt.svg';
import grok from './assets/model-icons/grok.svg';
import hunyuan from './assets/model-icons/hunyuan.svg';
import kimi from './assets/model-icons/kimi.svg';
import longcat from './assets/model-icons/longcat.svg';
import mimo from './assets/model-icons/mimo.svg';
import minimax from './assets/model-icons/minimax.svg';
import qwen from './assets/model-icons/qwen.svg';
import { HeaderProviderLogo } from './chat-header-provider-logo';

/**
 * How each brand mark keeps its own colors: `native` renders the artwork untouched,
 * `ink` follows the label color (OpenAI, xAI, Cursor ship black/white marks), and a hex
 * paints a single-color asset in its brand color. `surface` pins the tile when the
 * artwork carries a white or black part that would vanish on the default tile.
 */
interface BrandMark { src: typeof claude; paint: 'native' | 'ink' | string; surface?: 'light' | 'dark' }

const BRAND_ENTRIES: ReadonlyArray<readonly [readonly string[], BrandMark]> = [
  [['claude', 'anthropic', 'cc'], { src: claude, paint: 'native' }],
  [['codex', 'openai', 'chatgpt'], { src: gpt, paint: 'ink' }],
  [['gemini', 'google', 'vertex'], { src: gemini, paint: 'native', surface: 'light' }],
  [['antigravity', 'agy'], { src: antigravity, paint: 'native', surface: 'light' }],
  [['zcode'], { src: zcode, paint: 'native', surface: 'light' }],
  [['qoder'], { src: qoder, paint: 'ink' }],
  [['workbuddy'], { src: workbuddy, paint: 'native', surface: 'light' }],
  [['magpie'], { src: magpie, paint: 'native', surface: 'light' }],
  [['opencode'], { src: opencode, paint: 'ink' }],
  [['deepseek'], { src: deepseek, paint: 'native' }],
  [['qwen', 'dashscope', 'alibaba', 'bailian'], { src: qwen, paint: 'native' }],
  [['kimi', 'moonshot', 'moonshotai'], { src: kimi, paint: 'native', surface: 'dark' }],
  [['minimax'], { src: minimax, paint: 'native' }],
  [['doubao', 'volcengine', 'ark'], { src: doubao, paint: 'native' }],
  [['longcat'], { src: longcat, paint: 'native', surface: 'light' }],
  [['glm', 'zhipu', 'zhipuai', 'zai'], { src: glm, paint: 'ink' }],
  [['xai', 'grok', 'supergrok'], { src: grok, paint: 'ink' }],
  [['cursor'], { src: cursor, paint: 'ink' }],
  [['hunyuan', 'tencent'], { src: hunyuan, paint: '#0052d9' }],
  [['mimo', 'xiaomi'], { src: mimo, paint: '#ff6900' }],
];

const PROVIDER_MARKS: Record<string, BrandMark> = Object.fromEntries(
  BRAND_ENTRIES.flatMap(([aliases, mark]) => aliases.map((alias) => [alias, mark] as const)),
);

/** Usage provider IDs are normalized server-side (`claude`, `codex`, `gemini`, …); keywords cover routed IDs. */
function usageBrandMark(providerID: string): BrandMark | undefined {
  const normalized = providerID.toLowerCase().trim().replace(/^magpie:[^:]+:/, '').replace(/%(?:25)?2f/g, '/');
  const leaf = normalized.split('/').pop() ?? normalized;
  return PROVIDER_MARKS[leaf] ?? PROVIDER_MARKS[leaf.split(/[^a-z0-9]+/).find((p) => PROVIDER_MARKS[p]) ?? ''];
}

/** Brand artwork in its own colors on a neutral tile, so Claude stays orange and OpenAI stays black/white. */
export function UsageBrandTile(props: { providerID: string; size: number; dark: boolean; ink: string; border: string }) {
  const mark = () => usageBrandMark(props.providerID);
  const surface = () => mark()?.surface ?? (props.dark ? 'dark' : 'light');
  const glyph = () => Math.round(props.size * 0.69);
  const tint = () => {
    const paint = mark()?.paint;
    return !paint || paint === 'native' ? undefined : paint === 'ink' ? (surface() === 'dark' ? '#f5f5f7' : '#16181f') : paint;
  };
  return <View class="items-center justify-center" style={{
    width: props.size, height: props.size, borderRadius: Math.round(props.size * 0.3), flexShrink: 0,
    backgroundColor: surface() === 'dark' ? (props.dark ? '#2c2c2e' : '#16181f') : '#ffffff', borderWidth: 0.5, borderColor: props.border,
  }}>
    <If when={mark()} else={<HeaderProviderLogo providerID={props.providerID} size={glyph()} color={props.ink} />}>
      {(resolved) => <Image src={resolved().src} fadeDuration={0} accessible={false} style={{ width: glyph(), height: glyph(), objectFit: 'contain', tintColor: tint() }} />}
    </If>
  </View>;
}
