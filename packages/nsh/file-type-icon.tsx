import { colorScheme, computed, Image, token } from 'nsh';
import { getFileTypeIconHref } from '../ui/src/lib/fileTypeIconResolution';
import artwork from './assets/file-type-icons.json';

const icons: Readonly<Record<string, string>> = artwork;
const sources = new Map<string, string>();

export function NativeFileTypeIcon(props: { path: string; isDirectory?: boolean; size?: number }) {
  const icon = computed(() => getFileTypeIconHref(props.path, { isDirectory: props.isDirectory, themeVariant: colorScheme() }).slice(1));
  const source = computed(() => {
    const name = icon();
    const id = Object.hasOwn(icons, name) ? name : name.replace(/_light$/, '');
    const color = String(token('muted-foreground'));
    const key = `${id}|${color}`;
    const cached = sources.get(key);
    if (cached) return cached;
    const svg = (Object.hasOwn(icons, id) ? icons[id] : icons.document).replace(/currentColor/g, color);
    const result = 'data:image/svg+xml,' + encodeURIComponent(svg);
    sources.set(key, result);
    return result;
  });
  return <Image src={source()} accessible={false} style={{ width: props.size ?? 16, height: props.size ?? 16, flexShrink: 0 }} />;
}
