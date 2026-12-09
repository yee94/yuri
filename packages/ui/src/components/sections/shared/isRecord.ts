import { isPlainObject } from 'radashi';

export const isRecord = (value: unknown): value is Record<string, unknown> => isPlainObject(value);
