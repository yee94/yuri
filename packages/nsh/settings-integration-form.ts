import { record, text, type Row } from './model';

export type IntegrationFormValue = string | number | boolean | string[];
export type IntegrationFormDraft = Record<string, IntegrationFormValue>;
export type IntegrationFormResult = { visible: Row[]; answer: IntegrationFormDraft; invalid: string[] };
const types = new Set(['string', 'number', 'integer', 'boolean', 'multiselect', 'external']);
const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const scalar = (value: unknown) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
const optionValues = (field: Row) => Array.isArray(field.options) ? field.options.map(option => text(record(option).value)) : [];

/** Matches @opencode/schema/form: earlier-field AND conditions; multi-select eq means inclusion.
 * `hidden` means use the default without an interactive prompt, not a password field.
 */
export function integrationForm(fields: Row[], draft: IntegrationFormDraft): IntegrationFormResult {
  const known = new Map<string, Row>(), active = new Set<string>();
  const answer: IntegrationFormDraft = Object.create(null), visible: Row[] = [], invalid: string[] = [];
  for (const field of fields) {
    const key = text(field.key), type = text(field.type);
    if (!key || known.has(key) || !types.has(type)) throw new Error('Invalid integration form');
    const conditions = field.when === undefined ? [] : field.when;
    if (!Array.isArray(conditions)) throw new Error('Invalid integration form conditions');
    const enabled = conditions.every(raw => {
      const c = record(raw), dep = text(c.key);
      if (!known.has(dep) || !['eq', 'neq'].includes(text(c.op)) || !scalar(c.value)) throw new Error('Invalid integration form dependency');
      if (!active.has(dep) || !owns(answer, dep)) return false;
      const prev = answer[dep], eq = Array.isArray(prev) ? prev.includes(String(c.value)) : prev === c.value;
      return c.op === 'eq' ? eq : !eq;
    });
    known.set(key, field);
    if (!enabled) continue;
    active.add(key);
    if (field.hidden !== true) visible.push(field);
    if (type === 'external') continue;
    const raw = owns(draft, key) ? draft[key] : field.default;
    if (raw === undefined || ((type === 'number' || type === 'integer') && raw === '')) { if (field.required === true) invalid.push(key); continue; }
    let value: IntegrationFormValue | undefined, valid = true;
    if (type === 'number' || type === 'integer') {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()) ? Number(raw) : NaN;
      valid = Number.isFinite(n) && (type !== 'integer' || Number.isInteger(n)) && (field.minimum === undefined || n >= Number(field.minimum)) && (field.maximum === undefined || n <= Number(field.maximum));
      value = n;
    } else if (type === 'boolean') {
      valid = typeof raw === 'boolean'; if (valid) value = raw as boolean;
    } else if (type === 'multiselect') {
      const opts = optionValues(field);
      valid = Array.isArray(raw) && raw.every(i => typeof i === 'string' && (field.custom === true || opts.includes(i))) && new Set(raw).size === raw.length && (field.required !== true || raw.length > 0) && (field.minItems === undefined || raw.length >= Number(field.minItems)) && (field.maxItems === undefined || raw.length <= Number(field.maxItems));
      if (valid) value = [...raw as string[]];
    } else if (typeof raw === 'string') {
      const opts = optionValues(field);
      value = raw;
      valid = (field.required !== true || !!raw.trim()) && (field.minLength === undefined || raw.length >= Number(field.minLength)) && (field.maxLength === undefined || raw.length <= Number(field.maxLength)) && (!opts.length || field.custom === true || !raw || opts.includes(raw));
      if (valid && field.pattern !== undefined) valid = new RegExp(String(field.pattern)).test(raw);
      if (valid && raw && field.format === 'email') valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw);
      if (valid && raw && field.format === 'uri') { try { new URL(raw); } catch { valid = false; } }
      if (valid && raw && (field.format === 'date' || field.format === 'date-time')) valid = Number.isFinite(Date.parse(raw));
    } else valid = false;
    if (!valid || value === undefined) invalid.push(key); else answer[key] = value;
  }
  return { visible, answer, invalid };
}
