# Fleet & Remote Subagent Delegation

Use the **bound fleet helper** advertised in this session's `yuri.fleet` instruction (or the assistant's `fleet_list` / `host_exec` / `remote_delegate` / `remote_delegation_status` / `remote_delegation_cancel` tools) to inspect connected machines, run direct commands, or delegate subagent/A2A tasks to another machine connected over SSH, Relay, or Direct transport.

## 1. Discovering machines (`fleet-list`)

The `<yuri-fleet>` block in your instructions gives a compact roster of machines with `agentAccess !== "off"` (including `self`, the current Hub machine, and remote machines with OS/arch/GPU, tags, description, and access level).

Before acting on a remote machine when you need live online status, registered project directories, or latest annotations, run `fleet-list` with `{}` (or `{"host":"<alias|hostId>"}`).

Access levels:
- `off`: hidden from agent scheduling.
- `read-only`: visible in `fleet-list` only; no execution or delegation.
- `delegate`: supports `remote_delegate` (A2A / subagent tasks), blocks direct `host_exec`.
- `full` allows file access, shell commands and delegation.

### Keep the task moving

Fleet is the live authority for each machine's state and access. Route by it and keep going:

- **Pick the operation from access.** `full` → `host-exec` / `host-*` files. `delegate` → `delegate` immediately with the whole task; a `host_access_denied` carrying `details.suggestedOperation:"delegate"` means the same. The user can raise access while you work, so after any `host_access_denied`, `host_unavailable`, `idle` or `offline`, run `fleet-list {"host":...}` once and route by the fresh result.
- **One owner per task.** Before a long remote task, run `delegation-status`; continue a matching delegation with its `delegationId` instead of starting another, and keep `host-exec` off a machine while its delegation runs. Retry a lost launch with the same `launchKey`.
- **Relay hiccups are transient.** A paired Relay machine that reads `idle`/`offline` usually reconnects on the next operation. Retry through Fleet after a short pause and re-check its state before reporting it unavailable.
- **Helper errors.** A non-terminal helper error is retried on the same helper. A `terminal:true` result means this session lost its binding: tell the user to continue in a new session. Fleet helpers are the discovery path; local Yuri settings, connection stores and token files hold credentials and are outside it.

### Direct files on a full-access machine

Use the bound helper for one operation at a time. Assistant tools use underscores (`host_read`, `host_write`, `host_edit`, `host_grep`). Pass `host` and `path` every time. Relative paths use the target's absolute `cwd` argument, configured default directory or home. `fleetCapabilities.hostFiles` indicates support. Fleet is a Host-scoped tool. The current session ID records task ownership and delegation attribution, and does not grant or remove the Host's Fleet capability. Never retry a remote operation on `self`.

- `host-grep` searches text, for example `{"host":"cpp-dev","path":"src","pattern":"class Server","literal":true,"include":"*.cpp"}`. Regex is the default. Set `ignoreCase` if needed. Inspect `text` and `truncated` and narrow the search when cut short. Linux and macOS use grep, Windows requires rg.
- `host-read` returns UTF-8 `text`. Use 1-based `offset` and `limit` for lines. Continue with `nextOffset` when truncated. Each page is capped at 2,000 lines and 50 KiB.
- `host-edit` accepts `edits`, for example `[{"oldText":"port = 8080","newText":"port = 8081"}]`. Every block must match once in the original file without overlap. Read again on mismatch.
- `host-write` creates parent directories and replaces the entire file with `content`. Use `host-edit` for partial changes. Keep the JSON request under 64 KiB. Read and edit accept regular text files up to 8 MiB.

## 2. Direct single-command execution (`host-exec`)

Use `host-exec` for lightweight, non-interactive checks or commands on machines with `access="full"` (e.g. `nvidia-smi`, `uname -a`, `docker ps`, running a build/test):

```json
{"host":"gpu-4090","command":"nvidia-smi --query-gpu=name,memory.used,memory.total --format=csv","cwd":"/workspace","timeoutMs":30000}
```

