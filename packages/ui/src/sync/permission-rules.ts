import { record } from "./wire-guards"
/**
 * Official OpenCode v2 permission rules: ordered array, last-match wins.
 *
 * A rule is `{ action, resource, effect }`. Evaluation walks the flattened
 * rulesets from the end and returns the last rule whose action and resource
 * both wildcard-match. Default effect is ask.
 *
 * Saved project rules are allow-only and appended after configured rules.
 * A configured deny still wins: evaluate configured first, and if any
 * resource is denied, saved cannot override it.
 */

export type PermissionEffect = "allow" | "deny" | "ask"

export type PermissionRule = {
  action: string
  resource: string
  effect: PermissionEffect
}

export type PermissionSavedRule = {
  action: string
  resource: string
}

export type ManagedPolicyStatement = {
  action: string
  resource: string
  effect: "allow" | "deny"
}

/** Built-in default rules from OpenCode v2 `Agent.Info.default`. */
export const OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS: readonly PermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
]

const isEffect = (value: unknown): value is PermissionEffect =>
  value === "allow" || value === "deny" || value === "ask"

/**
 * Matches OpenCode v2 `PermissionPolicy.isUniversalPattern`:
 * one or more `*`, optionally followed by trailing ` *`.
 */
export function isUniversalPattern(pattern: string): boolean {
  return /^\*+(?: \*)?$/.test(pattern)
}

/** Matches OpenCode v2 `Wildcard.match`. */
export function wildcardMatch(value: string, pattern: string, ignoreCase = false): boolean {
  const normalized = value.replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")

  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

  return new RegExp(`^${escaped}$`, ignoreCase ? "si" : "s").test(normalized)
}

function globContainsCore(broader: string, narrower: string): boolean {
  const m = broader.length
  const n = narrower.length
  const dp = Array.from({ length: m + 1 }, () => new Array<boolean>(n + 1).fill(false))
  dp[m]![n] = true
  for (let i = m - 1; i >= 0; i--) {
    if (broader[i] === "*") dp[i]![n] = dp[i + 1]![n]!
  }
  for (let i = m - 1; i >= 0; i--) {
    const bc = broader[i]!
    for (let j = n - 1; j >= 0; j--) {
      const nc = narrower[j]!
      if (bc === "*") {
        dp[i]![j] = dp[i + 1]![j]! || dp[i]![j + 1]!
      } else if (bc === "?") {
        dp[i]![j] = nc !== "*" && dp[i + 1]![j + 1]!
      } else {
        dp[i]![j] = nc !== "*" && nc !== "?" && bc === nc && dp[i + 1]![j + 1]!
      }
    }
  }
  return dp[0]![0]!
}

/**
 * Sound check: true only when every string matched by `narrower` is guaranteed
 * to also be matched by `broader` under OpenCode v2 `Wildcard.match`.
 */
function patternCovers(broader: string, narrower: string, ignoreCase = false): boolean {
  if (isUniversalPattern(broader)) return true
  const b = (ignoreCase ? broader.toLowerCase() : broader).replaceAll("\\", "/")
  const n = (ignoreCase ? narrower.toLowerCase() : narrower).replaceAll("\\", "/")
  if (b === n) return true
  if (!n.includes("*") && !n.includes("?")) {
    return wildcardMatch(narrower, broader, ignoreCase)
  }
  const bParts = b.endsWith(" *") ? [b.slice(0, -2), b] : [b]
  const nParts = n.endsWith(" *") ? [n.slice(0, -2), n] : [n]
  return nParts.every((np) => bParts.some((bp) => globContainsCore(bp, np)))
}

function ruleCoversRule(broader: PermissionRule, narrower: PermissionRule): boolean {
  return patternCovers(broader.action, narrower.action) && patternCovers(broader.resource, narrower.resource)
}

function unwrapWire(value: unknown): unknown {
  if (record(value) && "data" in value) return value.data
  return value
}

function extractConfigDocuments(configRaw: unknown): { known: boolean; documents: Record<string, unknown>[] } {
  const unwrapped = unwrapWire(configRaw)
  if (Array.isArray(unwrapped)) {
    const documents: Record<string, unknown>[] = []
    for (const entry of unwrapped) {
      if (record(entry) && entry.type === "document" && record(entry.info)) {
        documents.push(entry.info)
      }
    }
    return { known: true, documents }
  }
  if (record(unwrapped)) {
    return { known: true, documents: [unwrapped] }
  }
  return { known: false, documents: [] }
}

