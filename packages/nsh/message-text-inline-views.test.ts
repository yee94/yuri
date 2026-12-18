import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const directory = path.dirname(fileURLToPath(import.meta.url));

function mountMessageText(os: 'macos' | 'ios', props: Record<string, unknown>, hasRefs = false) {
  const source = readFileSync(path.join(directory, 'message-text.tsx'), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const TextView = Object.assign('TextView', {
    parse: vi.fn((md: string) => ({ blocks: [{ type: 'paragraph', content: [{ type: 'text', text: md }] }] })),
  });
  let capturedProps: Record<string, unknown> = {};
  const exports: Record<string, unknown> = {};

  const nsh = {
    cleanup: () => {},
    computed: <T,>(fn: (prev?: T) => T) => {
      let initialized = false;
      let value: T | undefined;
      return () => {
        value = fn(initialized ? value : undefined);
        initialized = true;
        return value as T;
      };
    },
    effect: (fn: () => void) => { fn(); },
    signal: <T,>(initial: T) => {
      let current = initial;
      const getter = () => current;
      getter.set = (next: T) => { current = next; };
      return getter;
    },
    untracked: <T,>(fn: () => T) => fn(),
    platform: { os, desktop: os === 'macos' },
    colorScheme: () => 'dark',
    token: (name: string) => `var(--${name})`,
    Text: 'Text',
    View: 'View',
  };

  runInNewContext(code, {
    exports,
    If: 'If',
    Each: 'Each',
    jsx: (type: unknown, p: Record<string, unknown>) => {
      if (type === TextView) capturedProps = p;
      return { type, props: p };
    },
    require(id: string) {
      if (id === 'nsh' || id === './appearance-colors') return nsh;
      if (id === 'nsh/base') return { TextView };
      if (id === '../ui/src/lib/messages/references/detect') {
        return { buildMessageReferenceParts: () => (hasRefs ? [{ type: 'text', text: 'x' }] : null) };
      }
      if (id === '../ui/src/lib/theme/themes') {
        return {
          getDefaultTheme: () => ({
            colors: {
              surface: { foreground: '#eeeeee', mutedForeground: '#999999' },
              primary: { base: '#2563eb' },
              markdown: { link: '#2563eb', blockquoteBorder: '#555555' },
              interactive: { border: '#555555' },
            },
          }),
        };
      }
      if (id === '../ui/src/stores/composerQuotes') return { splitQuotedConversationMessage: () => null };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './desktop-theme') return { desktopGlassPopoverStyle: () => ({}) };
      if (id === './agent-avatar') return { NativeAgentAvatar: 'NativeAgentAvatar' };
      if (id === './appearance') {
        return { nativeAppearance: { current: () => null }, nativeChatTextStyle: () => ({ fontSize: 14, lineHeight: 22 }) };
      }
      if (id === './composer-inline-chips') return { referenceChipColors: () => ({ skill: '#000', primary: '#000' }) };
      if (id === './message-references') {
        return { decorateNativeMessageDocument: (d: unknown) => d, nativeReferenceLabel: () => '', nativeReferenceNode: 'ref' };
      }
      if (id === './message-mermaid') return { NativeMessageMermaid: 'Mermaid' };
      if (id === './transcript-search-document') return {};
      if (id === './i18n') return { t: (k: string) => k };
      if (id === './speech-document') return { indexSpeechDocument: () => () => undefined, speechAnchor: 'anchor' };
      if (id === './stream-text-fade') {
        return {
          applyStreamFadeToDocument: () => ({ blocks: [] }),
          createStreamFadeFrameDriver: () => ({ frame: () => 0, ensureRunning: () => {}, stop: () => {} }),
          createStreamTextFadeTracker: () => ({ reset: () => {}, sync: () => false, sample: () => [], hasActive: () => false }),
          indexDocumentForStreamFade: () => ({ plainText: '' }),
          isStreamFadeEnvironmentLive: () => false,
          parseFadeColor: () => null,
          resolveStreamFadeFrameMs: () => 16,
          sameStreamFadeRuns: () => true,
          STREAM_FADE_MAX_DOC_BLOCKS: 100,
          STREAM_FADE_MAX_DOC_CHARS: 10_000,
          streamFadeNow: () => 0,
        };
      }
      throw new Error(`Unexpected require in message-text.tsx: ${id}`);
    },
  });

  (exports.NativeMessageText as (p: Record<string, unknown>) => unknown)(props);
  return capturedProps.styles as { paragraph?: unknown } | undefined;
}

describe('NativeMessageText AppKit inline-view clipping guard', () => {
  it('clips paragraphs on macOS when markdown can render inline math, inline images, references, custom docs, or speech anchors', () => {
    const incoming = { paragraph: { fontSize: 14, lineHeight: 22 } };
    expect(mountMessageText('macos', { markdown: 'Exported $HOME and $a+b$', styles: incoming })?.paragraph).toEqual([
      incoming.paragraph,
      { overflow: 'hidden' },
    ]);
    expect(mountMessageText('macos', { markdown: 'Inline \\(x + y\\) formula', styles: incoming })?.paragraph).toEqual([
      incoming.paragraph,
      { overflow: 'hidden' },
    ]);
    expect(mountMessageText('macos', { markdown: 'Inline ![alt](https://example.com/a.png) image', styles: incoming })?.paragraph).toEqual([
      incoming.paragraph,
      { overflow: 'hidden' },
    ]);
    expect(mountMessageText('macos', { markdown: 'Inline <img src="https://example.com/a.png" />', styles: incoming })?.paragraph).toEqual([
      incoming.paragraph,
      { overflow: 'hidden' },
    ]);
    expect(mountMessageText('macos', { markdown: 'Plain text', referenceContext: {}, styles: incoming }, true)?.paragraph).toEqual([
      incoming.paragraph,
      { overflow: 'hidden' },
    ]);
    expect(mountMessageText('macos', { document: { blocks: [] }, styles: incoming })?.paragraph).toEqual([
      incoming.paragraph,
      { overflow: 'hidden' },
    ]);
    expect(mountMessageText('macos', {
      markdown: 'Plain text',
      speechMessageID: 'm1',
      speech: { target: () => 'm1', passage: () => null },
      styles: incoming,
    })?.paragraph).toEqual([
      incoming.paragraph,
      { overflow: 'hidden' },
    ]);
  });

  it('keeps plain prose unclipped on macOS and skips the guard when math/html are disabled or on non-macOS', () => {
    const incoming = { paragraph: { fontSize: 14, lineHeight: 22 } };
    expect(mountMessageText('macos', { markdown: 'Plain pasted text without inline views.', styles: incoming })?.paragraph).toEqual(incoming.paragraph);
    expect(mountMessageText('macos', { markdown: 'Literal $a+b$', options: { math: false }, styles: incoming })?.paragraph).toEqual(incoming.paragraph);
    expect(mountMessageText('macos', { markdown: 'Literal <img src="x" />', options: { html: false }, styles: incoming })?.paragraph).toEqual(incoming.paragraph);
    expect(mountMessageText('ios', { markdown: 'Formula $a+b$ on iOS', styles: incoming })?.paragraph).toEqual(incoming.paragraph);
  });

  it('keeps the macOS AppKit cell-leaf materialization fix in desktop/window-appearance/stage.mjs', () => {
    const stageSource = readFileSync(path.join(directory, 'desktop/window-appearance/stage.mjs'), 'utf8');
    expect(stageSource).toContain("edit('nsh-platform-macos/src/view.rs'");
    expect(stageSource).toContain('if self.is_cell_leaf() {\n            self.materialize_cell();\n        }');
  });
});
