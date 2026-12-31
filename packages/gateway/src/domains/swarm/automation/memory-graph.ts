import type { KnowledgeIndexItem, KnowledgeListResult } from './contracts.ts';

type Edge = { from: string; to: string; kind: 'session' | 'keyword'; weight: number; terms: string[] };
type Topic = { text: string; count: number; ids: string[] };
const stop = new Set('the and with from this that for not you when your are use should only into have was has will 用户 项目 使用 默认 需要 进行 支持 保持 不要 可以 通过 要求 相关 之前 当前 一个 以及 这个 已经 如果 不能 还是 优先 功能'.split(' '));
const han = /^\p{Script=Han}+$/u;
let segmenter: Intl.Segmenter | undefined;

function tokens(text: string) {
  const words = new Map<string, string>();
  const put = (token: string) => {
    if (token.length < 2 || token.length > 30 || !/\p{L}/u.test(token)) return;
    const key = token.toLowerCase();
    if (!stop.has(key)) words.set(key, token);
  };
  segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' });
  let previous = '';
  for (const { segment, isWordLike } of segmenter.segment(text.slice(0, 512))) {
    if (!isWordLike || stop.has(segment)) { previous = ''; continue; }
    if (han.test(segment)) {
      if (previous && previous.length + segment.length <= 5) put(previous + segment);
      previous = segment;
    } else previous = '';
    put(segment);
    if (words.size >= 40) break;
  }
  return words;
}

function origins(item: KnowledgeIndexItem) {
  const ids = new Set<string>();
  for (const ref of item.sources ?? item.links ?? item.evidenceRefs ?? []) {
    if ('invalidated' in ref && ref.invalidated) continue;
    ids.add(ref.catalogSid || ref.sid);
  }
  if (!ids.size && item.sid) ids.add(item.sid);
  return ids;
}

/** Only the authorized page contributes to the graph, including term frequencies. */
export function memoryGraph(page: KnowledgeListResult) {
  const items = page.items.filter(item => item.status !== 'forgotten' && item.status !== 'invalidated');
  const topics = new Map<string, Topic>();
  const latest = new Map<string, string>();
  const edges: Edge[] = [];
  const connected = new Set<string>();
  const pairKey = (a: string, b: string) => JSON.stringify(a < b ? [a, b] : [b, a]);
  for (const item of items) {
    for (const sid of origins(item)) {
      const prior = latest.get(sid);
      latest.set(sid, item.id);
      if (!prior || prior === item.id || connected.has(pairKey(prior, item.id))) continue;
      connected.add(pairKey(prior, item.id));
      edges.push({ from: prior < item.id ? prior : item.id, to: prior < item.id ? item.id : prior, kind: 'session', weight: 1, terms: [] });
    }
    for (const [key, text] of tokens(`${item.title ?? ''} ${item.preview ?? ''}`)) {
      const topic = topics.get(key) ?? { text, ids: [], count: 0 };
      topic.ids.push(item.id);
      topic.count++;
      topics.set(key, topic);
    }
  }
  const terms = [...topics.values()].sort((a,b) => b.count - a.count || b.text.length - a.text.length || a.text.localeCompare(b.text)).slice(0, 96);
  const candidates = new Map<string, Edge>();
  // A ubiquitous word can appear in the cloud without connecting every pair of nodes.
  const maxFrequency = Math.min(24, Math.max(3, Math.ceil(items.length / 4)));
  for (const term of terms) {
    const ids = term.ids.sort();
    if (term.count < 2 || term.count > maxFrequency) continue;
    const score = Math.log(1 + items.length / term.count);
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const from = ids[i]!, to = ids[j]!, key = pairKey(from, to);
        if (from === to || connected.has(key)) continue;
        const edge = candidates.get(key) ?? { from, to, kind: 'keyword', weight: 0, terms: [] };
        if (edge.terms.some(text => text.includes(term.text))) continue;
        edge.weight += score;
        if (edge.terms.length < 3) edge.terms.push(term.text);
        candidates.set(key, edge);
      }
    }
  }
  const degree = new Map<string, number>();
  for (const edge of [...candidates.values()].sort((a,b) => b.weight - a.weight)) {
    const a = degree.get(edge.from) ?? 0, b = degree.get(edge.to) ?? 0;
    if (a >= 2 || b >= 2) continue;
    degree.set(edge.from, a + 1);
    degree.set(edge.to, b + 1);
    edges.push({ ...edge, weight: edge.weight / (1 + edge.weight) });
  }
  return { ...page, items, edges, terms };
}
