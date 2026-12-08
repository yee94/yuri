import { computed, Image, View, type JSX } from 'nsh';
import { nativeAgentPaletteTokens } from './appearance';
import { nativeAgentAvatarDataUri } from './chat-identity-core';

export type NativeAgentAvatarStackItem = {
  key: string;
  seed?: string;
  testID?: string;
  render?: () => JSX.Element;
};

const STACK_DEPTH_OPACITY = [1, 0.88, 0.76, 0.66] as const;

/** Web DiceBear artwork for known Agents and child-session identities; not the Assistant contact avatar. */
export function NativeAgentAvatar(props: { name?: string; size?: number; radius?: number; fallback?: JSX.Element }) {
  const source = computed(() => nativeAgentAvatarDataUri(props.name, nativeAgentPaletteTokens()));
  // Every seed keeps its own generated face rather than falling back to a different Agent.
  return <View style={{ width: props.size ?? 16, height: props.size ?? 16 }}><If when={source()} else={props.fallback}><Image src={source()!} fadeDuration={0} accessible={false} style={{ width: props.size ?? 16, height: props.size ?? 16, objectFit: 'contain', borderRadius: props.radius ?? 2 }} /></If></View>;
}

/** Shared stacked agent avatar strip with concentric cutout rings, front-to-back z-order, and subtle depth falloff. */
export function NativeAgentAvatarStack(props: {
  items: readonly NativeAgentAvatarStackItem[];
  size: number;
  radius?: number;
  ringWidth?: number;
  ringColor: string;
  overlap?: number;
  testID?: string;
  itemTestID?: (item: NativeAgentAvatarStackItem, index: number) => string | undefined;
}) {
  const ring = () => props.ringWidth ?? 2;
  const radius = () => props.radius ?? Math.max(3, Math.round(props.size * 0.26));
  const outerSize = () => props.size + ring() * 2;
  const outerRadius = () => radius() + ring();
  const overlap = () => props.overlap ?? -Math.round(props.size * 0.34 + ring());
  return (
    <View
      testID={props.testID}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 0,
        marginLeft: -ring(),
        marginRight: -ring(),
      }}
    >
      <Each of={props.items} key={item => item.key}>
        {(item, idx) => (
          <View
            testID={item().testID ?? props.itemTestID?.(item(), idx())}
            style={{
              position: 'relative',
              zIndex: props.items.length - idx(),
              width: outerSize(),
              height: outerSize(),
              borderRadius: outerRadius(),
              backgroundColor: props.ringColor,
              alignItems: 'center',
              justifyContent: 'center',
              marginLeft: idx() > 0 ? overlap() : 0,
            }}
          >
            <View style={{ opacity: STACK_DEPTH_OPACITY[idx()] ?? 0.66 }}>
              <If
                when={!!item().render}
                else={<NativeAgentAvatar name={item().seed} size={props.size} radius={radius()} />}
              >
                {() => item().render!()}
              </If>
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}
