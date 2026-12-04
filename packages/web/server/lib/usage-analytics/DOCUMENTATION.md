# Usage Analytics (`packages/web/server/lib/usage-analytics`)

## Purpose

Aggregates local OpenCode usage telemetry (spend, input/output/reasoning/cache tokens, sessions, turns, model & project breakdowns, and 53-week activity heatmaps) into a compact incremental SQLite rollup cache served via `GET /api/usage/analytics`.

## Data Sources & Safety Invariants

- Discovers local OpenCode SQLite databases (`opencode.db`, `opencode-v2.db`) from `OPENCODE_DATA_DIR`, `XDG_DATA_HOME/opencode`, and `~/.local/share/opencode` (deduplicated by real path).
- Source databases are opened strictly `{ readonly: true, fileMustExist: true }`. This module never writes to or modifies OpenCode's database.
- Supports both OpenCode v2 (`session_message` + `session_v2`) and legacy v1 (`message` + `session`) schemas.
- Only ingests settled assistant turns (`time.completed` present or `time_created` older than 120s) so streaming responses are never partially counted.

## Incremental Rollup Cache

- Stored at `<YURI_DATA_DIR>/usage-analytics-cache.sqlite`.
- Cold start synchronously aggregates the most recent 30 days using the indexed `time_created` range, then schedules chunked 30-day background backfill up to 365 days (`meta.backfilling: true` while active).
- Subsequent refreshes scan only `[last_synced_ts - 15m, now]` and deduplicate via `ingested_tail`, keeping warm requests under a few milliseconds even on multi-gigabyte OpenCode databases.
- Distinct session counts are computed via `usage_session_hour` so filtering by provider, model, or project produces accurate `COUNT(DISTINCT session_id)` without double-counting multi-model sessions.

## API Contract

`GET /api/usage/analytics`

Query parameters:
- `range`: `'24h' | '7d' | '30d' | '90d' | 'all'` (default `'7d'`)
- `groupBy`: `'total' | 'provider' | 'model' | 'project'` (default `'provider'`)
- `provider`, `model`, `project`: optional exact filter values from `availableFilters`
- `tzOffsetMinutes`: optional client timezone offset (matches `Date.prototype.getTimezoneOffset()`)
- `refresh`: `'1'` or `'true'` to bypass the 15s incremental sync cooldown
