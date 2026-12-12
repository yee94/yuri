# Host plugin tools

Register a native `YuriPlugin` with the Gateway's `YuriPluginHost`. Each entry in `tools` defines one capability for both assistant turns and Yuri scripts. Provide `name`, `description`, `execute`, and an optional JSON `inputSchema`. Use the Host's Effect instance for registration and execution.

Scripts call `yuri.plugins.<pluginId>.<tool>(input)`. Use brackets for identifiers containing punctuation, for example `yuri.plugins['team.tools']['read-item']({ id: '123' })`. The Host rejects duplicate tool names within one plugin and reserves `__proto__`, `constructor` and `prototype` as namespace segments. The assistant tool keeps its declared name when available and receives a generated name if the declared name would conflict or is invalid for the model tool API.

`execute(input, ctx?)` takes a JSON object and returns an Effect of a JSON value. Existing callbacks can take `input` alone. Return plain JSON data such as records, arrays, strings, booleans, finite numbers or `null`. Convert dates and other class instances to explicit JSON fields. A non-JSON result fails the script with `invalid_plugin_result`.

When present, `ctx` contains an abort `signal`, `caller`, and `surface` (`assistant` or `script`). A script invocation also carries `runId` and `task`, with `task` set to `null` for an ad hoc run. Use the signal for upstream I/O and release resources when the Effect is interrupted. The Host uses cancellation for plugin calls. Keep credentials in the Host integration and return only business data. `sensitive: true` replaces the result summary in the script call trace with `[redacted]`. The business result still reaches the caller, so treat the tool description, schema, arguments, result, logs and errors as surfaces where credentials must never appear.

Tool availability is read from the current Host. Use `setToolsEnabled(pluginId, enabled)` to enable or disable a contribution and `unregisterTools(pluginId)` to withdraw it when unloading. `yuri.api.describe('plugins')` reflects available tools. A script calling a withdrawn tool receives `plugin_unavailable`. Script calls with `target` receive `remote_unsupported`.
