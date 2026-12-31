---
name: yuri
description: Operate Yuri projects, workspaces, sessions, archives, assistant triggers, scheduled tasks, scripts, history import, deep links, remote hosts, and Tandem node enrollment.
---

# Yuri

Load only the matching reference. Bound helpers expose available operations via `describe`; references do not grant access.

- [Projects](references/projects.md): register/edit/remove projects, move a session into a Yuri project or multi-directory workspace (`ws_*`), manage task/session lifecycle (「归档」 / "settled", local and Remote Project sessions), discover remote hosts.
- [Assistant automation](references/automation.md): read first for “盯一下”, session events, scheduled checks, or conditional delegation. Choose a trigger, wake the assistant, verify the setup.
- [Scheduled tasks](references/scheduled-tasks.md): manage existing tasks, inspect history, subscribe to completion results, or schedule from an OpenCode session.
- [Scripts](references/scripts.md): sandboxed `yuri.*` JS runtime — globals, limits, error codes, full API, running (`run_script` / `run-script`) and scheduling scripts.
- [Script workflows](references/script-workflows.md): custom scripting patterns for dry runs, delegation, skip/state, model matching, error handling and remote hosts.
- [Session import](references/history-import.md): import normalized historical conversations into the bound Host.
- [Deep links](references/deep-links.md) & [resource identity](references/projects.md#resource-identity-and-scope).
- [Remote connections](references/remote-connections.md): Tandem sign-in, one-time SSH deployment, node updates and shared configuration.
- [Fleet & remote delegation](references/fleet.md) covers connected machine profiles, remote file reads, writes, edits, grep, shell commands and async/sync subagent or A2A tasks across machines.

For themes, UI changes, or Yuri GUI plugins, load the `change-yuri` skill.

Script namespaces:

| Namespace | Use |
|---|---|
| `yuri.projects` | Manage registered project directories. |
| `yuri.sessions` | Read and operate on coding sessions. |
| `yuri.assistants` | Manage assistants, send messages and read memory. |
| `yuri.tasks` | Manage saved tasks and runs. |
| `yuri.triggers` | Manage assistant event triggers. |
| `yuri.models` | List and fuzzy-match available models. |
| `yuri.hosts` | List authorized machines. |
| `yuri.git` | Read repository changes. |
| `yuri.github` | Read repository issues and pull requests. |
| `yuri.web` | Search the web. |
| `yuri.opencode` | Read OpenCode capabilities. |
| `yuri.links` | Build deep links. |
| `yuri.plugins` | Call tools registered on the current Host. |
| `yuri.api` | Discover available signatures and schemas via `describe(prefix?)`. |

## Open-source reference

If a reference omits an operation Yuri may expose, verify the interface, runtime, and authorization in https://github.com/yee94/yuri (matching installed tag, or `main` for dev builds) before calling it unavailable. Source visibility never replaces a required bound helper.
