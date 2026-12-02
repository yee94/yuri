import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const mobileCss = readFileSync(join(here, 'mobile.css'), 'utf-8');
const chatInputSource = readFileSync(join(here, '../components/chat/ChatInput.tsx'), 'utf-8');
const chatPromptComposerSource = readFileSync(join(here, '../components/chat/ChatPromptComposer.tsx'), 'utf-8');
const chatContainerSource = readFileSync(join(here, '../components/chat/ChatContainer.tsx'), 'utf-8');
const chatSessionFrameSource = readFileSync(join(here, '../components/chat/ChatSessionFrame.tsx'), 'utf-8');
const chatSessionShellSource = readFileSync(join(here, '../components/chat/useChatSessionShell.ts'), 'utf-8');
const remoteChatContainerSource = readFileSync(join(here, '../components/chat/RemoteChatContainer.tsx'), 'utf-8');
const autoFollowSource = readFileSync(join(here, '../hooks/useChatAutoFollow.ts'), 'utf-8');
const swapHookSource = readFileSync(join(here, '../components/chat/useMobileComposerSwap.ts'), 'utf-8');
const queuedChipsSource = readFileSync(join(here, '../components/chat/QueuedMessageChips.tsx'), 'utf-8');
const mobileAppSource = readFileSync(join(here, '../apps/MobileApp.tsx'), 'utf-8');
const nativeComposerPluginSource = readFileSync(join(here, '../../../mobile/ios/App/App/YuriComposerPlugin.swift'), 'utf-8');
const injected = new Set<HTMLElement>();

afterEach(() => {
    for (const node of injected) node.remove();
    injected.clear();
    document.documentElement.className = '';
});

function mountStyledFixture(html: string): HTMLElement {
    document.documentElement.classList.add('mobile-pointer');
    const style = document.createElement('style');
    style.textContent = `
      :root.mobile-pointer:not(.desktop-runtime) .overflow-hidden { overflow-x: hidden !important; overflow-y: auto !important; }
      :root.mobile-pointer:not(.desktop-runtime) [data-composer-content="true"] .overflow-hidden,
      :root.mobile-pointer:not(.desktop-runtime) [data-composer-input-shell="true"],
      :root.mobile-pointer:not(.desktop-runtime) [data-composer-input-shell="true"] .overflow-hidden,
      :root.mobile-pointer:not(.desktop-runtime) [data-attachment-preview="true"] { overflow: hidden !important; overflow-y: hidden !important; }
      :root.mobile-pointer:not(.desktop-runtime) [data-attachment-preview="true"] button { min-height: 0 !important; min-width: 0 !important; }
      :root.mobile-pointer:not(.desktop-runtime) button { min-height: 36px; min-width: 36px; }
      :root.mobile-pointer:not(.desktop-runtime) .yuri-mobile-composer-surface { min-height: min-content !important; }
    `;
    document.head.appendChild(style);
    injected.add(style);
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    injected.add(host);
    return host;
}

