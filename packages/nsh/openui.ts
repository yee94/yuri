import { readDisplayRoot, requireValid, type Call, type Value } from './openui-language';

export type Series = { name: string; values: (number | null)[] };
export type LineData = { labels: string[]; series: Series[]; unit: string };
export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'error';
export type Widget =
  | { kind: 'text' | 'fallback'; text: string }
  | { kind: 'metric'; label: string; value: string; tone?: Tone }
  | { kind: 'line'; data: LineData }
  | { kind: 'table'; cells: string[][] }
  | { kind: 'badge' | 'callout'; title: string; text: string; tone: Tone }
  | { kind: 'steps'; horizontal: boolean; steps: { title: string; body: string; status: string }[] }
  | { kind: 'row' | 'tabs' | 'card' | 'details'; groups: { title: string; children: Widget[] }[] }
  | { kind: 'progress' | 'bar'; label: string; value: string; percent: number };

function tone(value: Value = 'neutral'): Tone {
  requireValid(value === 'neutral' || value === 'info' || value === 'success' || value === 'warning' || value === 'error');
  return value;
}

export function parseOpenUI(source: string): Widget[] | null {
  try {
    let chars = 0, count = 0, cells = 0;
    function scalar(v: Value | undefined) {
      requireValid(typeof v === 'string' || typeof v === 'number');
      chars += String(v).length;
      requireValid(chars <= 16384);
      return String(v);
    }
    function component(node: Value): Call {
      requireValid(node && typeof node === 'object' && 'args' in node);
      return node;
    }
    function visit(node: Value, depth: number, rows: Widget[]) {
      requireValid(depth <= 16);
      const { name, args } = component(node);
      const add = (row: Widget) => {
        requireValid(++count <= 96);
        rows.push(row);
      };
      function children(values: Value) {
        requireValid(Array.isArray(values) && values.length);
        const items: Widget[] = [];
        for (const child of values) visit(child, depth + 1, items);
        return items;
      }
      const [a, b, c] = args;
      switch (name) {
        case 'Stack': {
          requireValid(Array.isArray(a) && a.length);
          for (const child of a) visit(child, depth + 1, rows);
          break;
        }
        case 'Card':
        case 'Details':
          add({ kind: name === 'Card' ? 'card' : 'details', groups: [{ title: scalar(a), children: children(b) }] });
          break;
        case 'Row':
        case 'Tabs': {
          requireValid(Array.isArray(a) && a.length);
          add({ kind: name === 'Row' ? 'row' : 'tabs', groups: a.map(item => {
            if (name === 'Row') return { title: '', children: children([item]) };
            const tab = component(item);
            requireValid(tab.name === 'Tab');
            return { title: scalar(tab.args[0]), children: children(tab.args[1]) };
          }) });
          break;
        }
        case 'Badge':
        case 'Callout':
          add({ kind: name === 'Badge' ? 'badge' : 'callout', text: scalar(a), tone: tone(b), title: scalar(c ?? '') });
          break;
        case 'Table': {
          requireValid(Array.isArray(a) && a.length && a.length <= 12 && Array.isArray(b));
          cells += a.length * (b.length + 1);
          requireValid(cells <= 512);
          add({ kind: 'table', cells: [a, ...b].map(row => {
            requireValid(Array.isArray(row) && row.length === a.length);
            return row.map(scalar);
          }) });
          break;
        }
        case 'Steps': {
          requireValid(Array.isArray(a) && a.length && (b === undefined || b === 'column' || b === 'row'));
          cells += a.length;
          requireValid(cells <= 512);
          add({ kind: 'steps', horizontal: b === 'row', steps: a.map(step => {
            requireValid(step instanceof Map);
            const status = scalar(step.get('status') ?? '');
            requireValid(['', 'done', 'current', 'todo', 'blocked'].includes(status));
            return { title: scalar(step.get('title')), body: scalar(step.get('markdown') ?? ''), status };
          }) });
          break;
        }
        case 'Text':
          add({ kind: 'text', text: scalar(a) });
          break;
        case 'Stat':
          add({ kind: 'metric', label: scalar(a), value: scalar(b) + (c === undefined ? '' : ` (${scalar(c)})`), tone: tone(args[3]) });
          break;
        case 'Progress': {
          const value = b;
          const max = c ?? 100;
          requireValid(typeof value === 'number' && typeof max === 'number' && max > 0 && value >= 0 && value <= max);
          const percent = value / max * 100;
          add({ kind: 'progress', label: scalar(a), value: `${Math.round(percent * 10) / 10}%`, percent });
          break;
        }
        case 'KeyValue':
          requireValid(Array.isArray(a) && a.length);
          for (const item of a) {
            requireValid(item instanceof Map);
            add({ kind: 'metric', label: scalar(item.get('label') ?? item.get('key')), value: scalar(item.get('value')) });
          }
          break;
        case 'LineChart':
        case 'BarChart': {
          requireValid(Array.isArray(a) && Array.isArray(b) && a.length && b.length);
          const labels = a.map(scalar), unit = scalar(c ?? '');
          const lines = b.every(n => typeof n === 'number' || n === null) ? [{ name: 'Series', args: ['', b] }] : b.map(component);
          cells += labels.length * lines.length;
          requireValid(lines.length <= 6 && cells <= 512);
          const series = lines.map(line => {
            requireValid(line.name === 'Series');
            const [title, values] = line.args;
            requireValid(Array.isArray(values) && values.length === labels.length);
            return { name: scalar(title), values: values.map(n => {
              requireValid(n === null || (typeof n === 'number' && (name === 'LineChart' || n >= 0)));
              return n;
            }) };
          });
          const numbers = series.flatMap(s => s.values.filter(n => n !== null));
          requireValid(numbers.length && Number.isFinite(Math.max(...numbers) - Math.min(...numbers)));
          if (name === 'LineChart') {
            add({ kind: 'line', data: { labels, series, unit } });
            break;
          }
          requireValid(args[3] === undefined || typeof args[3] === 'boolean');
          const whole = args[3] === true;
          const total = numbers.reduce((sum, n) => sum + n, 0);
          requireValid(!whole || (series.length === 1 && Number.isFinite(total) && total > 0 && numbers.length === labels.length));
          const max = whole ? total : Math.max(...numbers) || 1;
          if (whole) add({ kind: 'text', text: `Σ ${total}${unit}` });
          labels.forEach((label, i) => {
            for (const s of series) {
              const n = s.values[i], percent = (n ?? 0) / max * 100;
              const value = n === null ? '—' : `${n}${unit}${whole ? ` · ${+percent.toFixed(1)}%` : ''}`;
              add({ kind: 'bar', label: [label, s.name].filter(Boolean).join(' · '), value, percent });
            }
          });
          break;
        }
        default:
          add({ kind: 'fallback', text: [name, ...args.filter(v => typeof v === 'string' || typeof v === 'number')].join(' · ') });
      }
    }
    const rows: Widget[] = [];
    visit(readDisplayRoot(source), 0, rows);
    return rows.length ? rows : null;
  } catch {
    return null;
  }
}
