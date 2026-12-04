import React from 'react';
import { createPortal } from 'react-dom';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useUIStore } from '@/stores/useUIStore';
import { cn, isMacOS } from '@/lib/utils';
import { useEvent } from '@reactuses/core';
import { useI18n } from '@/lib/i18n';
import { eventMatchesShortcut, formatShortcutForDisplay } from '@/lib/shortcuts';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { composerQuoteKey } from '@/stores/composerQuotes';
import { useComposerQuoteStore } from '@/stores/useComposerQuoteStore';
import { useSessionBtwStore } from '@/stores/useSessionBtwStore';
import { useHostRuntime } from '@/contexts/HostRuntimeProvider';
import { locationSessionKey } from '@/lib/remote-projects/location';
import { openSessionBtw } from '@/components/layout/btwComposerFocus';
import { getSessionSwitchIntent, subscribeSessionSwitchIntent } from '@/lib/sessionSwitchIntent';
import { Button } from '@/components/ui/button';
import { keyboardOverlapPx, parseCssPx } from '@/lib/keyboardOverlap';
import { holdNativeComposerCover, TEXT_SELECTION_NATIVE_COMPOSER_COVER } from '@/lib/nativeComposerCover';
import { NATIVE_IOS_COMPOSER_CLASS, NATIVE_IOS_COMPOSER_HEIGHT_VAR } from '@/lib/native-ios-composer';
import { nativeIosComposerSession } from '@/lib/native-ios-composer-session';
import { getSessionSurfaceActionAvailability, useSessionSurface } from '../SessionSurfaceContext';
import { textSelectionBarFrame, type TextSelectionBarFrame } from './textSelectionBarFrame';

interface TextSelectionMenuProps {
  containerRef: React.RefObject<HTMLElement | null>;
}

interface MenuPosition {
  x: number;
  y: number;
  show: boolean;
}

interface SelectionPayload {
  plainText: string;
  markdownText: string;
  rect: DOMRect;
}

const DESKTOP_MENU_SIDE_MARGIN_PX = 8;
const ADD_TO_CHAT_SHORTCUT = 'mod+l';
const ADD_TO_SIDE_CHAT_SHORTCUT = 'mod+shift+s';
const MAC_MODIFIER_ORDER = ['⌃', '⌥', '⇧', '⌘'];

const formatCompactShortcut = (combo: string): string => {
  const tokens = formatShortcutForDisplay(combo).split(' + ');
  if (!isMacOS()) return tokens.join('+');
  const key = tokens[tokens.length - 1];
  const modifiers = tokens.slice(0, -1).sort((a, b) => MAC_MODIFIER_ORDER.indexOf(a) - MAC_MODIFIER_ORDER.indexOf(b));
  return [...modifiers, key].join('');
};
const DESKTOP_MENU_FALLBACK_WIDTH_PX = 280;

const visibleComposerRect = (): { left: number; top: number; width: number; height: number } | null => {
  if (typeof document === 'undefined') return null;
  let best: { left: number; top: number; width: number; height: number } | null = null;
  for (const element of document.querySelectorAll<HTMLElement>('.yuri-mobile-composer')) {
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const rect = element.getBoundingClientRect();
    if (rect.height < 48 || rect.width < 48) continue;
    if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
    if (!best || rect.bottom > best.top + best.height) {
      best = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    }
  }
  return best;
};

const readTextSelectionBarFrame = (lastHeightPx: number): TextSelectionBarFrame => {
  const root = document.documentElement;
  const visualViewport = window.visualViewport;
  return textSelectionBarFrame({
    composer: visibleComposerRect(),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    keyboardOverlapPx: keyboardOverlapPx({
      cssInsetPx: parseCssPx(root.style.getPropertyValue('--yuri-keyboard-inset')),
      innerHeight: window.innerHeight,
      visualHeight: visualViewport?.height,
      visualOffsetTop: visualViewport?.offsetTop,
    }),
    nativeComposerHeightPx: parseCssPx(root.style.getPropertyValue(NATIVE_IOS_COMPOSER_HEIGHT_VAR)),
    lastHeightPx,
  });
};
let dismissVisibleTextSelectionMenu: (() => void) | null = null;

