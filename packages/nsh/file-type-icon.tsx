import { colorScheme, computed, Image, token } from 'nsh';
import { getFileTypeIconHref } from '../ui/src/lib/fileTypeIconResolution';
import artwork from './assets/file-type-icons.json';

const icons: Readonly<Record<string, string>> = artwork;
const maxCachedIconSources = 256;
const sources = new Map<string, string>();

export function NativeFileTypeIcon(props: { path: string; isDirectory?: boolean; size?: number }) {
  const icon = computed(() => getFileTypeIconHref(props.path, { isDirectory: props.isDirectory, themeVariant: colorScheme() }).slice(1));
  const source = computed(() => {
    const name = icon();
    const candidate = Object.hasOwn(icons, name) ? name : name.replace(/_light$/, '');
    const id = Object.hasOwn(icons, candidate) ? candidate : 'document';
    const color = String(token('muted-foreground'));
    const key = `${id}|${color}`;
    const cached = sources.get(key);
    if (cached) {
      sources.delete(key);
      sources.set(key, cached);
      return cached;
    }
    const svg = icons[id].replace(/currentColor/g, color);
    const result = 'data:image/svg+xml,' + encodeURIComponent(svg);
    sources.set(key, result);
    if (sources.size > maxCachedIconSources) {
      const oldest = sources.keys().next().value;
      if (oldest !== undefined) sources.delete(oldest);
    }
    return result;
  });
  return <Image src={source()} fadeDuration={0} accessible={false} style={{ width: props.size ?? 16, height: props.size ?? 16, flexShrink: 0 }} />;
}
