import { NativeProviderLogo } from './provider-logo';

export function HeaderProviderLogo(props: { providerID: string; size?: number; color?: string; opacity?: number }) {
  return <NativeProviderLogo providerID={props.providerID} size={props.size ?? 16} color={props.color} opacity={props.opacity} />;
}
