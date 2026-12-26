import { computed, effect, Image, reduceMotion, signal, Text, token, untracked, View, type ViewRef } from 'nsh';
import { getModelBrandLogoCandidates, resolveModelBrand } from '../ui/src/lib/modelBrand';
import gpt from './assets/model-icons/gpt.svg';
import claude from './assets/model-icons/claude.svg';
import gemini from './assets/model-icons/gemini.png';
import gemma from './assets/model-icons/gemma.svg';
import grok from './assets/model-icons/grok.png';
import qwen from './assets/model-icons/qwen.svg';
import kimi from './assets/model-icons/kimi.svg';
import glm from './assets/model-icons/glm.svg';
import deepseek from './assets/model-icons/deepseek.svg';
import minimax from './assets/model-icons/minimax.svg';
import hunyuan from './assets/model-icons/hunyuan.svg';
import hy from './assets/model-icons/hy.svg';
import doubao from './assets/model-icons/doubao.svg';
import seed from './assets/model-icons/seed.svg';
import mimo from './assets/model-icons/mimo.svg';
import longcat from './assets/model-icons/longcat.svg';
import composer from './assets/model-icons/composer.svg';
import cursor from './assets/model-icons/cursor.svg';
import { Icon } from './Icon';
import { nativeAgentPaletteTokens, nativeToolPaletteTokens } from './appearance';
import { nativeAgentPalette } from './chat-identity-core';
export { NativeAgentAvatar, NativeAgentAvatarStack, type NativeAgentAvatarStackItem } from './agent-avatar';

const logos: Record<string, typeof gpt> = { gpt, openai: gpt, claude, anthropic: claude, gemini, google: gemini, gemma, grok, qwen, kimi, glm, deepseek, minimax, hunyuan, hy, doubao, seed, mimo, longcat, composer, cursor };
const maxModelLogoCache = 512;
const modelLogoCache = new Map<string, typeof gpt | undefined>();

function resolveCachedModelLogo(modelID?: string | null, providerID?: string | null): typeof gpt | undefined {
  const key = `${providerID ?? ''}\0${modelID ?? ''}`;
  if (modelLogoCache.has(key)) return modelLogoCache.get(key);
  const candidates = getModelBrandLogoCandidates(resolveModelBrand(modelID, providerID));
  let matched: typeof gpt | undefined;
  for (let i = 0; i < candidates.length; i++) {
    const found = logos[candidates[i]!];
    if (found) { matched = found; break; }
  }
  if (modelLogoCache.size >= maxModelLogoCache) {
    const oldest = modelLogoCache.keys().next().value;
    if (oldest !== undefined) modelLogoCache.delete(oldest);
  }
  modelLogoCache.set(key, matched);
  return matched;
}

/** Same pure brand matching and original artwork as ModelLogo, without React/glob. */
export function NativeModelLogo(props: { modelID?: string | null; providerID?: string | null; size?: number }) {
  const source = computed(() => resolveCachedModelLogo(props.modelID, props.providerID));
  const tint = () => nativeToolPaletteTokens()?.foreground ?? token('foreground');
  return <If when={source()} else={<Icon name="brain-ai-3" size={props.size ?? 16} color={tint()} />}><Image src={source()!} fadeDuration={0} accessible={false} style={{ width: props.size ?? 16, height: props.size ?? 16, flexShrink: 0, objectFit: 'contain', tintColor: source() === gemini ? undefined : tint() }} /></If>;
}

export function nativeAgentAccent(name?: string) {
  return nativeAgentPalette(name, nativeAgentPaletteTokens()).background;
}

/** How long the Agent name stays open after a switch before collapsing. */
export const AGENT_CYCLE_LABEL_HOLD_MS = 1000;

export function NativeAgentCycleLabel(props: { testID?: string; agent: string; label: string; visible: boolean }) {
  const open = signal(untracked(() => props.visible));
  let slot: ViewRef | null = null;
  effect(() => {
    const next = props.visible;
    if (next === untracked(open)) return;
    if (!untracked(reduceMotion)) slot?.animateLayout({ type: 'easeOut', duration: 280 });
    open.set(next);
  });

  return <View
    ref={node => { slot = node; }}
    testID={open() ? props.testID : undefined}
    accessibilityElementsHidden={!open()}
    style={{ flexDirection: 'row', width: open() ? undefined : 0, overflow: 'hidden' }}
  >
    <Text class="text-xs pl-1 pr-0.5" style={{
      flexShrink: 0, maxWidth: 160, numberOfLines: 1, color: nativeAgentAccent(props.agent),
      opacity: open() ? 1 : 0, transitionProperty: 'opacity',
      transitionDuration: reduceMotion() ? 0 : 180, transitionTimingFunction: 'ease-in-out',
    }}>{props.label}</Text>
  </View>;
}