subscribeSessionSwitchIntent(() => {
  // Chromium's document Selection also exposes the focused textarea selection.
  // Clearing it here makes the departing composer capture 0–0 on a second mount.
  if (typeof window !== 'undefined' && !document.activeElement?.matches('textarea[data-chat-input="true"]')) {
    window.getSelection()?.removeAllRanges();
  }
  dismissVisibleTextSelectionMenu?.();
});

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'ul',
]);

const normalizeLineBreaks = (value: string): string => value.replace(/\r\n?/g, '\n');

const trimSelectionValue = (value: string): string => normalizeLineBreaks(value).trim();

const isSelectionNodeWithinContainer = (container: HTMLElement, node: Node): boolean => {
  if (container.contains(node)) {
    return true;
  }

  const root = node instanceof ShadowRoot ? node : node.getRootNode();
  return root instanceof ShadowRoot && container.contains(root.host);
};

const getOpenShadowRoots = (container: HTMLElement): ShadowRoot[] => {
  const roots: ShadowRoot[] = [];
  const visit = (root: ParentNode) => {
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) {
        roots.push(element.shadowRoot);
        visit(element.shadowRoot);
      }
    }
  };
  visit(container);
  return roots;
};

const getSelectionRangeWithinContainer = (selection: Selection, container: HTMLElement): Range | null => {
  const shadowRoots = getOpenShadowRoots(container);
  const composedRange = selection.getComposedRanges?.({ shadowRoots })[0];
  if (composedRange) {
    const range = document.createRange();
    range.setStart(composedRange.startContainer, composedRange.startOffset);
    range.setEnd(composedRange.endContainer, composedRange.endOffset);
    if (isSelectionNodeWithinContainer(container, range.commonAncestorContainer)) {
      return range;
    }
  }

  if (selection.rangeCount === 0) {
    return null;
  }

  const range = selection.getRangeAt(0);
  return isSelectionNodeWithinContainer(container, range.commonAncestorContainer) ? range : null;
};

const textToMarkdownInline = (value: string): string => value.replace(/\s+/g, ' ').trim();

const renderInlineMarkdownNode = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE) {
    return textToMarkdownInline(node.textContent || '');
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }

  const element = node as HTMLElement;
  const tag = element.tagName.toLowerCase();
  const childText = Array.from(element.childNodes)
    .map((child) => renderInlineMarkdownNode(child))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

  if (!childText && tag !== 'br') {
    return '';
  }

  if (tag === 'br') return '\n';
  if (tag === 'strong' || tag === 'b') return `**${childText}**`;
  if (tag === 'em' || tag === 'i') return `*${childText}*`;
  if (tag === 'code') return `\`${childText.replace(/`/g, '\\`')}\``;
  if (tag === 'a') {
    const href = element.getAttribute('href');
    return href ? `[${childText}](${href})` : childText;
  }

  return childText;
};

const renderListMarkdown = (list: HTMLElement, ordered: boolean): string => {
  const items = Array.from(list.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child.tagName.toLowerCase() === 'li'
  );

  return items
    .map((item, index) => {
      const prefix = ordered ? `${index + 1}. ` : '- ';
      const body = Array.from(item.childNodes)
        .map((child) => renderInlineMarkdownNode(child))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      return body ? `${prefix}${body}` : '';
    })
    .filter(Boolean)
    .join('\n');
};

