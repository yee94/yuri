# Swarm diagnostics

Workspace startup opens the monitor store and applies its local relay policy before publishing Folio. The workspace owns the shared store through shutdown. Standalone monitors open and close their own store. An explicit opt-out remains effective from the first publication.

Sync status uses the replica scope policy for joined devices, including offline members, and includes enabled hosted targets. A known denial excludes a local-only partition from progress without discarding its data or queued writes. Unknown membership preserves the previous diagnostic evidence. A successful source takes precedence over a failed peer for the same partition, with any reported gaps retained. Failed peer attempts remain in traffic history. Routine sync status and traffic do not create task center entries or invalidate task lists.

`createMonitor` consumes existing network observations. The workspace owner attaches `replica.onDiagnostic` to `monitor.recordReplicaProgress` and disposes the subscription with the workspace. `ReplicaProgressInput` uses temporary, workspace-unique references and monotonic run-relative milliseconds. `completed`, `failed` and `cancelled` end the run. A failed source attempt reports `waiting` with a reason so its replacement can continue the same work.

The monitor uses the existing owner-only `GET /api/yuri/swarm/traffic` route. All responses are private and uncached.

| Query | Result |
| --- | --- |
| `sample=1` | Existing local cumulative service-frame counters for the rate chart |
| `local=1` | Local traffic history, route segments and optional sync timeline. The client resolves names from its current account view. This read never refreshes the directory or enumerates services. |
| `export=1` | Explicit `yuri.swarm.diagnostics/1` JSON with allowlisted measurements and temporary numeric aliases. The client filters it again before copying. No upload or persistence. |
| No query | Existing owner history with resolved device names |

Runs, work, attempts, routes, calls and sources have independent alias spaces within each response. A network attempt can be joined by a shared attempt reference or an explicit stream association. Different unlinked attempts remain separate. Device names and timestamps never establish a join. A stream switch closes the previous segment at the observed cumulative counters. Wire counters do not supply missing business counters. A relay endpoint cannot account for unseen hops.

The default history retains 200 traffic records, 32 segments per stream and 200 progress steps. Same-state progress samples coalesce by run-relative second. Changes of state, source and attempt remain distinct. The fourth active switch to a target within five minutes marks flapping. A stall needs three consecutive reported reconciliation cycles with a known gap, available source, no pause and no receive or apply progress. Without cycle evidence the monitor makes no stall claim. All checks run on incoming events without a timer.

`monitor.test.ts` and `traffic.test.ts` cover YR10 and the local reads in YR12. The native settings fixture exercises expansion and copying. These tests do not establish VPN handoff or background behavior on a physical phone.
