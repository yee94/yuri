import { COMPOSER_SWAP_INTENT_TRAVEL_PX, distanceFromBottomOf, resolveNativeComposerDock, type NativeComposerDockRest } from '../ui/src/components/chat/mobileComposerSwap';

export type ChatChromeState = Readonly<{ dock: number }>;
export type ChatScrollFrame = { offset: { y: number }; size: { height: number }; contentSize: { height: number } };
export const createChatChromeState = (): ChatChromeState => ({ dock: 0 });

/** The header and accessories share scroll geometry. Editor focus is independent. */
export function createNativeChatChrome(publish: (state: ChatChromeState) => void, onReadHistory?: () => void) {
  let frame: ChatScrollFrame | undefined, user = false, progress = 0;
  let dragStartOffset: number | undefined;
  let rest: NativeComposerDockRest = 'bottom';
  function update(dock: number) {
    if (dock === progress) return;
    progress = dock;
    publish({ dock });
  }
  const distance = (value: ChatScrollFrame) => distanceFromBottomOf({ scrollHeight: value.contentSize.height, scrollTop: Math.max(0, value.offset.y), clientHeight: value.size.height });
  function scroll(next: ChatScrollFrame) {
    const resized = !frame || next.size.height !== frame.size.height || next.contentSize.height !== frame.contentSize.height;
    frame = next;
    if (user && dragStartOffset !== undefined) {
      const offset = Math.max(0, next.offset.y);
      if (resized) dragStartOffset = offset;
      else if (dragStartOffset - offset >= COMPOSER_SWAP_INTENT_TRAVEL_PX) {
        dragStartOffset = undefined;
        onReadHistory?.();
      }
    }
    const nextDistance = distance(next);
    const dock = resolveNativeComposerDock(nextDistance, rest);
    if ((!user || resized) && dock.progress > 0) return;
    rest = dock.rest;
    update(dock.progress);
  }
  return {
    atLatest: () => !frame || !user && distance(frame) <= 8,
    begin(event: Pick<ChatScrollFrame, 'offset'>) { user = true; dragStartOffset = Math.max(0, event.offset.y); },
    scroll,
    end(event?: Pick<ChatScrollFrame, 'offset'>) {
      if (frame && event) scroll({ ...frame, offset: event.offset });
      if (user && progress > 0) {
        rest = 'away';
        update(1);
      }
      user = false;
      dragStartOffset = undefined;
    },
    reset() { user = false; dragStartOffset = undefined; frame = undefined; rest = 'bottom'; update(0); },
  };
}