/**
 * Extract managed policy statements in OpenCode v2 `ManagedPolicy.statements` order:
 * documents reversed so earliest-loaded policies appear last and win on last-match.
 */
export function extractManagedPolicyStatements(configRaw: unknown): ManagedPolicyStatement[] {
  const { documents } = extractConfigDocuments(configRaw)
  const statements: ManagedPolicyStatement[] = []
  for (let index = documents.length - 1; index >= 0; index--) {
    const doc = documents[index]
    if (!doc || !Array.isArray(doc.policies)) continue
    for (const item of doc.policies) {
      if (
        record(item) &&
        typeof item.action === "string" &&
        typeof item.resource === "string" &&
        (item.effect === "allow" || item.effect === "deny")
      ) {
        statements.push({ action: item.action, resource: item.resource, effect: item.effect })
      }
    }
  }
  return statements
}

/**
 * True when OpenCode v2 ManagedPolicy `experimental.tool.auto` retains any active `deny`
 * statement, which forces matching tool requests to `ask` even under blanket `allow`.
 */
export function managedPolicyForcesToolAsk(policies: readonly ManagedPolicyStatement[]): boolean {
  let liveDenies: ManagedPolicyStatement[] = []
  for (const statement of policies) {
    if (statement.action !== "experimental.tool.auto") continue
    if (statement.effect === "deny") {
      liveDenies.push(statement)
    } else {
      liveDenies = liveDenies.filter((denied) => !patternCovers(statement.resource, denied.resource))
    }
  }
  return liveDenies.length > 0
}

/**
 * Follows OpenCode v2 `PermissionPolicy` (`reachableEffects` + `ManagedPolicy`) to determine
 * whether the resolved ruleset can still produce an `ask` prompt for any tool call.
 *
 * Returns `true` only when no `ask` outcome is reachable (so permission auto-accept is redundant).
 */
export function isOpencodePermissionsAllAllowed(
  rules: readonly PermissionRule[],
  policies: readonly ManagedPolicyStatement[] = [],
): boolean {
  if (managedPolicyForcesToolAsk(policies)) return false
  let defaultCanAsk = true
  let liveAsks: PermissionRule[] = []

  for (const rule of rules) {
    const universal = isUniversalPattern(rule.action) && isUniversalPattern(rule.resource)
    if (rule.effect === "ask") {
      if (universal) {
        defaultCanAsk = true
        liveAsks = []
      } else {
        liveAsks.push(rule)
      }
      continue
    }
    if (universal) {
      defaultCanAsk = false
      liveAsks = []
    } else if (liveAsks.length > 0) {
      liveAsks = liveAsks.filter((askRule) => !ruleCoversRule(rule, askRule))
    }
  }

  return !defaultCanAsk && liveAsks.length === 0
}

export type ResolvedOpencodePermissions = {
  known: boolean
  rules: PermissionRule[]
  policies: ManagedPolicyStatement[]
  allAllowed: boolean
}

/**
 * Resolves effective OpenCode v2 permissions for the active session/agent following
 * `Agent.Service` + `ConfigAgentPlugin` + `Permission.configured` + `ManagedPolicy`.
 */
