import { computed, Image } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { getFileTypeIconHref } from '../ui/src/lib/fileTypeIconResolution';
import artwork from './assets/file-type-icons.json';

const icons: Readonly<Record<string, string>> = artwork;
const maxCachedIconSources = 256;
const sources = new Map<string, string>();

export function NativeFileTypeIcon(props: { path: string; isDirectory?: boolean; size?: number }) {
  const source = computed(() => {
    const scheme = colorScheme();
    const name = getFileTypeIconHref(props.path, { isDirectory: props.isDirectory, themeVariant: scheme }).slice(1);
    const candidate = Object.hasOwn(icons, name) ? name : name.replace(/_light$/, '');
    const id = Object.hasOwn(icons, candidate) ? candidate : 'document';
    const color = String(token('muted-foreground')), key = `${id}|${color}`;
    const cached = sources.get(key);
    if (cached) { sources.delete(key); sources.set(key, cached); return cached; }
    const result = 'data:image/svg+xml,' + encodeURIComponent(icons[id].replace(/currentColor/g, color));
    sources.set(key, result);
    if (sources.size > maxCachedIconSources) { const oldest = sources.keys().next().value; if (oldest !== undefined) sources.delete(oldest); }
    return result;
  });
  return <Image src={source()} fadeDuration={0} accessible={false} style={{ width: props.size ?? 16, height: props.size ?? 16, flexShrink: 0 }} />;
}
