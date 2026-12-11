---
name: yuri
description: Operate Yuri projects, workspaces, sessions, archives, scheduled tasks, history import, deep links, remote hosts, SSH config sync, and Relay pairing.
---

# Yuri

Load only the matching reference. Bound helpers expose available operations via `describe`; references do not grant access.

- [Projects](references/projects.md): register/edit/remove projects, manage task/session lifecycle (「归档」 / "settled", local and Remote Project sessions), discover remote hosts.
- [Scheduled tasks](references/scheduled-tasks.md): create, run, and inspect scheduled tasks and run history.
- [Session import](references/history-import.md): import normalized historical conversations into the bound Host.
- [Deep links](references/deep-links.md) & [resource identity](references/projects.md#resource-identity-and-scope).
- [Remote connections](references/remote-connections.md): SSH setup, config sync, and Relay pairing.

For themes, UI changes, or Yuri GUI plugins, load the `change-yuri` skill.

## Open-source reference

If a reference omits an operation Yuri may expose, verify the interface, runtime, and authorization in https://github.com/yee94/yuri (matching installed tag, or `main` for dev builds) before calling it unavailable. Source visibility never replaces a required bound helper.
