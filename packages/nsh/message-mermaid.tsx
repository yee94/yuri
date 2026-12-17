import { Clipboard, computed, OffscreenCanvas, signal, View, windowSize } from 'nsh';
import { drawMermaidLabels } from './mermaid-labels';
import { colorScheme } from './appearance-colors';
import { Button, TextView, type TextViewStyles } from 'nsh/base';
import { DualLimitLru } from '../ui/src/lib/dualLimitLru';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { nativeAppearance } from './appearance';
import { NativeContentImage, type NativeMessageImageGallery } from './native-image-preview';
import { Icon } from './Icon';
import { t } from './i18n';
import { paneSize } from './wide-layout';

type MermaidLayoutModule = typeof import('../ui/src/components/chat/markdown/mermaidLayout');
let mermaidMod: MermaidLayoutModule | null = null;
let mermaidLoading: Promise<void> | null = null;
const mermaidReady = signal(0);

function ensureMermaidLoaded(): void {
  if (mermaidMod || mermaidLoading) return;
  mermaidLoading = import('../ui/src/components/chat/markdown/mermaidLayout')
    .then(mod => {
      mermaidMod = mod;
      mermaidReady.set(mermaidReady() + 1);
    })
    .catch(() => {})
    .finally(() => {
      mermaidLoading = null;
    });
}

type Diagram = { src: string; width: number; height: number };
type DiagramReader = () => Diagram | null;
const diagrams = new DualLimitLru<string, DiagramReader>({ maxEntries: 100, maxBytes: 8 * 1024 * 1024 });

const drawLabel: Parameters<typeof drawMermaidLabels>[2] = async runs => {
  const measure = new OffscreenCanvas(1, 1).getContext('2d');
  let advance = 0, size = 0;
  const spans = runs.map(run => {
    const font = `${run.italic ? 'italic ' : ''}${run.weight} ${run.size}px system-ui`;
    measure.font = font;
    const x = advance;
    advance += measure.measureText(run.text).width;
    size = Math.max(size, run.size);
    return { font, x, text: run.text, color: run.color };
  });
  const width = Math.ceil(advance) + 4;
  const height = Math.ceil(size * 2), baseline = Math.ceil(size * 1.25);
  const canvas = new OffscreenCanvas(width, height), ctx = canvas.getContext('2d');
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  for (const span of spans) {
    ctx.font = span.font;
    ctx.fillStyle = span.color;
    ctx.fillText(span.text, span.x + (width - advance) / 2, baseline);
  }
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ scale: 3 })).arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { width, height, baseline, png: btoa(binary) };
};

function nativeDiagram(source: string, colors: Record<string, string>, layout: MermaidLayoutModule['layoutMermaidDiagram']): DiagramReader | null {
  if (source.length > 50_000) return null;
  const key = JSON.stringify([colors, new Date().toDateString(), source]);
  const cached = diagrams.get(key);
  if (cached !== undefined) return cached;
  const result = signal<Diagram | null>(null);
  try {
    const { svg, width, height } = layout(source);
    // NSH's SVG image renderer needs concrete paint values instead of CSS custom properties.
    const variables: Record<string, string> = Object.create(null);
    for (const [name, color] of Object.entries(colors)) {
      if (/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) variables[`--pele-${name}`] = color;
    }
    const resolve = (value: string) => value.replace(/var\((--[\w-]+)(?:,([^()]*))?\)/g, (_, name, fallback) => variables[name] ?? fallback ?? '');
    for (const [, name, value] of svg.slice(0, svg.indexOf('>')).matchAll(/(--_[\w-]+):([^;"]+)/g)) variables[name] = resolve(value);
    const nativeSVG = svg.replace(/<[^>]+>/g, tag => resolve(tag).replace(/--_[\w-]+:[^;"]+;?/g, ''))
      .replace(/^<svg[^>]+>/, tag => `${tag}<rect width="100%" height="100%" fill="${variables['--pele-bg'] ?? 'none'}"/>`);
    const ready = (content: string) => {
      const src = 'data:image/svg+xml,' + encodeURIComponent(content);
      diagrams.set(key, result, 2 * (key.length + src.length));
      result.set({ src, width, height });
    };
    if (/\p{Script=Han}/u.test(nativeSVG)) {
      diagrams.set(key, result, 2 * (key.length + nativeSVG.length));
      void drawMermaidLabels(nativeSVG, colors.fg, drawLabel).then(ready, () => ready(nativeSVG));
    } else ready(nativeSVG);
  } catch {
    // Incomplete streamed and unsupported fences keep their selectable source.
    diagrams.set(key, result, 2 * key.length);
  }
  return result;
}

export function NativeMessageMermaid(props: { source: string; meta?: string; current?: () => boolean; styles?: TextViewStyles; messageGallery?: NativeMessageImageGallery; galleryKey?: string; galleryOrder?: number }) {
  const reader = computed(() => {
    void mermaidReady();
    const mod = mermaidMod;
    if (!mod) {
      ensureMermaidLoaded();
      return null;
    }
    const scheme = colorScheme();
    return nativeDiagram(props.source, mod.mermaidThemeColors(nativeAppearance.current()?.webTheme?.[scheme] ?? getDefaultTheme(scheme === 'dark')), mod.layoutMermaidDiagram);
  });
  const diagram = () => reader()?.();
  return <If when={!!diagram()} else={<TextView document={{ blocks: [{ type: 'codeBlock', code: props.source, language: 'mermaid', meta: props.meta }] }}
    selectable styles={props.styles} codeBlockActions={[{ id: 'copy' }]} />}>
    <View class="rounded-xl border border-border bg-card p-2">
      <NativeContentImage testID="message-mermaid" label="Mermaid" src={diagram()?.src ?? ''} current={props.current} active={props.current?.()}
        messageGallery={props.messageGallery} galleryKey={props.galleryKey} galleryOrder={props.galleryOrder}
        width={diagram()?.width} height={diagram()?.height} frameWidth={paneSize().width}
        frameHeight={Math.min(384, Math.max(192, windowSize().height * .7))} radius={8} frameClass="bg-card" />
      <Button class="absolute right-2 top-2 h-8 w-8 min-h-0 items-center justify-center rounded-lg bg-card" accessibilityLabel={t('markdownRenderer.mermaid.actions.copySourceTitle')}
        onPress={() => { if (props.current?.() !== false) void Clipboard.writeText(props.source).catch(() => {}); }}>
        <Icon name="file-copy" size={16} />
      </Button>
    </View>
  </If>;
}
