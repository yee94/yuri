import { computed, Image, View, type JSX } from 'nsh';
import { nativeAgentPaletteTokens } from './appearance';
import { nativeAgentAvatarDataUri } from './chat-identity-core';

/** Web DiceBear artwork for known Agents and child-session identities; not the Assistant contact avatar. */
export function NativeAgentAvatar(props: { name?: string; size?: number; radius?: number; fallback?: JSX.Element }) {
  const source = computed(() => nativeAgentAvatarDataUri(props.name, nativeAgentPaletteTokens()));
  // Every seed keeps its own generated face rather than falling back to a different Agent.
  return <View style={{ width: props.size ?? 16, height: props.size ?? 16 }}><If when={source()} else={props.fallback}><Image src={source()!} fadeDuration={0} accessible={false} style={{ width: props.size ?? 16, height: props.size ?? 16, objectFit: 'contain', borderRadius: props.radius ?? 2 }} /></If></View>;
}
