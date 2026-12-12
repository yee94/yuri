import { Clipboard, computed, signal, View, windowSize } from 'nsh';
import { colorScheme } from './appearance-colors';
import { Button, TextView, type TextViewStyles } from 'nsh/base';
import { DualLimitLru } from '../ui/src/lib/dualLimitLru';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { nativeAppearance } from './appearance';
import { NativeContentImage, type NativeMessageImageGallery } from './native-image-preview';
import { Icon } from './Icon';
import { t } from './i18n';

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
const diagrams = new DualLimitLru<string, Diagram | null>({ maxEntries: 100, maxBytes: 8 * 1024 * 1024 });

function nativeDiagram(source: string, colors: Record<string, string>, layout: MermaidLayoutModule['layoutMermaidDiagram']): Diagram | null {
  if (source.length > 50_000) return null;
  const key = JSON.stringify([colors, new Date().toDateString(), source]);
  const cached = diagrams.get(key);
  if (cached !== undefined) return cached;
  let result: Diagram | null = null;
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
    result = { src: 'data:image/svg+xml,' + encodeURIComponent(nativeSVG), width, height };
  } catch {
    // Incomplete streamed and unsupported fences keep their selectable source.
  }
  diagrams.set(key, result, 2 * (key.length + (result?.src.length ?? 0)));
  return result;
}

export function NativeMessageMermaid(props: { source: string; meta?: string; current?: () => boolean; styles?: TextViewStyles; messageGallery?: NativeMessageImageGallery; galleryKey?: string; galleryOrder?: number }) {
  const diagram = computed(() => {
    void mermaidReady();
    const mod = mermaidMod;
    if (!mod) {
      ensureMermaidLoaded();
      return null;
    }
    const scheme = colorScheme();
    return nativeDiagram(props.source, mod.mermaidThemeColors(nativeAppearance.current()?.webTheme?.[scheme] ?? getDefaultTheme(scheme === 'dark')), mod.layoutMermaidDiagram);
  });
  return <If when={!!diagram()} else={<TextView document={{ blocks: [{ type: 'codeBlock', code: props.source, language: 'mermaid', meta: props.meta }] }}
    selectable styles={props.styles} codeBlockActions={[{ id: 'copy' }]} />}>
    <View class="rounded-xl border border-border bg-card p-2">
      <NativeContentImage testID="message-mermaid" label="Mermaid" src={diagram()?.src ?? ''} current={props.current} active={props.current?.()}
        messageGallery={props.messageGallery} galleryKey={props.galleryKey} galleryOrder={props.galleryOrder}
        width={diagram()?.width} height={diagram()?.height} frameWidth={windowSize().width}
        frameHeight={Math.min(384, Math.max(192, windowSize().height * .7))} radius={8} frameClass="bg-card" />
      <Button class="absolute right-2 top-2 h-8 w-8 min-h-0 items-center justify-center rounded-lg bg-card" accessibilityLabel={t('markdownRenderer.mermaid.actions.copySourceTitle')}
        onPress={() => { if (props.current?.() !== false) void Clipboard.writeText(props.source).catch(() => {}); }}>
        <Icon name="file-copy" size={16} />
      </Button>
    </View>
  </If>;
}
