import { Canvas, computed, Text, View } from 'nsh';
import { nativeChatTextStyle } from './appearance';
import { colorScheme, token } from './appearance-colors';
import type { LineData } from './openui';

function ink(index: number) {
  if (!index) return String(token('primary'));
  const colors = colorScheme() === 'dark'
    ? ['#67b6ff', '#ffb565', '#65d4ba', '#d5a2ff', '#ff8897']
    : ['#1466b5', '#b55502', '#00796b', '#8947ae', '#b33551'];
  return colors[index - 1];
}

export function LinePlot(props: { data: LineData }) {
  const scale = computed(() => {
    const values = props.data.series.flatMap(s => s.values.filter(v => v !== null));
    return { min: Math.min(...values), max: Math.max(...values) };
  });
  const description = () => props.data.series.map(s => `${s.name}: ${s.values.map((v, i) =>
    `${props.data.labels[i]} ${v === null ? '—' : v + props.data.unit}`).join(', ')}`).join('; ');
  return <View class="gap-2">
    <View class="flex-row flex-wrap gap-3">
      <Each of={props.data.series}>{(s, i) => <View class="flex-row items-center gap-1">
        <View class="rounded-full" style={{ width: 8, height: 8, backgroundColor: ink(i()) }} />
        <Text style={{ ...nativeChatTextStyle('meta'), color: token('foreground') }}>
          {`${s().name} ${s().values.at(-1) === null ? '—' : String(s().values.at(-1)) + props.data.unit}`}
        </Text>
      </View>}</Each>
    </View>
    <Canvas testID="openui-line" accessibilityLabel={description()} style={{ width: '100%', height: 176 }}
      draw={(cx, { width, height }) => {
        if (width < 80) return;
        const { min, max } = scale(), { series, labels } = props.data;
        const left = Math.min(60, width * 0.24), right = width - 6, top = 10, bottom = height - 28;
        const x = (i: number) => left + (right - left) * (labels.length === 1 ? 0.5 : i / (labels.length - 1));
        const y = (v: number) => min === max ? (top + bottom) / 2 : top + (bottom - top) * ((max - v) / (max - min));
        cx.font = `${nativeChatTextStyle('meta').fontSize}px sans-serif`;
        cx.textBaseline = 'middle';
        cx.textAlign = 'right';
        cx.fillStyle = String(token('muted-foreground'));
        cx.strokeStyle = String(token('border'));
        cx.lineWidth = 1;
        for (const f of min === max ? [0.5] : [0, 0.25, 0.5, 0.75, 1]) {
          const py = top + f * (bottom - top);
          cx.fillText(String(+((1 - f) * max + f * min).toPrecision(5)), left - 7, py, left - 9);
          cx.beginPath(); cx.moveTo(left, py); cx.lineTo(right, py); cx.stroke();
        }
        const ticks = Math.min(labels.length, Math.max(2, 1 + Math.floor((right - left) / 80)));
        for (let j = 0; j < ticks; j++) {
          const i = ticks === 1 ? 0 : Math.round(j * (labels.length - 1) / (ticks - 1));
          cx.textAlign = ticks === 1 ? 'center' : j === 0 ? 'left' : j === ticks - 1 ? 'right' : 'center';
          cx.fillText(labels[i], x(i), bottom + 17, (right - left) / ticks - 3);
        }
        series.forEach((s, index) => {
          cx.strokeStyle = cx.fillStyle = ink(index);
          cx.lineWidth = 2;
          cx.lineJoin = 'round';
          // Each contiguous run has its own path; missing samples are never interpolated.
          for (let start = 0; start < s.values.length;) {
            if (s.values[start] === null) { start++; continue; }
            let end = start;
            cx.beginPath(); cx.moveTo(x(start), y(s.values[start]!));
            while (end + 1 < s.values.length && s.values[end + 1] !== null) {
              end++;
              cx.lineTo(x(end), y(s.values[end]!));
            }
            cx.stroke();
            if (series.length === 1) {
              cx.lineTo(x(end), bottom); cx.lineTo(x(start), bottom); cx.closePath();
              cx.globalAlpha = 0.1; cx.fill(); cx.globalAlpha = 1;
            }
            for (let i = start; i <= end; i++) {
              if (labels.length > 24 && i !== start && i !== end) continue;
              cx.beginPath(); cx.arc(x(i), y(s.values[i]!), 3, 0, Math.PI * 2); cx.fill();
            }
            start = end + 1;
          }
        });
      }} />
  </View>;
}
