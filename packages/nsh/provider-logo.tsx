import { computed, Image, platform, signal, View } from 'nsh';
import { token } from './appearance-colors';
import { getProviderLogoCandidates } from '../ui/src/lib/providerBrand';
import { nativeControlScale } from './native-density';
import anthropic from './assets/provider-logos/anthropic.svg';
import bailian from './assets/provider-logos/bailian-coding-plan.svg';
import cursor from './assets/provider-logos/cursor.svg';
import deepseek from './assets/provider-logos/deepseek.svg';
import evroc from './assets/provider-logos/evroc.svg';
import copilot from './assets/provider-logos/github-copilot.svg';
import gocode from './assets/provider-logos/gocode.svg';
import antigravity from './assets/model-icons/antigravity.png';
import google from './assets/model-icons/gemini.png';
import kimi from './assets/provider-logos/kimi-for-coding.svg';
import lmstudio from './assets/provider-logos/lmstudio.svg';
import magpie from './assets/provider-logos/magpie.svg';
import meta from './assets/provider-logos/meta.svg';
import minimax from './assets/provider-logos/minimax-coding-plan.svg';
import minimaxCN from './assets/provider-logos/minimax-cn-coding-plan.svg';
import nano from './assets/provider-logos/nano-gpt.svg';
import ollama from './assets/provider-logos/ollama.svg';
import openai from './assets/provider-logos/openai.svg';
import opencode from './assets/provider-logos/opencode.svg';
import openrouter from './assets/provider-logos/openrouter.svg';
import qoder from './assets/provider-logos/qoder.svg';
import trae from './assets/provider-logos/trae.svg';
import wafer from './assets/provider-logos/wafer.ai.png';
import workbuddy from './assets/provider-logos/workbuddy.svg';
import xai from './assets/provider-logos/xai.svg';
import zai from './assets/provider-logos/zai-coding-plan.svg';
import zhipu from './assets/provider-logos/zhipuai-coding-plan.svg';
import { Icon } from './Icon';
import { customProviderIcon } from './provider-icon-catalog';

const artwork: Record<string, typeof openai> = { antigravity, agy: antigravity, gemini: google, anthropic, 'bailian-coding-plan': bailian, cursor, deepseek, evroc, 'github-copilot': copilot, gocode, google, 'kimi-for-coding': kimi, lmstudio, magpie, meta, 'minimax-coding-plan': minimax, 'minimax-cn-coding-plan': minimaxCN, 'nano-gpt': nano, ollama, openai, opencode, openrouter, qoder, trae, 'wafer.ai': wafer, workbuddy, xai, 'zai-coding-plan': zai, 'zhipuai-coding-plan': zhipu };
const available = new Set(Object.keys(artwork));
const maxProviderLogoCache = 128;
const providerLogoCache = new Map<string, typeof openai | undefined>();

function resolveCachedProviderLogo(providerID: string): typeof openai | undefined {
  if (providerLogoCache.has(providerID)) return providerLogoCache.get(providerID);
  const candidates = getProviderLogoCandidates(providerID, available);
  let matched: typeof openai | undefined;
  if (candidates.includes('antigravity') || /(?:^|[/:]|%2F)agy(?:-|$)/i.test(providerID)) candidates.unshift('antigravity');
  for (let i = 0; i < candidates.length; i++) {
    const found = artwork[candidates[i]!];
    if (found) { matched = found; break; }
  }
  if (providerLogoCache.size >= maxProviderLogoCache) {
    const oldest = providerLogoCache.keys().next().value;
    if (oldest !== undefined) providerLogoCache.delete(oldest);
  }
  providerLogoCache.set(providerID, matched);
  return matched;
}

export function NativeProviderLogo(props: { providerID: string; size?: number; color?: string; opacity?: number }) {
  const custom = computed(() => customProviderIcon(props.providerID));
  const failedCustom = signal<string | undefined>(undefined);
  const override = computed(() => custom() !== failedCustom() ? custom() : undefined);
  const source = computed(() => override() ?? resolveCachedProviderLogo(props.providerID));
  const failed = signal<typeof openai | string | null>(null);
  const size = () => props.size ?? 14;
  const fallbackIconSize = () => Math.round(size() / (platform.desktop ? 1 : nativeControlScale));
  return <If when={source() && failed() !== source()} else={<View testID={`provider-logo-${props.providerID}`} class="items-center justify-center shrink-0" style={{ width: size(), height: size(), flexShrink: 0 }}><Icon name="stack" size={fallbackIconSize()} color={props.color ?? token('foreground')} opacity={props.opacity} /></View>}>
    <Image testID={`provider-logo-${props.providerID}`} src={source()!} fadeDuration={0} accessible={false}
      onError={() => override() ? failedCustom.set(override()) : failed.set(source()!)}
      style={{ width: size(), height: size(), opacity: props.opacity, flexShrink: 0, objectFit: 'contain', tintColor: override() || source() === wafer || source() === google || source() === antigravity ? undefined : (props.color ?? token('foreground')) }} />
  </If>;
}
