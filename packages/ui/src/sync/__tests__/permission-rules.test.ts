import { describe, expect, test } from "vitest"
import {
  OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
  extractManagedPolicyStatements,
  isOpencodePermissionsAllAllowed,
  isUniversalPattern,
  managedPolicyForcesToolAsk,
  resolveOpencodeEffectivePermissions,
  toPermissionRuleset,
  wildcardMatch,
} from "../permission-rules"

describe("OpenCode v2 permission rules resolution", () => {
  test("recognizes OpenCode v2 universal patterns and wildcard matching", () => {
    expect(isUniversalPattern("*")).toBe(true)
    expect(isUniversalPattern("**")).toBe(true)
    expect(isUniversalPattern("* *")).toBe(true)
    expect(isUniversalPattern("*.env")).toBe(false)
    expect(isUniversalPattern("git *")).toBe(false)

    expect(wildcardMatch("git", "git *")).toBe(true)
    expect(wildcardMatch("git status", "git *")).toBe(true)
    expect(wildcardMatch("a\\b.env", "a/*.env")).toBe(true)
    expect(wildcardMatch("foo.env", "foo.?nv")).toBe(true)
  })

  test("empty ruleset defaults to ask and is not all-allowed", () => {
    expect(isOpencodePermissionsAllAllowed([])).toBe(false)
  })

  test("OpenCode v2 built-in default build agent still asks for .env files", () => {
    const result = resolveOpencodeEffectivePermissions({
      agentsRaw: {
        data: [
          {
            id: "build",
            name: "Build",
            mode: "primary",
            hidden: false,
            permissions: [
              ...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
              { action: "question", resource: "*", effect: "allow" },
            ],
          },
        ],
      },
      agentID: "build",
    })

    expect(result.known).toBe(true)
    expect(result.allAllowed).toBe(false)
  })

  test("global blanket allow appended after default .env ask rules makes OpenCode all-allowed", () => {
    const result = resolveOpencodeEffectivePermissions({
      agentsRaw: [
        {
          id: "build",
          name: "Build",
          mode: "primary",
          permissions: [
            ...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
            { action: "question", resource: "*", effect: "allow" },
            { action: "*", resource: "*", effect: "allow" },
          ],
        },
      ],
      agentID: "build",
    })

    expect(result.known).toBe(true)
    expect(result.allAllowed).toBe(true)
  })

  test("narrower allow rules covering every default ask rule also resolve to all-allowed", () => {
    const coveredByAction = isOpencodePermissionsAllAllowed([
      ...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
      { action: "read", resource: "*", effect: "allow" },
    ])
    expect(coveredByAction).toBe(true)

    const coveredByExactPatterns = isOpencodePermissionsAllAllowed([
      ...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
      { action: "read", resource: "*.env", effect: "allow" },
      { action: "read", resource: "*.env.*", effect: "allow" },
    ])
    expect(coveredByExactPatterns).toBe(true)

    const partialCover = isOpencodePermissionsAllAllowed([
      ...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
      { action: "read", resource: "*.env", effect: "allow" },
    ])
    expect(partialCover).toBe(false)
  })

  test("later specific ask rule re-enables permission confirmation after blanket allow", () => {
    const result = resolveOpencodeEffectivePermissions({
      agentsRaw: [
        {
          id: "review",
          name: "Review",
          mode: "primary",
          permissions: [
            ...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "rm *", effect: "ask" },
          ],
        },
      ],
      agentID: "review",
    })

    expect(result.known).toBe(true)
    expect(result.allAllowed).toBe(false)
  })

  test("session permissions override agent permissions (last-match wins)", () => {
    const baseAgent = {
      id: "build",
      name: "Build",
      mode: "primary",
      permissions: [
        ...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
        { action: "*", resource: "*", effect: "allow" },
      ],
    }

    const narrowed = resolveOpencodeEffectivePermissions({
      agentsRaw: [baseAgent],
      agentID: "build",
      sessionPermissions: [{ action: "shell", resource: "*", effect: "ask" }],
    })
    expect(narrowed.allAllowed).toBe(false)

    const broadened = resolveOpencodeEffectivePermissions({
      agentsRaw: [{ ...baseAgent, permissions: [...OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS] }],
      agentID: "build",
      sessionPermissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    expect(broadened.allAllowed).toBe(true)
  })

  test("managed policy experimental.tool.auto deny forces ask even when rules allow everything", () => {
    const configRaw = [
      {
        type: "document",
        info: {
          policies: [{ action: "experimental.tool.auto", resource: "shell:*", effect: "deny" }],
        },
      },
      {
        type: "document",
        info: {
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
          policies: [{ action: "experimental.tool.auto", resource: "*", effect: "allow" }],
        },
      },
    ]

    // Earliest-loaded document wins in OpenCode v2 ManagedPolicy (reversed document order).
    const statements = extractManagedPolicyStatements(configRaw)
    expect(statements.map((s) => `${s.resource}:${s.effect}`)).toEqual(["*:allow", "shell:*:deny"])
    expect(managedPolicyForcesToolAsk(statements)).toBe(true)

    const resolved = resolveOpencodeEffectivePermissions({
      configRaw,
      agentsRaw: [
        {
          id: "build",
          name: "Build",
          mode: "primary",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        },
      ],
      agentID: "build",
    })
    expect(resolved.allAllowed).toBe(false)
  })

  test("reconstructs OpenCode v2 merged permissions from /api/config when /api/agent omits permissions", () => {
    const configWithAllow = [
      {
        type: "document",
        info: {
          default_agent: "coder",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        },
      },
    ]

    expect(
      resolveOpencodeEffectivePermissions({
        configRaw: configWithAllow,
        agentsRaw: [{ id: "coder", name: "Coder", mode: "primary" }],
      }).allAllowed,
    ).toBe(true)

    const configWithAgentAsk = [
      {
        type: "document",
        info: {
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
          agents: {
            coder: {
              permissions: [{ action: "edit", resource: "*", effect: "ask" }],
            },
          },
        },
      },
    ]

    expect(
      resolveOpencodeEffectivePermissions({
        configRaw: configWithAgentAsk,
        agentsRaw: [{ id: "coder", name: "Coder", mode: "primary" }],
        agentID: "coder",
      }).allAllowed,
    ).toBe(false)

    // Unknown when neither agent permissions nor config has been loaded yet.
    expect(
      resolveOpencodeEffectivePermissions({
        agentsRaw: [{ id: "coder", name: "Coder", mode: "primary" }],
      }).known,
    ).toBe(false)
  })

  test("supports v1 permission string/object format via toPermissionRuleset", () => {
    expect(isOpencodePermissionsAllAllowed(toPermissionRuleset("allow"))).toBe(true)
    expect(isOpencodePermissionsAllAllowed(toPermissionRuleset("ask"))).toBe(false)
    expect(isOpencodePermissionsAllAllowed(toPermissionRuleset({ "*": "allow", bash: "ask" }))).toBe(false)
  })
})
