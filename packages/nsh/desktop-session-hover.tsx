import { cleanup, effect, host, Text, View, windowSize, type JSX } from 'nsh';
import { HoverCard } from 'nsh/base';
import { NativeModelLogo } from './chat-identity';
import {
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopColorWithAlpha,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import { useDesktopWindowState } from './desktop-state';
import { Icon } from './Icon';
import { createStore } from './kit';
import { clamp } from 'radashi';
import {
  computeDesktopSessionHoverOffset,
  type DesktopSessionHoverModel,
} from './desktop-session-hover-core';

type SessionHoverCardController = Readonly<{
  open: () => boolean;
  mounted: () => boolean;
  onOpenChange: (event: { open: boolean }) => void;
  onClose: () => void;
  close: () => void;
}>;

type ActiveSessionHoverCard = {
  dismiss: () => void;
};

let activeSessionHoverCard: ActiveSessionHoverCard | null = null;

/** Dismisses whichever sidebar session hover detail card is currently open (e.g. on list scroll). */
export function dismissActiveSessionHoverCard(): void {
  activeSessionHoverCard?.dismiss();
}

/**
 * Manages lazy mount + controlled visibility for a sidebar session row's hover detail card.
 * Idle rows mount zero card children; only one session hover card may be open at a time so
 * moving across sidebar rows never stacks overlapping cards.
 */
export function createSessionHoverCardController(
  key: () => string,
  disabled: () => boolean,
): SessionHoverCardController {
  const [st, setSt] = createStore({ open: false, mounted: false });

  const releaseActive = () => {
    if (activeSessionHoverCard === handle) activeSessionHoverCard = null;
  };

  const dismiss = () => {
    releaseActive();
    setSt({ open: false, mounted: false });
  };

  const handle: ActiveSessionHoverCard = { dismiss };

  effect(() => {
    key();
    dismiss();
  });

  effect(() => {
    if (disabled()) dismiss();
  });

  cleanup(releaseActive);

  return {
    open: () => st.open() && !disabled(),
    mounted: () => st.mounted() && !disabled(),
    onOpenChange(event: { open: boolean }) {
      if (event.open && !disabled()) {
        if (activeSessionHoverCard && activeSessionHoverCard !== handle) {
          activeSessionHoverCard.dismiss();
        }
        activeSessionHoverCard = handle;
        setSt({ open: true, mounted: true });
      } else {
        releaseActive();
        setSt('open', false);
      }
    },
    onClose() {
      if (!st.open()) {
        releaseActive();
        setSt('mounted', false);
      }
    },
    close() {
      dismiss();
    },
  };
}

function DesktopSessionHoverDetailsContent(props: {
  details: () => DesktopSessionHoverModel;
  projectBadge: (details: DesktopSessionHoverModel) => JSX.Element;
}) {
  const p = () => desktopPalette();
  const detailTextColor = () => desktopColorWithAlpha(p().foreground, 0.74);
  const secondaryMetaColor = () => desktopColorWithAlpha(p().foreground, 0.58);
  const data = () => props.details();

  return (
    <View
      testID={`desktop-session-hover-details-${data().sessionId}`}
      selectable
      style={{ flexDirection: 'column', gap: 6, width: '100%', minWidth: 0 }}
    >
      {/* Row 1: Full wrapping session title + compact relative time */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 12,
          width: '100%',
          minWidth: 0,
        }}
      >
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 13,
            lineHeight: 18,
            fontWeight: '500',
            color: p().foreground,
          }}
        >
          {data().title}
        </Text>
        <If when={!!data().time}>
          <Text
            style={{
              flexShrink: 0,
              fontSize: 12,
              lineHeight: 16,
              color: secondaryMetaColor(),
              fontVariant: ['tabular-nums'],
            }}
          >
            {data().time}
          </Text>
        </If>
      </View>

      {/* Row 2: Project / Workspace badge + display label */}
      <If when={!!data().projectLabel}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
          <View style={{ width: 14, height: 14, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
            {props.projectBadge(data())}
          </View>
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 12,
              lineHeight: 16,
              color: detailTextColor(),
            }}
          >
            {data().projectLabel}
          </Text>
        </View>
      </If>

      {/* Row 3: Git branch */}
      <If when={!!data().branchDisplay}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
          <View style={{ width: 14, height: 14, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="git-branch" size={14} color={secondaryMetaColor()} />
          </View>
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 12,
              lineHeight: 16,
              color: detailTextColor(),
            }}
          >
            {data().branchDisplay!}
          </Text>
        </View>
      </If>

      {/* Row 4..N: Workspace paths & session checkout directory */}
      <Each of={data().pathLines} key={line => line}>
        {line => (
          <View
            testID={`desktop-session-hover-path-${data().sessionId}`}
            style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, width: '100%', minWidth: 0 }}
          >
            <View style={{ width: 14, height: 14, marginTop: 1, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
              <Icon name="route" size={14} color={secondaryMetaColor()} />
            </View>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 12,
                lineHeight: 16,
                color: detailTextColor(),
              }}
            >
              {line()}
            </Text>
          </View>
        )}
      </Each>

      {/* Host / Machine */}
      <If when={!!data().hostLabel}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
          <View style={{ width: 14, height: 14, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="computer" size={14} color={secondaryMetaColor()} />
          </View>
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 12,
              lineHeight: 16,
              color: detailTextColor(),
            }}
          >
            {data().hostLabel!}
          </Text>
        </View>
      </If>

      {/* Authoritative Session Model */}
      <If when={data().model}>
        {model => (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
            <View style={{ width: 14, height: 14, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
              <NativeModelLogo
                modelID={model().id}
                providerID={model().providerID}
                size={14}
              />
            </View>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 12,
                lineHeight: 16,
                color: detailTextColor(),
              }}
            >
              {model().label}
            </Text>
          </View>
        )}
      </If>
    </View>
  );
}

export function DesktopSessionHoverCard(props: {
  controller: SessionHoverCardController;
  trigger: JSX.Element;
  details: () => DesktopSessionHoverModel;
  projectBadge: (details: DesktopSessionHoverModel) => JSX.Element;
}) {
  const win = useDesktopWindowState();
  const cardWidth = () => clamp(windowSize().width - 32, 180, 288);
  const cardOffset = () =>
    computeDesktopSessionHoverOffset({
      zoomFactor: win.state.zoomFactor(),
      sidebarWidth: win.state.sidebarWidth(),
      scaledOverlayAnchors: host.params.scaledOverlayAnchors === true,
    });

  return (
    <HoverCard
      open={props.controller.open()}
      placement="right"
      align="start"
      offset={cardOffset()}
      margin={8}
      openDelay={600}
      closeDelay={200}
      trigger={props.trigger}
      onOpenChange={props.controller.onOpenChange}
      onClose={props.controller.onClose}
      popupStyle={{
        ...desktopGlassPopoverStyle(12),
        width: cardWidth(),
        paddingHorizontal: 12,
        paddingVertical: 10,
        overflow: 'hidden',
        ...DESKTOP_GLASS_POPOVER_TRANSITION,
      }}
      popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
    >
      <If when={props.controller.mounted()}>
        <DesktopSessionHoverDetailsContent details={props.details} projectBadge={props.projectBadge} />
      </If>
    </HoverCard>
  );
}