describe('mobile composer overflow and swap contract', () => {
    test('touch spacing preserves the shared textarea and highlight padding', () => {
        const spacingRule = mobileCss.match(/:root\.mobile-pointer:not\(\.desktop-runtime\)\s+\.py-2[^{}]*\{[^}]*\}/)?.[0];
        expect(spacingRule).toBeTruthy();
        const host = mountStyledFixture('<textarea data-chat-input="true" class="py-2"></textarea><div data-composer-highlight="true"></div><div class="py-2" data-unrelated></div>');
        const style = document.createElement('style');
        document.head.appendChild(style);
        injected.add(style);
        const textarea = host.querySelector('textarea')!;
        const highlight = host.querySelector<HTMLElement>('[data-composer-highlight]')!;
        for (const padding of ['10px 12px', '22px 12px 8px', '16px 12px 8px']) {
            style.textContent = `[data-chat-input], [data-composer-highlight] { padding: ${padding}; } ${spacingRule}`;
            expect(getComputedStyle(textarea).paddingTop).toBe(getComputedStyle(highlight).paddingTop);
            expect(getComputedStyle(textarea).paddingBottom).toBe(getComputedStyle(highlight).paddingBottom);
        }
        expect(getComputedStyle(host.querySelector('[data-unrelated]')!).paddingTop).toBe('12px');
    });

    test('keeps composer send and stop controls at their authored compact size', () => {
        expect(mobileCss).toContain('button[data-composer-send="true"]');
        expect(mobileCss).toContain('[data-composer-send="true"][role="button"]');
        expect(mobileCss).toContain('button[data-composer-stop="true"]');
        expect(mobileCss).toContain('[data-composer-stop="true"][role="button"]');
        expect(mobileCss).toMatch(
            /button\[data-composer-send="true"\][\s\S]*button\[data-composer-stop="true"\][^{]*\{[^}]*min-height:\s*0\s*!important;[^}]*min-width:\s*0\s*!important;/,
        );
        expect(chatInputSource.match(/data-composer-send="true"/g)).toHaveLength(2);
        expect(chatPromptComposerSource).toContain('data-composer-send="true"');
    });

    test('keeps Composer clippers, min-content surface, and highlight dpt contract', () => {
        expect(mobileCss).toContain('[data-composer-content="true"] .overflow-hidden');
        expect(mobileCss).toContain('[data-composer-input-shell="true"]');
        expect(mobileCss).toContain('[data-attachment-preview="true"]');
        expect(mobileCss).toContain('[data-message-image-slot="true"]');
        expect(mobileCss).toContain('[data-user-message-bubble="true"]');
        expect(mobileCss).toContain('[data-user-message-clamp="true"]');
        expect(mobileCss).toContain('[data-user-message-collapse="true"]');
        expect(mobileCss).toContain('[data-user-message-body]:has([data-user-message-clamp="true"]) [data-message-files]');
        expect(mobileCss).toContain('Composer clip shells must stay clippers');
        expect(mobileCss).toContain('min-height: min-content');
        expect(mobileCss).toContain('[data-composer-highlight="true"]');
        expect(mobileCss).toContain('font-size: calc(16 * var(--dpt)) !important');
    });

    test('composer wrappers stay clippers under mobile-pointer', () => {
        const host = mountStyledFixture(`<div data-composer-content="true"><div class="overflow-hidden" data-testid="section"></div><div data-composer-input-shell="true" class="overflow-hidden" data-testid="shell"></div></div><div class="overflow-hidden" data-testid="unrelated"></div>`);
        expect(getComputedStyle(host.querySelector('[data-testid="section"]')!).overflowY).toBe('hidden');
        expect(getComputedStyle(host.querySelector('[data-testid="shell"]')!).overflowY).toBe('hidden');
        expect(getComputedStyle(host.querySelector('[data-testid="unrelated"]')!).overflowY).toBe('auto');
    });

    test('declares alternating transform layers and snap-only transition', () => {
        expect(mobileCss).toContain('@property --yuri-mobile-composer-swap');
        expect(mobileCss).toMatch(/\.yuri-mobile-composer-expanded-layer\s*\{[^}]*transform:\s*none/s);
        expect(mobileCss).toMatch(/data-yuri-composer-swap-phase="snapping"[\s\S]*?\.yuri-mobile-composer-expanded-layer\s*\{[^}]*min\(1, var\(--yuri-mobile-composer-swap\) \* 2\) \* 110%/s);
        expect(mobileCss).toMatch(/\.yuri-mobile-composer-compact-layer\s*\{[^}]*width:\s*80%;[^}]*background:\s*var\(--surface-background\);[^}]*box-shadow:[\s\S]*?--yuri-mobile-glass-highlight[^}]*opacity:\s*max\(0, calc\(var\(--yuri-mobile-composer-swap\) \* 2 - 1\)\)/s);
        expect(mobileCss).toMatch(/\.dark \.yuri-mobile-composer-compact-layer\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--surface-background\), var\(--surface-foreground\) 8%\)/s);
        expect(mobileCss).toMatch(/data-yuri-composer-swap-phase="snapping"[^}]*transition:\s*--yuri-mobile-composer-swap 240ms/s);
        expect(mobileCss).toMatch(/data-yuri-composer-swap-phase="tracking"[^}]*transition:\s*none/s);
        expect(chatInputSource).toContain('data-yuri-composer-compact-surface="true"');
        expect(chatInputSource).toContain('yuri-mobile-composer-compact-preview');
        expect(chatInputSource).toContain('yuri-mobile-composer-compact-preview--placeholder');
        expect(chatInputSource).toContain('placeholder: composerPlaceholder');
        expect(chatInputSource).toContain('{message.trim() ? message : holdToTalkEnabled ? speechPlaceholder : composerPlaceholder}');
        expect(chatInputSource).toMatch(
            /inputMode === 'shell'\s*\?\s*t\('chat\.chatInput\.placeholder\.shell'\)\s*:\s*isMobile\s*\?\s*t\('chat\.chatInput\.placeholder\.chatCompact'\)\s*:\s*t\('chat\.chatInput\.placeholder\.chat'\)/,
        );
        expect(chatInputSource).not.toContain("t('chat.chatInput.placeholder.compactTap')");
        expect(mobileCss).toContain('.yuri-mobile-composer-compact-preview--placeholder');
    });

    test('shows the background-work bar with the expanded composer and fades it out with the compact pill', () => {
        expect(chatContainerSource).toMatch(/\{isMobile \? <MobileBackgroundWorkBar /);
        expect(chatContainerSource).not.toMatch(/isExpandedInput \? <MobileBackgroundWorkBar/);
        expect(mobileCss).toMatch(/\.yuri-mobile-background-work-bar\s*\{[^}]*opacity:\s*calc\(1 - min\(1, var\(--yuri-mobile-composer-swap, 0\) \* 2\)\)/s);
        expect(mobileCss).toMatch(/data-yuri-composer-swap-rest="compact"\]\s*:is\(\.yuri-mobile-composer-expanded-layer, \.yuri-mobile-background-work-bar\)/);
    });

    test('anchors primary transcript actions together outside both composer states', () => {
        expect(mobileCss).not.toMatch(/\.yuri-mobile-composer-foot--overlay\s*>\s*div:first-child[^{]*\{[^}]*--yuri-mobile-composer-swap/s);
        expect(mobileCss).toMatch(/\.yuri-scroll-to-bottom--expanded\s*\{[^}]*z-index:\s*30;[^}]*bottom:\s*var\(--yuri-chat-foot-inset\)[^}]*opacity:\s*calc\(1 - min\(1, var\(--yuri-mobile-composer-swap\) \* 2\)\)/s);
        expect(mobileCss).toMatch(/\.yuri-scroll-to-bottom--compact\s*\{[^}]*opacity:\s*max\(0, calc\(var\(--yuri-mobile-composer-swap\) \* 2 - 1\)\)/s);
        expect(chatSessionFrameSource).toContain('<TranscriptScrollControls');
        expect(chatSessionFrameSource).not.toContain('<ScrollToBottomButton');
        expect(chatContainerSource).not.toContain('<ScrollToBottomButton');
        const primaryInput = chatContainerSource.match(/<ChatInput\s+key="composer-input"[\s\S]*?\/>/)?.[0];
        expect(primaryInput).toBeDefined();
        expect(primaryInput).not.toContain('showScrollToBottom=');
        expect(primaryInput).not.toContain('onScrollToBottom=');
        const controlsRule = mobileCss.match(/\.yuri-mobile-composer-foot--overlay\s*>\s*\.yuri-transcript-scroll-controls\s*\{([^}]*)\}/s)?.[1];
        expect(controlsRule).toContain('--yuri-transcript-controls-swap: 0');
        expect(controlsRule).toContain('var(--yuri-chat-foot-inset)');
        expect(controlsRule).toContain('var(--yuri-transcript-compact-inset, var(--yuri-chat-foot-inset))');
        expect(controlsRule).not.toContain('var(--yuri-mobile-composer-swap');
        expect(mobileCss).toMatch(/data-yuri-composer-swap-rest="compact"\]\s*>\s*\.yuri-mobile-composer-foot--overlay\s*>\s*\.yuri-transcript-scroll-controls\s*\{[^}]*--yuri-transcript-controls-swap:\s*1/s);
        expect(mobileCss).toMatch(/\.yuri-chat-composer-swap-scope:is\(\s*\[data-yuri-composer-swap-phase="tracking"\],\s*\[data-yuri-composer-swap-phase="snapping"\]\s*\)\s*\.yuri-transcript-scroll-controls\s*\{\s*display:\s*none/s);
        const controls = readFileSync(join(here, '../components/chat/components/TranscriptScrollControls.tsx'), 'utf-8');
        expect(controls).toContain('className="chat-input-column"');
        expect(controls).toContain('yuri-transcript-scroll-controls-row mx-auto flex items-center justify-end gap-2');
        expect(controls).not.toContain('restart');
        expect(chatInputSource).toContain('placement="compact"');
        expect(chatInputSource).toContain('yuri-mobile-composer-compact-chrome--with-scroll');
        expect(chatInputSource).toContain('yuri-mobile-composer-compact-chrome--aborting');
        expect(chatInputSource).toContain('yuri-mobile-composer-compact-chrome--sending');
        expect(chatInputSource).toContain('data-mobile-composer-compact-slot="trailing"');
        expect(readFileSync(join(here, '../components/chat/components/ScrollToBottomButton.tsx'), 'utf-8')).toContain(
            "isCompactInline ? 'ghost' : 'outline'",
        );
    });

    test('removes timelines, shrink publishing, and geometry mutation', () => {
        expect(mobileCss).not.toContain('scroll-timeline');
        expect(mobileCss).not.toContain('animation-timeline');
        expect(mobileCss).not.toContain('--yuri-mobile-composer-shrink');
        expect(mobileCss).not.toContain('@keyframes yuri-mobile-composer-');
        const establishingDraftShell = chatContainerSource.slice(
            chatContainerSource.indexOf('if ((draftSubmitting || draftEstablishing) && draftPendingMessage)'),
            chatContainerSource.indexOf('if (draftSubmitting || draftEstablishing)'),
        );
        const hydratingShell = chatContainerSource.slice(
            chatContainerSource.indexOf('if (isSessionHydrating)', chatContainerSource.indexOf('if (draftSubmitting || draftEstablishing)')),
            chatContainerSource.indexOf('if (renderedViewportMessages.length === 0 && !sessionIsWorking)'),
        );
        const transcriptShell = chatContainerSource.slice(
            chatContainerSource.lastIndexOf('<ChatSessionFrame shell={shell}>'),
            chatContainerSource.indexOf('const MemoizedChatContainerContent'),
        );
        // Feet are built by ComposerFoot: the overlay class comes from its `overlay` prop
        // (default on), so every swap-scope shell must render at least one overlay foot.
        const composerFootSource = readFileSync(join(here, '../components/chat/ComposerFoot.tsx'), 'utf-8');
        expect(composerFootSource).toContain("isMobile && overlay && 'yuri-mobile-composer-foot--overlay'");
        // ChatSessionFrame is the only place the scope class is bound; a shell
        // binds it unless it opts out with `swap={false}`.
        expect(chatSessionFrameSource.match(/'yuri-chat-composer-swap-scope'/g)).toHaveLength(1);
        for (const shell of [establishingDraftShell, hydratingShell, transcriptShell]) {
            expect(shell.match(/<ChatSessionFrame shell=\{shell\}>/g)).toHaveLength(1);
            const overlayFeet = (shell.match(/yuri-mobile-composer-foot--overlay/g)?.length ?? 0)
                + (shell.match(/<ChatSessionFoot\b(?![^>]*overlay=\{false\})/g)?.length ?? 0);
            expect(overlayFeet).toBeGreaterThanOrEqual(1);
        }
        expect(chatContainerSource.match(/<ChatSessionFrame shell=\{shell\}>/g)).toHaveLength(3);
        expect(chatContainerSource).not.toContain('yuri-chat-composer-swap-scope');
        for (const source of [chatContainerSource, chatSessionShellSource, chatInputSource, autoFollowSource]) {
            expect(source).not.toContain("setProperty('--yuri-mobile-composer-shrink'");
            expect(source).not.toContain("setProperty('--yuri-chat-foot-inset'");
            expect(source).not.toContain('publishMobileComposerShrink');
        }
    });

    test('remote sessions share the same scroll-collapse wiring as local ones', () => {
        // Remote once had a parallel copy of the transcript shell that never
        // bound the swap scope, so swipe-to-collapse silently did nothing there.
        expect(remoteChatContainerSource).toContain('useChatSessionShell(');
        // Only a primary presentation collapses; the rendered behavior is covered in
        // RemoteChatContainer.composer.test.tsx.
        expect(remoteChatContainerSource).toMatch(/<ChatSessionFrame[^>]*swap=\{Boolean\(sessionId\) && composerPresentation === 'primary'\}/);
        expect(remoteChatContainerSource).not.toContain('yuri-chat-composer-swap-scope');
        expect(remoteChatContainerSource).not.toContain('useMobileComposerSwap');
        expect(remoteChatContainerSource).not.toContain('composerSwapScopeRef');
        expect(chatSessionShellSource).toContain('const composerSwapScopeRef = React.useRef<HTMLDivElement>(null);');
        expect(chatSessionFrameSource).toContain('ref={swap ? shell.composerSwapScopeRef : undefined}');
    });

    test('keeps fixed inset and pin accessibility contracts', () => {
        expect(mobileCss).toMatch(/--yuri-chat-foot-inset:\s*var\(\s*--yuri-mobile-composer-occupancy,\s*calc\(\s*8rem/);
        expect(mobileCss).toMatch(/data-yuri-composer-swap-phase="snapping"\]\s*>\s*\.yuri-mobile-composer-foot--overlay\s*\{[^}]*transition:\s*--yuri-mobile-composer-swap 240ms/s);
        expect(mobileCss).not.toMatch(/\.yuri-mobile-composer-foot\s*\{[^}]*--yuri-mobile-composer-swap:/s);
        expect(mobileCss).toContain('padding-bottom: var(--yuri-chat-foot-inset)');
        expect(swapHookSource).toContain('textarea[data-chat-input="true"]');
        expect(swapHookSource).toContain('[data-yuri-composer-dictation-active="true"]');
        expect(swapHookSource).toContain("root.classList.contains('yuri-keyboard-open')");
        expect(swapHookSource).toContain("applyComposerSwapForce(stateRef.current, 'expanded')");
        expect(swapHookSource).toContain("textarea?.focus({ preventScroll: true })");
        expect(swapHookSource).toContain('armExpandFocusShield');
        expect(swapHookSource).toContain("addEventListener('click', swallow, true)");
        // Expanding snap must keep the expanded layer interactive so focus sticks.
        expect(mobileCss).toMatch(
            /data-yuri-composer-swap-phase="snapping"\]\[data-yuri-composer-swap-rest="expanded"\][\s\S]*?\.yuri-mobile-composer-compact-layer[\s\S]*?pointer-events:\s*none/,
        );
        expect(mobileCss).not.toMatch(
            /data-yuri-composer-swap-phase="snapping"\]\s*:is\(\.yuri-mobile-composer-expanded-layer,\s*\.yuri-mobile-composer-compact-layer\)/,
        );
        expect(mobileCss).toMatch(/prefers-reduced-motion:\s*reduce[\s\S]*transition-duration:\s*0ms/);
        expect(mobileCss).toMatch(/prefers-reduced-transparency:\s*reduce[\s\S]*\.yuri-mobile-composer-compact-layer/);
    });

    test('hides web composer chrome when the iOS native overlay is active', () => {
        expect(mobileCss).toContain(':root.yuri-native-ios-composer');
        expect(mobileCss).toContain('--yuri-native-composer-height');
        expect(mobileCss).not.toMatch(
            /:root\.yuri-native-ios-composer \.yuri-chat-composer-swap-scope\s*\{[^}]*--yuri-mobile-composer-swap:\s*0\s*!important/,
        );
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer\s*\{[^}]*--yuri-chat-foot-inset:\s*calc\(\s*var\(--yuri-native-composer-height/,
        );
        expect(mobileCss).toContain('--yuri-native-composer-accessory');
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer \.yuri-mobile-composer-expanded-layer\s*\{[^}]*transform:\s*none\s*!important;[^}]*opacity:\s*1\s*!important/,
        );
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer \.yuri-mobile-composer-foot--overlay \[data-native-composer-accessories\]\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*calc\(\s*var\(--yuri-native-composer-height/,
        );
        expect(mobileCss).not.toMatch(
            /:root\.yuri-native-ios-composer \.yuri-mobile-composer-foot--overlay \[data-native-composer-accessories\]\s*\{[^}]*padding-bottom:\s*8px/,
        );
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer \.yuri-mobile-composer-foot--overlay \[data-native-composer-accessories\]\s*\{[^}]*opacity:\s*calc\(1 - min\(1, var\(--yuri-native-composer-dock/,
        );
        expect(mobileCss).toMatch(
            /data-yuri-native-composer-dock="away"[\s\S]*?\[data-native-composer-accessories\][\s\S]*?pointer-events:\s*none/,
        );
        expect(swapHookSource).toContain('publishNativeComposerDock');
        expect(mobileCss).not.toContain('[data-native-composer-accessories]:has(*)::before');
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer \.yuri-composer-queue\s*\{[^}]*margin-bottom:\s*0/,
        );
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer \.yuri-composer-queue \[data-yuri-queue-composer-overlap\]\s*\{[^}]*display:\s*none/,
        );
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer \.yuri-composer-queue \[data-yuri-queue-card-body\]\s*\{[^}]*padding-top:\s*0\.375rem;[^}]*padding-bottom:\s*0\.375rem/,
        );
        expect(queuedChipsSource).toContain('data-yuri-queue-composer-overlap');
        expect(queuedChipsSource).toContain('data-yuri-queue-card');
        expect(queuedChipsSource).toContain("'yuri-composer-queue relative z-0 -mb-5 w-full'");
        expect(queuedChipsSource).toMatch(/data-yuri-queue-composer-overlap[\s\S]*isMobile \? 'h-4' : 'h-5'/);
        expect(mobileCss.match(/\.yuri-composer-queue\s*\{[^}]*margin-bottom:\s*0/g)).toHaveLength(1);
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer \.yuri-scroll-to-bottom--expanded,\s*:root\.yuri-native-ios-composer \.yuri-scroll-to-bottom--compact/,
        );
        expect(chatInputSource).toContain('data-native-composer-accessories');
        expect(chatInputSource).toContain('applyNativeComposerAccessoryVar');
        expect(chatInputSource).toContain('useNativeIosComposer');
        expect(chatInputSource).toContain('data-native-ios-composer');
        expect(chatInputSource).toContain('showScrollToBottom: Boolean(showScrollToBottom && onScrollToBottom)');
        expect(chatInputSource).toContain('reconcileComposerAttachmentTextDeletion');
        expect(chatInputSource).toContain('onRemoveAttachment');
        expect(chatInputSource).toContain('nativeIosComposerActive ? null');
        expect(chatInputSource).not.toContain("setProperty('--yuri-chat-foot-inset'");
        expect(chatContainerSource).not.toContain('canUseNativeIosComposer');
        expect(chatSessionShellSource).toMatch(
            /useMobileComposerSwap\(\{\s*enabled:\s*isMobile,/,
        );
        expect(mobileAppSource).toContain("root.classList.contains('yuri-native-ios-composer')");
        expect(mobileAppSource).toContain('unwindKeyboardShell');
        expect(mobileAppSource).not.toContain('getNativeIosComposerPlugin().blur()');
        expect(mobileAppSource).toMatch(
            /if \(!isActive && platform === 'ios'\)\s*\{[^}]*isComposerKeyboardTarget\(active\)\) active\.blur\(\)/,
        );
        expect(nativeComposerPluginSource).toMatch(
            /forName: UIApplication\.didEnterBackgroundNotification[^}]*composerView\?\.blurInput\(\)/,
        );
        expect(mobileAppSource).toMatch(
            /yuri-native-ios-composer[\s\S]*unwindKeyboardShell\(\)/,
        );
        expect(mobileAppSource).toContain("setVar('--yuri-kb-layout', 0)");
    });

    /**
     * A source regex cannot tell which foot-inset declaration actually wins.
     * The native reservation used to be scoped to `.yuri-chat-composer-swap-scope`
     * while the web default was scoped to `:root.mobile-pointer:not(...)` and
     * the same scope class — one extra compound selector, so the web default
     * out-specified it and the transcript reserved a fixed 8rem no matter how
     * tall the native pill plus the queued-message strip really were. Resolve
     * the value through the cascade so weight, not source order, is asserted.
     */
    test('native iOS foot inset wins the cascade over the fixed web reservation', () => {
        const footInsetRules: string[] = [];
        for (let cursor = 0; ;) {
            const declaration = mobileCss.indexOf('--yuri-chat-foot-inset:', cursor);
            if (declaration === -1) break;
            const blockEnd = mobileCss.indexOf('}', declaration);
            const blockStart = mobileCss.lastIndexOf('{', declaration);
            footInsetRules.push(mobileCss.slice(mobileCss.lastIndexOf('}', blockStart) + 1, blockEnd + 1));
            cursor = blockEnd + 1;
        }
        // Every declaration is in the fixture, so a third one cannot be added
        // without this assertion resolving it too.
        expect(footInsetRules).toHaveLength(2);

        const resolveFootInset = (nativeIos: boolean): string => {
            document.documentElement.className = nativeIos
                ? 'mobile-pointer yuri-native-ios-composer'
                : 'mobile-pointer';
            const style = document.createElement('style');
            style.textContent = `
              :root {
                --yuri-native-composer-height: 90px;
                --yuri-native-composer-accessory: 100px;
                --yuri-safe-area-bottom-visual: 34px;
              }
              ${footInsetRules.join('\n')}
            `;
            document.head.appendChild(style);
            injected.add(style);
            return getComputedStyle(document.documentElement)
                .getPropertyValue('--yuri-chat-foot-inset')
                .replace(/\s+/g, '');
        };

        expect(resolveFootInset(false)).toBe('var(--yuri-mobile-composer-occupancy,calc(8rem+34px))');
        expect(resolveFootInset(true)).toBe('calc(90px+100px)');
    });

    test('queue card tuck stays on web and Android; native iOS hides the overlap', () => {
        const start = mobileCss.indexOf(':root.yuri-native-ios-composer .yuri-composer-queue {');
        const end = mobileCss.indexOf('/* Static ancestors so absolute docking', start);
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const queueCss = mobileCss.slice(start, end);

        const mountQueue = (nativeIos: boolean) => {
            document.documentElement.className = nativeIos ? 'yuri-native-ios-composer' : '';
            const style = document.createElement('style');
            style.textContent = `
              .yuri-composer-queue { margin-bottom: -1.25rem; }
              [data-yuri-queue-card-body] { padding-top: 0.25rem; padding-bottom: 0.25rem; }
              [data-yuri-queue-composer-overlap] { height: 1rem; }
              ${queueCss}
            `;
            document.head.appendChild(style);
            injected.add(style);
            const host = document.createElement('div');
            host.innerHTML = `
              <div class="yuri-composer-queue">
                <div data-yuri-queue-card="">
                  <div data-yuri-queue-card-body=""></div>
                  <div data-yuri-queue-composer-overlap=""></div>
                </div>
              </div>
            `;
            document.body.appendChild(host);
            injected.add(host);
            return {
                queue: host.querySelector<HTMLElement>('.yuri-composer-queue')!,
                body: host.querySelector<HTMLElement>('[data-yuri-queue-card-body]')!,
                overlap: host.querySelector<HTMLElement>('[data-yuri-queue-composer-overlap]')!,
            };
        };

        const web = mountQueue(false);
        expect(getComputedStyle(web.queue).marginBottom).toBe('-20px');
        expect(getComputedStyle(web.overlap).display).not.toBe('none');
        expect(getComputedStyle(web.overlap).height).toBe('16px');
        expect(getComputedStyle(web.body).paddingTop).toBe('4px');
        expect(getComputedStyle(web.body).paddingBottom).toBe('4px');

        const ios = mountQueue(true);
        expect(getComputedStyle(ios.queue).marginBottom).toBe('0px');
        expect(getComputedStyle(ios.overlap).display).toBe('none');
        expect(getComputedStyle(ios.body).paddingTop).toBe('6px');
        expect(getComputedStyle(ios.body).paddingBottom).toBe('6px');
    });

    test('settings inputBarOffset applies only in the native app while the keyboard is down', () => {
        expect(chatInputSource).toContain('isMobile && isCapacitorApp() && !nativeIosComposerActive && inputBarOffset > 0 && !mobileTextareaFocused');
    });

    test('idle draft feet stay in-flow while the establishing draft uses the overlay contract', () => {
        expect(mobileCss).toMatch(
            /\.yuri-mobile-composer-foot:not\(\.yuri-mobile-composer-foot--overlay\)\s*\{[^}]*--yuri-mobile-composer-swap:\s*0/,
        );
        expect(mobileCss).toMatch(
            /\.yuri-mobile-composer-foot:not\(\.yuri-mobile-composer-foot--overlay\)\s+\.yuri-mobile-composer-compact-layer\s*\{[^}]*display:\s*none/,
        );
        expect(swapHookSource).toContain('clearComposerSwap');
        const establishingDraftShell = chatContainerSource.slice(
            chatContainerSource.indexOf('if ((draftSubmitting || draftEstablishing) && draftPendingMessage)'),
            chatContainerSource.indexOf('if (draftSubmitting || draftEstablishing)'),
        );
        const idleDraftShell = chatContainerSource.slice(
            chatContainerSource.indexOf('if (draftSubmitting || draftEstablishing)'),
            chatContainerSource.indexOf('if (!currentSessionId)', chatContainerSource.indexOf('if (draftSubmitting || draftEstablishing)')),
        );
        expect(establishingDraftShell).toContain('<ChatSessionFoot key="composer-foot"');
        expect(establishingDraftShell).not.toContain('overlay={false}');
        expect(establishingDraftShell).not.toContain('invisible');
        expect(establishingDraftShell).toContain('<ChatSessionFrame shell={shell}>');
        // The same keyed foot keeps the editor mounted; only its positioning changes.
        expect(idleDraftShell).toContain('<ChatSessionFoot');
        expect(idleDraftShell).toContain('key="composer-foot"');
        expect(idleDraftShell).toContain('overlay={false}');
        expect(idleDraftShell).toContain('yuri-draft-center');
    });

    test('native iOS in-flow feet reserve the pill so draft pickers sit above the input', () => {
        expect(mobileCss).toMatch(
            /:root\.yuri-native-ios-composer\s+\.yuri-mobile-composer-foot:not\(\.yuri-mobile-composer-foot--overlay\)\s*\{[^}]*padding-bottom:\s*calc\(\s*var\(--yuri-native-composer-height/,
        );
        expect(chatInputSource).toContain('yuri-mobile-draft-target-selectors');
        expect(chatInputSource).toContain('data-native-composer-accessories');
        // Once submission claims the draft target, its project/branch selectors
        // stay unavailable until claim completes.
        expect(chatInputSource).toContain('&& !draftBusy');
        expect(chatInputSource).toMatch(
            /const showDraftTargetSelectors = surface\.kind === 'primary'[\s\S]*?&& !draftBusy/,
        );

        const start = mobileCss.indexOf(
            ':root.yuri-native-ios-composer\n  .yuri-mobile-composer-foot:not(.yuri-mobile-composer-foot--overlay) {',
        );
        expect(start).toBeGreaterThan(-1);
        const end = mobileCss.indexOf('}', start);
        const inFlowNativeCss = mobileCss.slice(start, end + 1);

        const mountFeet = (nativeIos: boolean) => {
            document.documentElement.className = nativeIos ? 'yuri-native-ios-composer' : '';
            const style = document.createElement('style');
            style.textContent = `
              :root { --yuri-native-composer-height: 88px; }
              .yuri-mobile-composer-foot { padding-bottom: 0; }
              ${inFlowNativeCss}
            `;
            document.head.appendChild(style);
            injected.add(style);
            const host = document.createElement('div');
            host.innerHTML = `
              <div class="yuri-mobile-composer-foot">
                <div data-native-composer-accessories="" data-testid="draft-accessories"></div>
              </div>
              <div class="yuri-mobile-composer-foot yuri-mobile-composer-foot--overlay">
                <div data-native-composer-accessories="" data-testid="overlay-accessories"></div>
              </div>
            `;
            document.body.appendChild(host);
            injected.add(host);
            return {
                draft: host.querySelector<HTMLElement>('.yuri-mobile-composer-foot:not(.yuri-mobile-composer-foot--overlay)')!,
                overlay: host.querySelector<HTMLElement>('.yuri-mobile-composer-foot--overlay')!,
            };
        };

        const web = mountFeet(false);
        expect(getComputedStyle(web.draft).paddingBottom).toBe('0px');
        expect(getComputedStyle(web.overlay).paddingBottom).toBe('0px');

        const ios = mountFeet(true);
        expect(getComputedStyle(ios.draft).paddingBottom).toBe('calc(88px - 8px)');
        expect(getComputedStyle(ios.overlay).paddingBottom).toBe('0px');
    });

    test('leftover session swap cannot cover the in-flow draft composer', () => {
        const host = mountStyledFixture(`
          <style>
            .yuri-mobile-composer-expanded-layer {
              opacity: calc(1 - min(1, var(--yuri-mobile-composer-swap) * 2));
            }
            .yuri-mobile-composer-compact-layer {
              opacity: max(0, calc(var(--yuri-mobile-composer-swap) * 2 - 1));
              pointer-events: none;
            }
            .yuri-mobile-composer-foot:not(.yuri-mobile-composer-foot--overlay) {
              --yuri-mobile-composer-swap: 0;
            }
            .yuri-mobile-composer-foot:not(.yuri-mobile-composer-foot--overlay)
              .yuri-mobile-composer-compact-layer {
              display: none;
            }
          </style>
          <div style="--yuri-mobile-composer-swap: 1">
            <div class="yuri-mobile-composer-foot">
              <div class="yuri-mobile-composer-expanded-layer" data-testid="draft-expanded"></div>
              <div class="yuri-mobile-composer-compact-layer" data-testid="draft-compact"></div>
            </div>
            <div class="yuri-mobile-composer-foot yuri-mobile-composer-foot--overlay">
              <div class="yuri-mobile-composer-compact-layer" data-testid="overlay-compact"></div>
            </div>
          </div>
        `);
        const draftFoot = host.querySelector<HTMLElement>('.yuri-mobile-composer-foot:not(.yuri-mobile-composer-foot--overlay)')!;
        const draftCompact = host.querySelector('[data-testid="draft-compact"]')!;
        const overlayCompact = host.querySelector('[data-testid="overlay-compact"]')!;
        expect(getComputedStyle(draftFoot).getPropertyValue('--yuri-mobile-composer-swap').trim()).toBe('0');
        expect(getComputedStyle(draftCompact).display).toBe('none');
        expect(getComputedStyle(overlayCompact).display).not.toBe('none');
    });

    test('conversation quote chips stay visible under native iOS composer and keep high-contrast quote bar', () => {
        const quoteChipsSource = readFileSync(join(here, '../components/chat/ComposerQuoteChips.tsx'), 'utf-8');
        const userTextPartSource = readFileSync(join(here, '../components/chat/message/parts/UserTextPart.tsx'), 'utf-8');
        const selectionMenuSource = readFileSync(join(here, '../components/chat/message/TextSelectionMenu.tsx'), 'utf-8');
        expect(quoteChipsSource).toContain('border-[var(--markdown-blockquote-border,var(--interactive-border))]');
        expect(userTextPartSource).toContain('border-[var(--markdown-blockquote-border,var(--interactive-border))]');
        expect(chatInputSource).toContain('data-native-composer-quotes="true"');
        expect(mobileCss).toContain('[data-native-composer-accessories]:has([data-native-composer-quotes="true"])');
        expect(selectionMenuSource).toContain("yuri:composer-expand");
        expect(selectionMenuSource).toContain('nativeIosComposerSession.focus()');
        expect(swapHookSource).toContain("useEventListener('yuri:composer-expand', expandComposer, windowTarget)");
    });
});
