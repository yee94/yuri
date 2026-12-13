import { expect, it } from 'vitest';
import { layoutMermaidDiagram } from '../ui/src/components/chat/markdown/mermaidLayout';
import { drawMermaidLabels } from './mermaid-labels';

it('renders Chinese lines through native text, retaining anchors, entities and other SVG text', async () => {
  const { svg } = layoutMermaidDiagram('graph TD\nA[移动端<br/>Host & 服务端] -->|建议| B[Host]');
  const lines: string[] = [];
  const result = await drawMermaidLabels(svg, 'black', async label => {
    lines.push(label.map(run => run.text).join(''));
    return { width: 60, height: 24, baseline: 18, png: 'AA==' };
  });
  expect(lines.sort()).toEqual(['Host & 服务端', '建议', '移动端']);
  expect(result).toContain('>Host</text>');
  expect(result).toContain('x="-30" y="-24.4"');
  expect(result.match(/data:image\/png;base64,/g)).toHaveLength(3);
  expect(result).not.toMatch(/[移动建议]/);
});

it('keeps inline emphasis on one baseline and reuses repeated labels', async () => {
  const { svg } = layoutMermaidDiagram('graph TD\nA["`**移动端** 生成*建议*`"] --> B[服务端] --> C[服务端]');
  const labels: string[][] = [];
  const result = await drawMermaidLabels(svg, 'black', async runs => {
    labels.push(runs.map(run => run.text));
    return { width: 80, height: 28, baseline: 18, png: 'AA==' };
  });
  expect(labels).toEqual([['移动端', ' 生成', '建议'], ['服务端']]);
  expect(result.match(/<image /g)).toHaveLength(3);
});

it('keeps the original label on a canvas failure without discarding other labels', async () => {
  const { svg } = layoutMermaidDiagram('graph TD\nA[移动端] --> B[服务端]\nstyle B color:#fff');
  const result = await drawMermaidLabels(svg, 'black', async ([run]) => {
    if (run.text === '移动端') throw new Error('canvas unavailable');
    return { width: 60, height: 24, baseline: 18, png: run.color === '#fff' ? 'AA==' : '' };
  });
  expect(result).toContain('>移动端</text>');
  expect(result).toContain('data:image/png;base64,AA==');
});
