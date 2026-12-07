// Retained pure extraction from ui/src/lib/terminalPreview.ts. The parity test prevents owner drift.
const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const LOOPBACK_URL_PATTERN = /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[(?:::1|::)\])(?::\d{2,5})?(?:\/[^\s<>'"`]*)?)/gi;
const PREVIEW_OUTPUT_PATTERN = /(?:➜\s*(?:Local|Network):)|\b(?:local|network|loopback|serving|listening|available|ready|started|running|server|vite|webpack|next\.js|astro|sveltekit|nuxt)\b/i;
const PYTHON_HTTP_SERVER_PATTERN = /Serving HTTP on .*? port (\d{2,5})/i;
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' };
const trimUrlTrailingPunctuation = (url: string): string => {
  let r = url;
  while (r.length > 0) {
    const last = r[r.length - 1], opener = CLOSERS[last];
    if (opener) {
      const head = r.slice(0, -1);
      if ((head.match(new RegExp(`\\${opener}`, 'g')) || []).length > (head.match(new RegExp(`\\${last}`, 'g')) || []).length) break;
      r = head; continue;
    }
    if ('.,;:!?'.includes(last)) { r = r.slice(0, -1); continue; }
    break;
  }
  return r;
};
const normalizeLoopbackUrl = (url: string) => trimUrlTrailingPunctuation(url).replace('0.0.0.0', '127.0.0.1').replace('[::1]', '127.0.0.1').replace('[::]', '127.0.0.1');
export function extractTerminalPreviewUrl(text: string): string | null {
  if (!text) return null;
  const cleaned = text.replace(ANSI_ESCAPE_PATTERN, ''), py = cleaned.match(PYTHON_HTTP_SERVER_PATTERN);
  if (py?.[1]) { const port = Number.parseInt(py[1], 10); if (Number.isFinite(port) && port > 0 && port <= 65535) return `http://127.0.0.1:${port}/`; }
  for (const line of cleaned.split('\n')) {
    if (!PREVIEW_OUTPUT_PATTERN.test(line)) continue;
    const matches = Array.from(line.matchAll(LOOPBACK_URL_PATTERN)); if (!matches.length) continue;
    const withPort = matches.find(m => { const p = /^(https?):\/\/(?:\[[^\]]+\]|[^/:]+):([0-9]+)(?:\/|$)/i.exec(normalizeLoopbackUrl(m[1])); return !!p && +p[2] > 0 && +p[2] <= 65535 && +p[2] !== (p[1] === 'https' ? 443 : 80); });
    return normalizeLoopbackUrl((withPort ?? matches[0])[1]);
  }
  return null;
}
/** No URL global needed in QuickJS; security admission is repeated by Swift/resource owner. */
export function terminalPreviewURL(value: string): string | null {
  const raw = /^https?:\/\//i.test(value.trim()) ? value.trim() : `http://${value.trim()}`;
  const m = /^(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\])(?::([0-9]{1,5}))?([/?#][^\s\\]*)?$/i.exec(raw);
  return !m || (m[3] && (+m[3] < 1 || +m[3] > 65535)) || /(?:token|authorization|password|secret)=/i.test(raw) ? null : normalizeLoopbackUrl(raw);
}
/** Explicit Action custom URLs may be external. Only the existing preview/external
 * resource owner decides presentation, never terminal WK navigation or a direct fetch. */
export function terminalActionURL(value: string): string | null {
  const raw = /^https?:\/\//i.test(value.trim()) ? value.trim() : `http://${value.trim()}`;
  if (raw.length > 8192 || /[\s\\\x00-\x1f\x7f]/.test(raw) || /(?:token|authorization|password|secret)=/i.test(raw)) return null;
  const m = /^(https?):\/\/(\[[a-fA-F0-9:]+\]|[a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?([/?#].*)?$/i.exec(raw);
  return !m || (m[3] && (+m[3] < 1 || +m[3] > 65535)) ? null : terminalPreviewURL(raw) ?? raw;
}
/** ProjectActionsButton.extractBestUrl retained without importing React/browser APIs. */
export function extractTerminalActionURL(value: string): string | null {
  const normalized = (value.replace(ANSI_ESCAPE_PATTERN, '').match(/https?:\/\/[^\s<>'"`]+/gi) ?? []).map(e => e.replace(/[),.;]+$/, '')).filter(Boolean);
  const candidates: { origin: string; score: number }[] = [];
  for (const raw of normalized) {
    const m = /^(https?):\/\/(\[[a-fA-F0-9:]+\]|[a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?([^\s]*)$/i.exec(raw);
    if (!m || !terminalActionURL(raw)) continue;
    const port = m[3] ? +m[3] : 0; if (!port || port === (m[1] === 'https' ? 443 : 80)) continue;
    const pathname = (m[4] || '/').split(/[?#]/, 1)[0] || '/', segments = pathname.split('/').filter(Boolean).length;
    const local = ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(m[2].toLowerCase());
    candidates.push({ origin: `${m[1]}://${m[2]}:${port}`, score: (local ? 50 : 0) + (pathname === '/' ? 30 : 0) - Math.min(segments * 5, 20) - (/[?#]/.test(m[4]) ? 10 : 0) });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.origin ?? (normalized[0] && terminalActionURL(normalized[0]) ? normalized[0] : null);
}
export function createTerminalPreviewScanner() {
  let tail = '';
  return { push(data: string) {
    const combined = `${tail}${data}`.replace(/\r\n|\r/g, '\n'), lines = combined.split('\n');
    const complete = combined.endsWith('\n') ? lines.join('\n') : lines.slice(0, -1).join('\n');
    tail = combined.endsWith('\n') ? '' : (lines.at(-1) ?? '').slice(-1024);
    const candidate = extractTerminalPreviewUrl(complete); return candidate ? terminalPreviewURL(candidate) : null;
  } };
}