export function resolveOpencodeEffectivePermissions(input: {
  configRaw?: unknown
  agentsRaw?: unknown
  agentID?: string
  sessionPermissions?: unknown
}): ResolvedOpencodePermissions {
  const { known: configKnown, documents } = extractConfigDocuments(input.configRaw)
  const policies = extractManagedPolicyStatements(input.configRaw)

  const rawAgents = unwrapWire(input.agentsRaw)
  const agents = Array.isArray(rawAgents) ? rawAgents.filter((entry): entry is Record<string, unknown> => record(entry)) : []

  let configuredDefaultAgent = ""
  for (let index = documents.length - 1; index >= 0; index--) {
    const candidate = documents[index]?.default_agent
    if (typeof candidate === "string" && candidate.trim()) {
      configuredDefaultAgent = candidate.trim()
      break
    }
  }

  const selectablePrimary = agents.find(
    (item) => item.hidden !== true && item.mode !== "subagent" && (typeof item.id === "string" || typeof item.name === "string"),
  )
  const fallbackAgentID =
    configuredDefaultAgent ||
    (agents.some((item) => item.id === "build" || item.name === "build") ? "build" : "") ||
    (typeof selectablePrimary?.id === "string" ? selectablePrimary.id : typeof selectablePrimary?.name === "string" ? selectablePrimary.name : "") ||
    "build"

  const targetAgentID = (input.agentID?.trim() || "") || fallbackAgentID
  const matchedAgent = agents.find((item) => item.id === targetAgentID || item.name === targetAgentID)

  let known = false
  const agentRules: PermissionRule[] = []

  if (matchedAgent && (Array.isArray(matchedAgent.permissions) || matchedAgent.permission !== undefined)) {
    // OpenCode v2 `/api/agent` already returns the fully merged ruleset
    // (Agent.Info.default -> built-in plugin -> config global permissions -> per-agent permissions).
    agentRules.push(...toPermissionRuleset(matchedAgent.permissions ?? matchedAgent.permission))
    known = true
  } else if (configKnown) {
    // Fallback when `/api/agent` lacks `permissions`: mirror OpenCode v2 `ConfigAgentPlugin` merge order.
    agentRules.push(...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS)
    for (const doc of documents) {
      if (doc.permissions !== undefined || doc.permission !== undefined) {
        agentRules.push(...toPermissionRuleset(doc.permissions ?? doc.permission))
      }
    }
    for (const doc of documents) {
      const agentsMap = record(doc.agents) ? doc.agents : record(doc.agent) ? doc.agent : null
      if (!agentsMap) continue
      const entry = agentsMap[targetAgentID]
      if (record(entry) && (entry.permissions !== undefined || entry.permission !== undefined)) {
        agentRules.push(...toPermissionRuleset(entry.permissions ?? entry.permission))
      }
    }
    known = true
  }

  const sessionRules = toPermissionRuleset(input.sessionPermissions)
  const rules = [...agentRules, ...sessionRules]
  const allAllowed = known ? isOpencodePermissionsAllAllowed(rules, policies) : false
  return { known, rules, policies, allAllowed }
}

export function evaluatePermissionRule(
  action: string,
  resource: string,
  ...rulesets: readonly (readonly PermissionRule[])[]
): PermissionRule {
  const rules = rulesets.flat()
  for (let index = rules.length - 1; index >= 0; index--) {
    const rule = rules[index]
    if (!rule) continue
    if (wildcardMatch(action, rule.action) && wildcardMatch(resource, rule.resource)) {
      return rule
    }
  }
  return { action, resource: "*", effect: "ask" }
}

export function evaluatePermissionEffect(
  action: string,
  resources: readonly string[],
  configured: readonly PermissionRule[],
  saved: readonly PermissionSavedRule[] = [],
): PermissionEffect {
  if (resources.some((resource) => evaluatePermissionRule(action, resource, configured).effect === "deny")) {
    return "deny"
  }
  const savedAsAllow: PermissionRule[] = saved.map((item) => ({
    action: item.action,
    resource: item.resource,
    effect: "allow",
  }))
  const all = [...configured, ...savedAsAllow]
  const effects = resources.map((resource) => evaluatePermissionRule(action, resource, all).effect)
  if (effects.includes("deny")) return "deny"
  if (effects.includes("ask")) return "ask"
  return "allow"
}

function ruleFromUnknown(entry: unknown): PermissionRule | null {
  if (!record(entry)) return null
  if (typeof entry.action === "string" && typeof entry.resource === "string" && isEffect(entry.effect)) {
    return { action: entry.action, resource: entry.resource, effect: entry.effect }
  }
  // Agents / V1 flattened: { permission, pattern, action: allow|deny|ask }
  if (typeof entry.permission === "string" && typeof entry.pattern === "string" && isEffect(entry.action)) {
    return { action: entry.permission, resource: entry.pattern, effect: entry.action }
  }
  return null
}

export function toPermissionRuleset(value: unknown): PermissionRule[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      const rule = ruleFromUnknown(entry)
      return rule ? [rule] : []
    })
  }

  if (isEffect(value)) {
    return [{ action: "*", resource: "*", effect: value }]
  }

  if (!record(value)) return []

  const rules: PermissionRule[] = []
  for (const [permissionName, configValue] of Object.entries(value)) {
    if (permissionName === "__originalKeys") continue
    if (isEffect(configValue)) {
      rules.push({ action: permissionName, resource: "*", effect: configValue })
      continue
    }
    if (record(configValue)) {
      for (const [pattern, action] of Object.entries(configValue)) {
        if (isEffect(action)) {
          rules.push({ action: permissionName, resource: pattern, effect: action })
        }
      }
    }
  }
  return rules
}

/** Ordered last-match display: later rows override earlier matches. */
export function displayPermissionRulesLastMatch(value: unknown): PermissionRule[] {
  return toPermissionRuleset(value)
}
