import { Image, platform } from 'nsh';
import antigravity from './assets/model-icons/antigravity.png';
import { NativeModelLogo } from './chat-identity';
import { Icon } from './Icon';
import { nativeControlScale } from './native-density';
import { NativeProviderLogo } from './provider-logo';

const modelBrands = new Map([
  ['claude-code', 'claude'], ['codex', 'gpt'], ['gemini', 'gemini'],
  ['cursor', 'cursor'], ['grok', 'grok'],
]);

export function NativeTerminalLogo(props: { engine: string; size: number }) {
  return <If when={props.engine === 'antigravity' || props.engine === 'agy'} else={
    <If when={props.engine === 'opencode'} else={
      <If when={modelBrands.has(props.engine)} else={<Icon name="terminal-box" size={props.size / (platform.desktop ? 1 : nativeControlScale)} />}>
        <NativeModelLogo modelID={modelBrands.get(props.engine)} size={props.size} />
      </If>
    }>
      <NativeProviderLogo providerID="opencode" size={props.size} />
    </If>
  }>
    <Image src={antigravity} fadeDuration={0} accessible={false} style={{ width: props.size, height: props.size, flexShrink: 0, objectFit: 'contain' }} />
  </If>;
}
