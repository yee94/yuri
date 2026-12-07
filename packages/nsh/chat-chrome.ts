import type { GestureResponderEvent, TouchPoint } from 'nsh';
import { COMPOSER_SWAP_INTENT_TRAVEL_PX, distanceFromBottomOf, resolveNativeComposerDock, type NativeComposerDockRest } from '../ui/src/components/chat/mobileComposerSwap';

export type ChatChromeState = Readonly<{ dock: number }>;
export type ChatScrollFrame = { offset: { y: number }; size: { height: number }; contentSize: { height: number } };
export const createChatChromeState = (): ChatChromeState => ({ dock: 0 });

export function createComposerOutsideTap(active: () => boolean, blur: () => void) {
  let start: Pick<TouchPoint, 'identifier' | 'pageX' | 'pageY' | 'timestamp'> | undefined;
  const within = (p: Pick<TouchPoint, 'pageX' | 'pageY'>) => !!start && Math.hypot(p.pageX - start.pageX, p.pageY - start.pageY) < 8;
  const cancel = () => { start = undefined; };
  return {
    onTouchStartCapture: ({ identifier, pageX, pageY, timestamp, touches }: GestureResponderEvent) => { start = touches.length === 1 && active() ? { identifier, pageX, pageY, timestamp } : undefined; },
    onTouchMoveCapture: (e: GestureResponderEvent) => { if (start && (!within(e) || e.coalesced.some(p => !within(p)))) cancel(); },
    onTouchEndCapture: (e: GestureResponderEvent) => { const tap = start && start.identifier === e.identifier && e.touches.length === 0 && e.timestamp - start.timestamp < 500 && within(e); cancel(); if (tap && active()) blur(); },
    onTouchCancelCapture: cancel,
  };
}

/** The header and accessories share scroll geometry. Editor focus is independent. */
export function createNativeChatChrome(publish: (state: ChatChromeState) => void, onReadHistory?: () => void) {
  let frame: ChatScrollFrame | undefined, user = false, progress = 0, dragStartOffset: number | undefined, rest: NativeComposerDockRest = 'bottom';
  const update = (dock: number) => { if (dock !== progress) { progress = dock; publish({ dock }); } };
  const distance = (v: ChatScrollFrame) => distanceFromBottomOf({ scrollHeight: v.contentSize.height, scrollTop: Math.max(0, v.offset.y), clientHeight: v.size.height });
  function scroll(next: ChatScrollFrame) {
    const resized = !frame || next.size.height !== frame.size.height || next.contentSize.height !== frame.contentSize.height;
    frame = next;
    if (user && dragStartOffset !== undefined) {
      const offset = Math.max(0, next.offset.y);
      if (resized) dragStartOffset = offset;
      else if (dragStartOffset - offset >= COMPOSER_SWAP_INTENT_TRAVEL_PX) { dragStartOffset = undefined; onReadHistory?.(); }
    }
    const dock = resolveNativeComposerDock(distance(next), rest);
    if ((!user || resized) && dock.progress > 0) return;
    rest = dock.rest; update(dock.progress);
  }
  return {
    atLatest: () => !frame || (!user && distance(frame) <= 8),
    begin: (e: Pick<ChatScrollFrame, 'offset'>) => { user = true; dragStartOffset = Math.max(0, e.offset.y); },
    scroll,
    end: (e?: Pick<ChatScrollFrame, 'offset'>) => { if (frame && e) scroll({ ...frame, offset: e.offset }); if (user && progress > 0) { rest = 'away'; update(1); } user = false; dragStartOffset = undefined; },
    reset: () => { user = false; dragStartOffset = undefined; frame = undefined; rest = 'bottom'; update(0); },
  };
}
