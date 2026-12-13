type Style = { color: string; size: number; weight: string; italic: boolean; anchor: string };
type Run = Style & { text: string };
type Bitmap = { width: number; height: number; baseline: number; png: string };

const entities: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", '#39': "'" };
const attribute = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

function textStyle(tag: string, parent: Style): Style {
  const css = attribute(tag, 'style') ?? '';
  const value = (name: string) => new RegExp(`(?:^|;)\\s*${name}:\\s*([^;]+)`).exec(css)?.[1] ?? attribute(tag, name);
  return {
    color: value('fill') ?? parent.color,
    size: parseFloat(value('font-size') ?? '') || parent.size,
    weight: value('font-weight') ?? parent.weight,
    italic: value('font-style') === 'italic' || parent.italic,
    anchor: value('text-anchor') ?? parent.anchor,
  };
}

function textLines(head: string, body: string, style: Style) {
  const lines: { x: number; y: number; runs: Run[] }[] = [];
  const add = (attrs: string, content: string, run: Style) => {
    const x = attribute(attrs, 'x'), y = attribute(attrs, 'y');
    if (!lines.length || x !== undefined || y !== undefined) {
      lines.push({ x: Number(x ?? attribute(head, 'x') ?? 0), y: Number(y ?? attribute(head, 'y') ?? 0), runs: [] });
    }
    const text = content.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name) => entities[name]);
    if (text) lines[lines.length - 1].runs.push({ ...run, text });
  };
  if (!body.includes('<')) add(head, body, style);
  else {
    let offset = 0;
    for (const match of body.matchAll(/<tspan\b([^>]*)>([^<]*)<\/tspan>/g)) {
      if (offset !== match.index) return [];
      add(match[1], match[2], textStyle(match[1], style));
      offset += match[0].length;
    }
    if (offset !== body.length) return [];
  }
  return lines;
}

// Pele emits positioned text or one positioned tspan per line. Keep the SVG
// groups (including transforms and opacity) and use the OS for glyph fallback.
export async function drawMermaidLabels(svg: string, foreground: string, draw: (runs: Run[]) => Promise<Bitmap>) {
  const stack = [{ color: foreground, size: 16, weight: '400', italic: false, anchor: 'start' }];
  const bitmaps = new Map<string, Bitmap>();
  const output: string[] = [];
  // Leave room for the original geometry under the native 16 MiB SVG limit.
  let remaining = 16 * 1024 * 1024 - svg.length * 3;
  let offset = 0;
  for (const match of svg.matchAll(/<g\b[^>]*>|<\/g>|<text\b[^>]*>[\s\S]*?<\/text>/g)) {
    const tag = match[0];
    if (tag === '</g>') { if (stack.length > 1) stack.pop(); continue; }
    const parent = stack[stack.length - 1];
    const head = tag.slice(0, tag.indexOf('>') + 1);
    const style = textStyle(head, parent);
    if (head.startsWith('<g')) { if (!head.endsWith('/>')) stack.push(style); continue; }
    if (!/\p{Script=Han}/u.test(tag)) continue;
    const lines = textLines(head, tag.slice(head.length, -7), style);
    if (!lines.length) continue;
    const images: string[] = [];
    if (remaining <= 0) break;
    for (const line of lines) {
      if (!line.runs.length) continue;
      const key = JSON.stringify(line.runs);
      let bitmap = bitmaps.get(key);
      if (!bitmap) {
        try {
          bitmap = await draw(line.runs);
        } catch {
          // An unsupported canvas or oversized line keeps its original SVG label.
          images.length = 0;
          break;
        }
        bitmaps.set(key, bitmap);
      }
      const { width, height, baseline, png } = bitmap;
      remaining -= png.length + 256;
      if (remaining < 0) break;
      const x = line.x - (style.anchor === 'middle' ? width / 2 : style.anchor === 'end' ? width : 0);
      const y = line.y - baseline;
      images.push(`<image x="${x}" y="${y}" width="${width}" height="${height}" href="data:image/png;base64,${png}"/>`);
    }
    if (!images.length || remaining < 0) continue;
    output.push(svg.slice(offset, match.index), head.replace('<text', '<g'), ...images, '</g>');
    offset = match.index + tag.length;
  }
  return output.join('') + svg.slice(offset);
}
