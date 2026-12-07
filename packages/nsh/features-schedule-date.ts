import { cronFailure, type CronFailure, type CronPreview } from './features-cron';
import { parseWithDateZone, type RuntimeDateZone } from './features-cron-parser.js';
import { record } from './model';

type DateContextRequest = { hostID: string; timeZone: string; startMs: number; endMs: number };
type OffsetEntry = { atMs: number; offsetSeconds: number };
type DateContext = DateContextRequest & { transitions: OffsetEntry[] };
const day = 86_400_000;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v);

function dateContext(value: unknown, req: DateContextRequest): DateContext {
  const body = record(value);
  if (body.schemaVersion !== 1 || body.hostID !== req.hostID || body.timeZone !== req.timeZone || body.startMs !== req.startMs || body.endMs !== req.endMs || !Array.isArray(body.transitions) || body.transitions.length < 1 || body.transitions.length > 1024) throw new Error('schedule_date_invalid_context');
  const transitions: OffsetEntry[] = [];
  for (const item of body.transitions) {
    const e = record(item);
    if (!isInt(e.atMs) || !isInt(e.offsetSeconds) || Math.abs(e.offsetSeconds) > 86_400 || e.atMs < req.startMs || e.atMs >= req.endMs || transitions.length > 0 && e.atMs <= transitions[transitions.length - 1].atMs) throw new Error('schedule_date_invalid_transition');
    transitions.push({ atMs: e.atMs, offsetSeconds: e.offsetSeconds });
  }
  if (transitions[0].atMs !== req.startMs) throw new Error('schedule_date_missing_initial_offset');
  const a = record(body.anchor), s = new Date(req.startMs + transitions[0].offsetSeconds * 1000);
  if (a.timestampMs !== req.startMs || a.offsetSeconds !== transitions[0].offsetSeconds || a.era !== 1 || a.year !== s.getUTCFullYear() || a.month !== s.getUTCMonth() + 1 || a.day !== s.getUTCDate() || a.hour !== s.getUTCHours() || a.minute !== s.getUTCMinutes() || a.second !== s.getUTCSeconds() || a.weekday !== s.getUTCDay() + 1) throw new Error('schedule_date_invalid_calendar_anchor');
  return { ...req, transitions };
}

class DateContextCoverage extends Error {
  constructor(readonly timestampMs: number) { super(`schedule_date_outside_context: ${timestampMs}`); this.name = 'DateContextCoverage'; }
}
function offsetSeconds(ctx: DateContext, ts: number): number {
  if (!Number.isFinite(ts)) throw new Error('schedule_date_invalid_timestamp');
  if (ts < ctx.startMs || ts >= ctx.endMs) throw new DateContextCoverage(ts);
  let low = 0, high = ctx.transitions.length;
  while (low + 1 < high) { const mid = (low + high) >>> 1; if (ctx.transitions[mid].atMs <= ts) low = mid; else high = mid; }
  return ctx.transitions[low].offsetSeconds;
}
function fixedOffset(seconds: number): string {
  if (seconds % 60 !== 0) throw new Error('schedule_date_subminute_offset_requires_formatter');
  const m = Math.abs(seconds / 60);
  return `${seconds < 0 ? '-' : '+'}${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
const runtimeZone = (ctx: DateContext): RuntimeDateZone => ({
  type: 'foundation', name: ctx.timeZone, ianaName: ctx.timeZone, isUniversal: false, isValid: true,
  offset: ts => offsetSeconds(ctx, ts) / 60,
  offsetName: ts => `UTC${fixedOffset(offsetSeconds(ctx, ts))}`,
  formatOffset: (ts, fmt) => { const off = fixedOffset(offsetSeconds(ctx, ts)); return fmt === 'techie' ? off.replace(':', '') : off; },
  equals: other => other.type === 'foundation' && other.name === ctx.timeZone,
});

/** Foundation supplies IANA transitions; the unchanged real parser owns all cron/DST iteration. */
export async function foundationCronPreview(options: {
  expression: string; timeZone: string; locale: string; hostID: string; currentDate: Date;
  previous?: CronFailure; read: (request: DateContextRequest) => Promise<unknown>;
}): Promise<CronPreview> {
  const now = options.currentDate.getTime();
  let startMs = now - 2 * day, endMs = now + 8 * 366 * day, stage = 'native-context';
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      stage = 'native-context';
      const req = { hostID: options.hostID, timeZone: options.timeZone, startMs, endMs };
      const ctx = dateContext(await options.read(req), req);
      try {
        stage = 'native-zone-parse';
        const iter = parseWithDateZone(options.expression, options.currentDate, runtimeZone(ctx));
        const dates = Array.from({ length: 4 }, (_, i) => { stage = `native-zone-next[${i}]`; return iter.next().toDate(); });
        stage = 'native-zone-format';
        const formatted = dates.map(d => new Intl.DateTimeFormat(options.locale, { timeZone: fixedOffset(offsetSeconds(ctx, d.getTime())), month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d));
        return { ok: true, dates, formatted };
      } catch (err) {
        if (!(err instanceof DateContextCoverage)) throw err;
        // A covered interval is never guessed beyond its bounds. Extend authority
        // and restart from the same input time, or report the real range failure.
        startMs = Math.min(startMs, err.timestampMs - 2 * day);
        endMs = Math.max(endMs * 2 - startMs, err.timestampMs + 2 * day);
      }
    }
    throw new Error('schedule_date_coverage_retry_limit');
  } catch (err) {
    return { ok: false, error: { ...cronFailure(stage, err), ...(options.previous ? { previous: options.previous } : {}) } };
  }
}