const renderBlockMarkdownNode = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE) {
    return trimSelectionValue(node.textContent || '');
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }

  const element = node as HTMLElement;
  const tag = element.tagName.toLowerCase();

  if (tag === 'pre') {
    const codeElement = element.querySelector('code');
    const languageClass = codeElement?.className || '';
    const language = (languageClass.match(/language-([\w-]+)/)?.[1] || '').trim();
    const code = normalizeLineBreaks(codeElement?.textContent || element.textContent || '').replace(/\n$/, '');
    return `\`\`\`${language}\n${code}\n\`\`\``;
  }

  if (tag === 'code') {
    const code = normalizeLineBreaks(element.textContent || '').trim();
    return code ? `\`${code.replace(/`/g, '\\`')}\`` : '';
  }

  if (tag === 'ul') return renderListMarkdown(element, false);
  if (tag === 'ol') return renderListMarkdown(element, true);

  if (tag === 'blockquote') {
    const content = trimSelectionValue(
      Array.from(element.childNodes).map((child) => renderBlockMarkdownNode(child)).join('\n')
    );
    return content
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => `> ${line}`)
      .join('\n');
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number.parseInt(tag[1], 10);
    const text = trimSelectionValue(Array.from(element.childNodes).map((child) => renderInlineMarkdownNode(child)).join(''));
    return text ? `${'#'.repeat(level)} ${text}` : '';
  }

  if (tag === 'p' || tag === 'div' || tag === 'li') {
    return trimSelectionValue(Array.from(element.childNodes).map((child) => renderInlineMarkdownNode(child)).join(''));
  }

  const blockChildren = Array.from(element.childNodes)
    .map((child) => renderBlockMarkdownNode(child))
    .filter((child) => child.length > 0);
  if (blockChildren.length > 0) {
    return blockChildren.join('\n\n');
  }

  return trimSelectionValue(Array.from(element.childNodes).map((child) => renderInlineMarkdownNode(child)).join(''));
};

const isInlineSelectionFragment = (fragment: DocumentFragment): boolean => {
  return Array.from(fragment.childNodes).every((node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      return true;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return true;
    }

    const element = node as HTMLElement;
    return !BLOCK_TAGS.has(element.tagName.toLowerCase());
  });
};

const rangeToMarkdown = (range: Range, plainText: string): string => {
  const fragment = range.cloneContents();

  if (isInlineSelectionFragment(fragment)) {
    const inlineMarkdown = trimSelectionValue(
      Array.from(fragment.childNodes)
        .map((node) => renderInlineMarkdownNode(node))
        .join('')
    );
    if (inlineMarkdown) {
      return inlineMarkdown;
    }
  }

  const markdown = Array.from(fragment.childNodes)
    .map((node) => renderBlockMarkdownNode(node))
    .filter((value) => value.length > 0)
    .join('\n\n')
    .trim();

  return markdown || trimSelectionValue(plainText);
};

