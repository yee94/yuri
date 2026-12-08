# Search helpers

`fuzzySearch.ts` owns generic substring/fuzzy scoring. `fileMentionSearch.ts` owns `@` mention path ranking: query intent (`.ext` → files, `foo/` → directories), source-over-test, and dropping unmatched candidates. Chat autocomplete merges server hits and recent files through `rankFileMentionSearch`. Agent and skill `@` rows are jointly name-ranked by `composer-autocomplete/rows.ts` using OpenCode TUI's fuzzysort rules; skill descriptions provide lower-priority recall after name matches.

`commandPaletteRank.ts` ranks already-recalled global-search rows across categories
with exact title matches on top, followed by a unified direct-title tier (prefix
bonus + substring), multi-term title, fuzzy/cross-field, and detail-only tiers.
Within each tier, smooth dual-scale time-decay recency blends with focus-context
proximity (same worktree/directory > same project + branch > same project >
cross-project non-default feature branch) so active-workspace and recent results
lead without letting stale unrelated prefix matches or month-old snippets bury
relevant hits. It never filters authoritative matches, scores each field once
before sorting, preserves source ordering on ties, and leaves empty-query
ordering unchanged. Retrieval limits and category previews remain caller-owned.
