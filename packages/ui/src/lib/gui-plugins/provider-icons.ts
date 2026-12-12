import { validateGuiSvg } from './file-icons';

export const GUI_PROVIDER_ICON_REGISTRY = 'yuri.provider-icon';
type Icon = { providerID: string; dark: string; light: string };

function source(value: unknown) {
    if (typeof value !== 'string' || value.length > 32768) return;
    if (/^data:image\/(png|webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return value;
    return validateGuiSvg(value);
}

export function providerIcon(value: unknown): Icon | undefined {
    if (!value || typeof value !== 'object' || !('providerID' in value)) return;
    const { providerID } = value;
    if (typeof providerID !== 'string' || !providerID.trim() || providerID.length > 256) return;
    const dark = source('icon' in value ? value.icon : 'svg' in value ? value.svg : undefined);
    const light = source('lightIcon' in value ? value.lightIcon : 'lightSvg' in value ? value.lightSvg : undefined) ?? dark;
    if (dark && light) return { providerID, dark, light };
}

async function raster(uri: string) {
    const image = new Image();
    image.src = uri;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (!ctx || !image.naturalWidth || !image.naturalHeight) return;
    const scale = 64 / Math.max(image.naturalWidth, image.naturalHeight);
    const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
    ctx.drawImage(image, (64 - w) / 2, (64 - h) / 2, w, h);
    return canvas.toDataURL('image/png');
}

export async function rasterProviderIcons(icons: readonly Icon[]) {
    if (!icons.length) return [];
    const sources = [...new Set(icons.flatMap(icon => [icon.dark, icon.light]))];
    const images = new Map<string, string>();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, sources.length) }, async () => {
        while (next < sources.length) {
            const uri = sources[next++];
            try {
                const png = await raster(uri);
                if (png) images.set(uri, png);
            } catch { /* A broken image must not invalidate other plugins or pages. */ }
        }
    }));
    const rows: Icon[] = [];
    let bytes = 0;
    for (const icon of icons) {
        const dark = images.get(icon.dark), light = images.get(icon.light) ?? dark;
        if (!dark || !light || bytes + dark.length + light.length > 256 * 1024) continue;
        bytes += dark.length + light.length;
        rows.push({ providerID: icon.providerID, dark, light });
    }
    return rows;
}