- `host` accepts `self`, `hostId`, `alias`, or exact `name`.
- `cwd` is optional (defaults to the target machine's home directory).
- Works across SSH, Direct, and Relay connections. If an older remote Host returns `remote_exec_unsupported`, use `delegate` instead or ask the user to update the remote Yuri gateway.

## 3. Remote Subagent / A2A delegation (`delegate`)

Use `delegate` for independent reasoning, multi-step editing, debugging, or long-running work on `self` or a connected machine.

```json
{
  "host": "cpp-dev",
  "task": "Inspect the build failure in /workspace/svrkit and report the root cause and fix.",
  "mode": "coding-agent",
  "engine": "codex",
  "directory": "/workspace/svrkit",
  "wait": "async"
}
```

Run `fleet-list` with `{"host":"cpp-dev","directory":"/workspace/svrkit"}` to discover the target's terminals and models. Use the same host and directory for delegation. Choose an entry from `engines` with `available: true`. Host-configured `acp-*` terminals can differ across machines. If a requested terminal is missing or unavailable, report that to the user. Older Hosts may expose only OpenCode models.

For a CLI, pass `engine` and its exact native `model` ID, including any provider prefix. Omit `model` for the terminal's `__default__` entry. You can also pass a full key from `models`, such as `yuri-cli-codex/__default__`, without `engine`. CLI models take no variant. OpenCode roles remain independent of terminal selection.

Retry a lost launch with the same host, model selection and `launchKey`. To continue a session, pass `delegationId` and omit `engine` and `model`. To switch terminals, supply the full target model key. To return to OpenCode, supply its original `providerID/modelID`. If the target cannot confirm the selection, check its gateway version and catalog before retrying.

With both `engine` and `model` omitted, a new coding agent uses the host's `defaultModel` or inherits the parent model. For an explicit OpenCode selection, pass `providerID/modelID` or `{providerID, modelID, variant?}`. On `delegation_model_unavailable` or `delegation_model_required`, check `details.suggestions` against the requested terminal and retry with a fresh `launchKey`.

### Image input and output

For a new task or a follow-up, pass `images` as an array of `{ "mime": "image/png", "data": "<raw Base64>" }`. Only send images explicitly supplied for this delegation. Use PNG, JPEG, GIF or WebP, at most 8 images and 8 MiB total decoded per turn. Keep paths, URLs and data URI prefixes out of `images`. A follow-up sends only its own attachments. Retry a lost request with the same images and `launchKey`.

Check `report.artifacts` even when `report.reply` is empty. For asynchronous work, call `delegation-status` with the returned `delegationId`. Use the record's `hostId` and pinned `target` to locate the output. For a coding session, read `/api/session/{remoteSessionId}/message/{messageID}` on that Host and select the zero-based `fileIndex` among `parts` of type `file`. For an assistant, use `remoteAssistantId`, `messageID` and `attachmentID` on the same Host. A true `report.artifactsUnavailable` means the message lookup failed. Check the target session before concluding that no image was returned.

Key options:
- `mode` defaults to `"coding-agent"` and creates or continues a session on the target machine. Use `"assistant"` to message the target machine's Yuri Assistant and omit `engine` and `model`.
- `directory`: optional absolute directory on the target machine. If omitted, falls back to the machine's `defaultWorkdir`, first registered remote project, or its home directory.
- `wait`:
  - `"async"` returns a record with `id`, `status` and `remoteSessionId`. Use `id` as `delegationId`. The Hub wakes this session on completion, failure and new pending requests detected by native wait.
  - `"sync"` returns the record when settled, blocked or timed out. Check `status` before consuming `report.reply`. For `waiting_input`, tell the user which remote session needs review and summarize `report.pendingRequest`. Never grant permission on the user's behalf.
- `delegationId`: pass a previous `delegationId` to send a follow-up prompt to the same remote subagent session.
- `launchKey`: optional caller-chosen idempotency key for safe retries.

## 4. Tracking & cancelling delegations

- `delegation-status`: pipe `{"delegationId":"del_..."}` to inspect one delegation, or `{}` to list recent delegations for this caller.
- `delegation-cancel`: pipe `{"delegationId":"del_..."}` to abort a running remote subagent with idempotent reconciliation.

## 5. Safety & anti-loop rules

- Remote targets are fail-closed: an offline, incompatible, or denied host never falls back to local execution.
- A delegated session (`delegatedFrom`) cannot delegate again or call direct Fleet tools.