export const TextSelectionMenu: React.FC<TextSelectionMenuProps> = ({ containerRef }) => {
  const { t } = useI18n();
  const [position, setPosition] = React.useState<MenuPosition>({ x: 0, y: 0, show: false });
  const [selectedTextMarkdown, setSelectedTextMarkdown] = React.useState('');
  const isDraggingRef = React.useRef(false);
  const [isOpening, setIsOpening] = React.useState(false);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const menuWidthRef = React.useRef(DESKTOP_MENU_FALLBACK_WIDTH_PX);
  const pendingSelectionRef = React.useRef<SelectionPayload | null>(null);
  const openRafRef = React.useRef<number | null>(null);
  const mouseUpTimeoutRef = React.useRef<number | null>(null);
  const isMenuVisibleRef = React.useRef(false);
  const selectionBarHeightRef = React.useRef(0);
  const [selectionBarFrame, setSelectionBarFrame] = React.useState<TextSelectionBarFrame | null>(null);
  const primarySessionId = useSessionUIStore((state) => state.currentSessionId);
  const effectiveDirectory = useEffectiveDirectory() ?? null;
  const isMobile = useUIStore((state) => state.isMobile);
  const sessionSurface = useSessionSurface();
  const hostRuntime = useHostRuntime();
  const remote = hostRuntime?.entry.location.hostId ? hostRuntime.entry : undefined;
  const currentSessionId = remote ? sessionSurface.sessionId : primarySessionId;
  const canUseTextSelectionActions = getSessionSurfaceActionAvailability(sessionSurface).textSelectionMutation;
  const canAddToSideChat = sessionSurface.kind === 'primary' && Boolean(currentSessionId);

  React.useEffect(() => {
    isMenuVisibleRef.current = position.show;
  }, [position.show]);

  const hideMenu = React.useCallback(() => {
    pendingSelectionRef.current = null;
    if (dismissVisibleTextSelectionMenu === hideMenu) {
      dismissVisibleTextSelectionMenu = null;
    }
    if (mouseUpTimeoutRef.current !== null) {
      window.clearTimeout(mouseUpTimeoutRef.current);
      mouseUpTimeoutRef.current = null;
    }
    if (openRafRef.current !== null) {
      window.cancelAnimationFrame(openRafRef.current);
      openRafRef.current = null;
    }
    if (!isMenuVisibleRef.current) return;
    setIsOpening(false);

    setPosition((prev) => ({ ...prev, show: false }));
    setSelectedTextMarkdown('');
    isMenuVisibleRef.current = false;
  }, []);

  // Activity hide tears down Effects but retains state; do not restore an old popup.
  React.useLayoutEffect(() => hideMenu, [hideMenu]);

  const getDesktopClampedX = React.useCallback((anchorX: number) => {
    if (typeof window === 'undefined') {
      return anchorX;
    }

    const viewportWidth = window.innerWidth;
    const menuWidth = menuWidthRef.current;
    const halfWidth = menuWidth / 2;
    const minX = DESKTOP_MENU_SIDE_MARGIN_PX + halfWidth;
    const maxX = viewportWidth - DESKTOP_MENU_SIDE_MARGIN_PX - halfWidth;

    if (minX > maxX) {
      return viewportWidth / 2;
    }

    return Math.min(Math.max(anchorX, minX), maxX);
  }, []);

  const showMenu = React.useCallback(() => {
    if (!pendingSelectionRef.current) return;

    if (dismissVisibleTextSelectionMenu !== hideMenu) {
      dismissVisibleTextSelectionMenu?.();
      dismissVisibleTextSelectionMenu = hideMenu;
    }

    const { markdownText, rect } = pendingSelectionRef.current;
    const shouldAnimateIn = !position.show;

    // Position menu above the selection
    const menuX = isMobile
      ? rect.left + rect.width / 2
      : getDesktopClampedX(rect.left + rect.width / 2);
    const menuY = rect.top - 10;

    setSelectedTextMarkdown(markdownText);
    setPosition({
      x: menuX,
      y: menuY,
      show: true,
    });
    isMenuVisibleRef.current = true;

    if (shouldAnimateIn) {
      setIsOpening(true);
      if (openRafRef.current !== null) {
        window.cancelAnimationFrame(openRafRef.current);
      }
      openRafRef.current = window.requestAnimationFrame(() => {
        setIsOpening(false);
        openRafRef.current = null;
      });
    }
  }, [getDesktopClampedX, hideMenu, isMobile, position.show]);

  React.useLayoutEffect(() => {
    if (!position.show || isMobile || !menuRef.current) {
      return;
    }

    const measuredWidth = menuRef.current.offsetWidth;
    if (!Number.isFinite(measuredWidth) || measuredWidth <= 0 || measuredWidth === menuWidthRef.current) {
      return;
    }

    menuWidthRef.current = measuredWidth;
    setPosition((prev) => ({
      ...prev,
      x: getDesktopClampedX(prev.x),
    }));
  }, [getDesktopClampedX, isMobile, position.show]);

  React.useEffect(() => {
    if (!position.show || isMobile) {
      return;
    }

    const handleViewportResize = () => {
      setPosition((prev) => ({
        ...prev,
        x: getDesktopClampedX(prev.x),
      }));
    };

    window.addEventListener('resize', handleViewportResize);
    return () => {
      window.removeEventListener('resize', handleViewportResize);
    };
  }, [getDesktopClampedX, isMobile, position.show]);

  const handleSelectionChange = React.useCallback(() => {
    const selection = window.getSelection();
    const container = containerRef.current;

    if (!selection || !container) {
      if (!isDraggingRef.current) {
        hideMenu();
      }
      return;
    }

    const text = trimSelectionValue(selection.toString());

    // Only show if we have text and the selection is within our container
    if (!text) {
      if (!isDraggingRef.current) {
        hideMenu();
      }
      return;
    }

    const range = getSelectionRangeWithinContainer(selection, container);
    if (!range) {
      if (!isDraggingRef.current) {
        hideMenu();
      }
      return;
    }

    // Get selection coordinates
    const rect = range.getBoundingClientRect();

    // Store the selection but don't show menu yet if dragging
    pendingSelectionRef.current = {
      plainText: text,
      markdownText: rangeToMarkdown(range, text),
      rect,
    };

    // Only show menu if we're not currently dragging
    if (!isDraggingRef.current) {
      showMenu();
    }
  }, [containerRef, hideMenu, showMenu]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Track when dragging starts
    const handleMouseDown = () => {
      isDraggingRef.current = true;
      hideMenu();
    };

    // Track when dragging stops
    const handleMouseUp = () => {
      isDraggingRef.current = false;
      if (mouseUpTimeoutRef.current !== null) {
        window.clearTimeout(mouseUpTimeoutRef.current);
      }
      // Read the finalized selection directly. Shadow-root selectionchange may
      // finish after the document-level mouseup event.
      const intent = getSessionSwitchIntent();
      mouseUpTimeoutRef.current = window.setTimeout(() => {
        mouseUpTimeoutRef.current = null;
        if (getSessionSwitchIntent() === intent) handleSelectionChange();
      }, 10);
    };

    const shadowRoots = new Set<ShadowRoot>();
    const bindShadowRootListeners = () => {
      for (const root of getOpenShadowRoots(container)) {
        if (shadowRoots.has(root)) continue;
        shadowRoots.add(root);
        root.addEventListener('selectionchange', handleSelectionChange);
      }
    };

    bindShadowRootListeners();
    const shadowRootObserver = new MutationObserver(bindShadowRootListeners);
    shadowRootObserver.observe(container, { childList: true, subtree: true });

    // Listen on both the document and embedded diff shadow roots.
    document.addEventListener('selectionchange', handleSelectionChange);
    
    container.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('mouseup', handleMouseUp);

    // Hide menu when clicking outside
    const handleClickOutside = (e: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        !window.getSelection()?.toString().trim()
      ) {
        hideMenu();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);

    return () => {
      if (mouseUpTimeoutRef.current !== null) {
        window.clearTimeout(mouseUpTimeoutRef.current);
        mouseUpTimeoutRef.current = null;
      }
      shadowRootObserver.disconnect();
      for (const root of shadowRoots) {
        root.removeEventListener('selectionchange', handleSelectionChange);
      }
      document.removeEventListener('selectionchange', handleSelectionChange);
      container.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('mouseup', handleMouseUp);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [containerRef, handleSelectionChange, hideMenu, showMenu]);

  // The selection menu is viewport-fixed (mobile composer foot and the desktop
  // popup alike), so it detaches from the selection the moment the underlying
  // content scrolls — dismiss it. Scroll events do not bubble, so listen in
  // the capture phase to catch scrolls inside nested containers and shadow
  // roots. Selection-handle drags that auto-scroll the container fire
  // selectionchange afterwards, which re-shows the bar for the adjusted
  // selection.
  React.useLayoutEffect(() => {
    if (!isMobile || !position.show) {
      selectionBarHeightRef.current = 0;
      setSelectionBarFrame(null);
      return;
    }
    const releaseCover = holdNativeComposerCover(TEXT_SELECTION_NATIVE_COMPOSER_COVER);
    let followFrame = 0;
    let followUntil = 0;
    const measure = () => {
      const next = readTextSelectionBarFrame(selectionBarHeightRef.current);
      selectionBarHeightRef.current = next.height;
      setSelectionBarFrame((previous) => (
        previous
        && previous.left === next.left
        && previous.top === next.top
        && previous.width === next.width
        && previous.height === next.height
          ? previous
          : next
      ));
    };
    // Android lifts the composer with a transform; iOS shrinks the shell.
    // Follow only through that short move, then stop.
    const follow = (now: number) => {
      measure();
      if (now < followUntil) followFrame = window.requestAnimationFrame(follow);
    };
    const startFollow = () => {
      followUntil = performance.now() + 320;
      window.cancelAnimationFrame(followFrame);
      followFrame = window.requestAnimationFrame(follow);
    };
    measure();
    startFollow();
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener('resize', startFollow);
    visualViewport?.addEventListener('scroll', startFollow);
    window.addEventListener('resize', startFollow);
    window.addEventListener('yuri:keyboard-anim', startFollow);
    window.addEventListener('yuri:keyboard-settled', startFollow);
    return () => {
      window.cancelAnimationFrame(followFrame);
      visualViewport?.removeEventListener('resize', startFollow);
      visualViewport?.removeEventListener('scroll', startFollow);
      window.removeEventListener('resize', startFollow);
      window.removeEventListener('yuri:keyboard-anim', startFollow);
      window.removeEventListener('yuri:keyboard-settled', startFollow);
      releaseCover();
    };
  }, [isMobile, position.show]);

  React.useEffect(() => {
    if (!position.show) return;

    const handleScroll = (event: Event) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) {
        return;
      }
      hideMenu();
    };

    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [position.show, hideMenu]);

  const clearSelection = () => {
    hideMenu();
    window.getSelection()?.removeAllRanges();
  };

  const addSelectionToChat = useEvent((markdownText: string) => {
    if (!markdownText) return;
    const draftId = useSessionUIStore.getState().newSessionDraft.draftID;
    const key = composerQuoteKey(remote && currentSessionId ? locationSessionKey(remote.location, currentSessionId) : currentSessionId, draftId);
    if (!key) return;
    useComposerQuoteStore.getState().addQuote(key, markdownText);
    clearSelection();
    if (isMobile) {
      window.dispatchEvent(new CustomEvent('yuri:composer-expand'));
    }
    requestAnimationFrame(() => {
      if (document.documentElement.classList.contains(NATIVE_IOS_COMPOSER_CLASS)) {
        nativeIosComposerSession.focus();
        return;
      }
      const composer = Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea[data-chat-input="true"]'))
        .find((node) => !node.disabled && node.getClientRects().length > 0 && !node.closest('[data-btw-composer]'));
      composer?.focus({ preventScroll: true });
    });
  });

  const addSelectionToSideChat = useEvent((markdownText: string) => {
    if (!markdownText || !currentSessionId) return;
    const scope = { sessionId: currentSessionId, directory: remote?.location.directory ?? effectiveDirectory, host: remote };
    useSessionBtwStore.getState().addQuote(scope, markdownText);
    clearSelection();
    openSessionBtw(scope);
  });

  React.useEffect(() => {
    if (!canUseTextSelectionActions) return;
    // Capture phase: with a live selection these win over global bindings (mod+shift+s services menu).
    const handleKeyDown = (event: KeyboardEvent) => {
      const toChat = eventMatchesShortcut(event, ADD_TO_CHAT_SHORTCUT);
      const toSideChat = canAddToSideChat && eventMatchesShortcut(event, ADD_TO_SIDE_CHAT_SHORTCUT);
      if (!toChat && !toSideChat) return;
      const selection = window.getSelection();
      const container = containerRef.current;
      if (!selection || !container || !selection.toString().trim()) return;
      const range = getSelectionRangeWithinContainer(selection, container);
      if (!range) return;
      event.preventDefault();
      event.stopPropagation();
      const markdown = rangeToMarkdown(range, selection.toString());
      if (toChat) addSelectionToChat(markdown);
      else addSelectionToSideChat(markdown);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [addSelectionToChat, addSelectionToSideChat, canAddToSideChat, canUseTextSelectionActions, containerRef]);

  if (!position.show || !canUseTextSelectionActions) return null;

  const actions = [
    { id: 'chat', label: t('chat.textSelection.actions.addToChat'), shortcut: ADD_TO_CHAT_SHORTCUT, run: () => addSelectionToChat(selectedTextMarkdown) },
    ...(canAddToSideChat
      ? [{ id: 'side', label: t('chat.textSelection.actions.addToSideChat'), shortcut: ADD_TO_SIDE_CHAT_SHORTCUT, run: () => addSelectionToSideChat(selectedTextMarkdown) }]
      : []),
  ];

  // Mobile: a page-background foot that covers only the composer. The
  // transcript above stays interactive so selection handles still work.
  if (isMobile) {
    const frame = selectionBarFrame ?? {
      left: 0,
      top: Math.max(0, window.innerHeight - 88),
      width: window.innerWidth,
      height: 88,
    };
    return createPortal(
      <div
        ref={menuRef}
        data-text-selection-menu
        className={cn(
          'fixed z-50 flex items-center justify-center gap-2 bg-background px-4',
          'transition-opacity duration-200 ease-out',
          isOpening ? 'opacity-0' : 'opacity-100',
        )}
        style={{
          left: frame.left,
          top: frame.top,
          width: frame.width,
          height: frame.height,
          paddingBottom: 'max(0.75rem, var(--yuri-safe-area-bottom-visual, env(safe-area-inset-bottom, 0px)))',
        }}
        onPointerDown={(event) => {
          event.preventDefault();
        }}
      >
        {actions.map((action) => (
          <Button
            key={action.id}
            type="button"
            variant="secondary"
            size="sm"
            onClick={action.run}
            className="max-w-[11rem] min-w-0"
          >
            <span className="truncate">{action.label}</span>
          </Button>
        ))}
      </div>,
      document.body
    );
  }

  // Desktop: a compact pill above the selection
  return createPortal(
    <div
      ref={menuRef}
      data-text-selection-menu
      className="fixed z-50"
      style={{
        left: position.x,
        top: position.y,
        transform: 'translate(-50%, -100%)',
      }}
    >
      <div
        className={cn(
          'flex items-center gap-0.5 whitespace-nowrap rounded-lg p-0.5',
          'border border-[var(--interactive-border)] bg-[var(--surface-elevated)] shadow-sm',
          'transition-[opacity,transform] duration-200 ease-out will-change-[opacity,transform]',
          isOpening ? 'opacity-0 translate-y-[4px]' : 'opacity-100 translate-y-0'
        )}
      >
        {actions.map((action, index) => (
          <React.Fragment key={action.id}>
            {index > 0 ? <div className="h-3 w-px shrink-0 bg-[var(--interactive-border)]" /> : null}
            <button
              type="button"
              onClick={action.run}
              className="flex h-6 items-center gap-1.5 rounded-md px-2 typography-meta text-[var(--surface-foreground)] transition-colors duration-150 hover:bg-[var(--interactive-hover)]"
            >
              <span>{action.label}</span>
              <span className="tracking-[0.08em] text-[var(--surface-muted-foreground)]" aria-hidden="true">
                {formatCompactShortcut(action.shortcut)}
              </span>
            </button>
          </React.Fragment>
        ))}
      </div>
    </div>,
    document.body
  );
};
