/** Non-null, non-array object (class instances included). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Backslashes to slashes and trailing slashes stripped; empty input yields `fallback`. */
export const normalizeSlashPath = (value?: string | null, fallback = ''): string =>
  (value || '').replace(/\\/g, '/').replace(/\/+$/, '') || fallback;
