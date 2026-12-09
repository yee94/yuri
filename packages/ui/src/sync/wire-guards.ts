export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined
}

export function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}
