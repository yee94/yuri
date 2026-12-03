export const ANTIGRAVITY_NAME = 'Antigravity';

export function isAntigravitySessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && /^agy_[0-9a-f]{32}$/.test(value);
}
