import { nativeComponent, platform } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import * as appearanceModule from './appearance';
import { nativeAppearance } from './appearance';
import { nativeAgentAvatarKey, nativeAgentAvatarSvg } from './chat-identity-core';
import type { NativeReference } from './composer-references';
import type { Attachment } from './model';
import {
  buildInlineChipConfig,
  EMPTY_INLINE_CHIP_AVATARS,
  inlineChipColor,
  reconcileInlineChipAvatars,
  referenceChipColors,
  type InlineChipAvatarCache,
  type InlineChipColors,
  type NativeInlineChipConfig,
} from './composer-inline-chips';

const Registration = nativeComponent<{
  config: NativeInlineChipConfig;
  foreground: string;
  avatars?: Readonly<Record<string, string>>;
}>('yuri.composer.inlineChips', { props: ['config', 'foreground', 'avatars'] });

export const desktopUsesInlineChips = () => platform.os === 'macos' || platform.os === 'windows';

export function chipColors(): InlineChipColors {
  const scheme = colorScheme(), dark = scheme === 'dark';
  const webTheme = nativeAppearance.current()?.webTheme?.[scheme];
  const matched = webTheme && (!webTheme.metadata?.variant || webTheme.metadata.variant === scheme) ? webTheme : undefined;
  return referenceChipColors(matched, dark);
}

function agentTokens(): Readonly<Record<string, string>> {
  const readTokens = (appearanceModule as { nativeAgentPaletteTokens?: () => Readonly<Record<string, string>> }).nativeAgentPaletteTokens;
  return typeof readTokens === 'function' ? readTokens() : {};
}

/**
 * Decoration-only sibling of the real multiline Input. The bridge replaces each
 * reference's trigger with its icon and colors the label; the Input keeps
 * the logical text, native selection, IME, spellcheck, metadata and draft.
 * NSH mounts this component once, so `config` must stay a lazy JSX expression:
 * a captured snapshot would freeze the references present at mount time.
 */
export function NativeComposerInlineChips(props: {
  ownerID: string; inputID: string; textLength: number; text?: string;
  attachments?: readonly Attachment[]; references: readonly NativeReference[]; active?: boolean;
  foreground?: string;
}) {
  // Mobile bridges compose built-in agent avatars locally from `avatarKey`; desktop rasterizes arbitrary SVGs once per key.
  const desktopSvgAvatars = platform?.os !== 'ios' && platform?.os !== 'android';
  let avatarCache: InlineChipAvatarCache = { signature: '', avatars: EMPTY_INLINE_CHIP_AVATARS };
  // Inactive clears decorations only. The native bridges reconcile against the
  // real editor length, so a zero-length plan would never reach the clear step.
  const config = () => {
    if (props.active === false) return { ownerID: props.ownerID, inputID: props.inputID, textLength: props.textLength, chips: [] };
    const tokens = agentTokens();
    return buildInlineChipConfig({
      ownerID: props.ownerID,
      inputID: props.inputID,
      textLength: props.textLength,
      text: props.attachments?.length ? props.text : undefined,
      attachments: props.attachments,
      references: props.references,
      colors: chipColors(),
      agentAvatarKey: name => nativeAgentAvatarKey(name, tokens),
    });
  };
  const avatars = () => {
    if (!desktopSvgAvatars || props.active === false) {
      avatarCache = { signature: '', avatars: EMPTY_INLINE_CHIP_AVATARS };
      return EMPTY_INLINE_CHIP_AVATARS;
    }
    const tokens = agentTokens();
    avatarCache = reconcileInlineChipAvatars(
      avatarCache,
      props.references,
      name => nativeAgentAvatarKey(name, tokens),
      name => nativeAgentAvatarSvg(name, tokens),
    );
    return avatarCache.avatars;
  };
  const foreground = () => inlineChipColor(props.foreground ?? String(token('foreground')), colorScheme() === 'dark' ? '#dedede' : '#212121');
  return <Registration config={config()} foreground={foreground()} avatars={avatars()} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} />;
}
