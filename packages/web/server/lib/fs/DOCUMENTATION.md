# FS Module Documentation

## Purpose
Own filesystem API behavior for the web server runtime, including file operations, directory listing, reveal, and background command execution jobs.

## Entrypoints and structure
- `packages/web/server/lib/fs/routes.js`: route registration and runtime-owned state for `/api/fs/*` endpoints.
- `packages/web/server/lib/fs/search.js`: fuzzy filesystem search runtime used by non-FS routes (for example project icon discovery).
- `packages/web/server/lib/fs/binary-file.js`: shared 8 KiB binary sniff for Web stat, Electron binary-path IPC, and both VS Code stat adapters. Strict UTF-8 decoding permits an incomplete trailing code point only when the opened file's size confirms more bytes remain; NUL, malformed sequences, and incomplete UTF-8 at EOF remain binary. File handles close on every outcome, and filesystem errors propagate.

## Public exports
- `registerFsRoutes(app, dependencies)` from `routes.js`
  - Registers all filesystem routes:
    - `GET /api/fs/home`
    - `GET /api/fs/recent-repositories` returns `{ repositories: [{ path, branch }] }` for the project picker. The Host scans three levels below its home and two below the parents of its registered workspace paths. Discovery caps roots, directory visits, concurrent reads and returned repositories. It skips hidden and build trees, directory symlinks and protected macOS home folders. It reads normal `.git` directories without invoking Git, includes initial branches without commits, and ranks by the first available modification time from `logs/HEAD`, `index`, or `HEAD`. Unreadable child directories are skipped, while a failed home scan returns an error. Client disconnect cancels further work between batches. The response is `no-store`.
    - `POST /api/fs/mkdir`
    - `GET /api/fs/read`
    - `GET /api/fs/stat` (includes an `isBinary` classification from an 8 KiB file sample). Opt-in `fingerprint=true` returns content `sha256` for files up to 32 MiB, after the existing read policy and realpath checks. `image-fingerprint.js` owns a bounded 128-path memo keyed by device/inode/size/mtimeNs/ctimeNs; hashing uses serialized 256 KiB reads and rejects mutation during the read. Same-size writes restoring mtime still change ctime. Responses are `no-store`; callers must authorize/stat again before using durable bytes. Hashing is local filesystem work, not a second network body download. VS Code reuses this helper after its own path authorization.
    - `GET /api/fs/raw`
    - `GET /api/fs/serve/:path(*)`
    - `POST /api/fs/write`
    - `PUT /api/fs/prompt-attachments/:attachmentID` (binary prompt attachment; returns `{ path, size, mime, sha256 }`). Chat uses `?storage=temporary`: bytes stream into a private `<os.tmpdir()>/yuri-prompt-*/<filename>` on the active model host, including relay clients. The query parameter deliberately avoids adding a CORS request header: Electron UI OTA updates retain installer-owned backends and their fixed preflight allowlist. Older hosts ignore the query and continue accepting uploads within their existing 25 MiB limit in the content-addressed store; temporary/large-file storage requires an updated host. Temporary storage has no model-context byte limit; size and SHA-256 are verified before returning, and failed/aborted uploads are removed. Successful files remain for later tool reads until OS/user temporary-file cleanup. The legacy/default mode retains the 25 MiB content-addressed store under `<yuriDataDir>/prompt-attachments/<sha256-prefix>/<sha256><ext>`; Assistant storage is unchanged.
    - `POST /api/fs/delete`
    - `POST /api/fs/rename`
    - `POST /api/fs/reveal`
    - `POST /api/fs/exec`
    - `GET /api/fs/exec/:jobId`
    - `GET /api/fs/list`
  - Owns exec job queue state (`execJobs`) and lifecycle/TTL pruning.
  - Read-only file endpoints accept paths outside the active workspace; mutating and command endpoints enforce workspace boundary checks with active project + worktree fallback support.
- `createFsSearchRuntime({ fsPromises, path, spawn, resolveGitBinaryForSpawn })` from `search.js`
  - Returns `{ searchFilesystemFiles(rootPath, options) }`.
  - Supports fuzzy matching, hidden-file handling, and optional `git check-ignore` filtering.

## Composition contract with `index.js`
- `index.js` provides composition-time dependencies only (platform primitives + callbacks such as `resolveProjectDirectory`, `normalizeDirectoryPath`, and `buildAugmentedPath`).
- `index.js` no longer owns FS route handlers or FS exec job state.

## Notes for contributors
- Stat includes `mimeType` and `filename`; opt-in SHA-256 is omitted above 32 MiB rather than rejecting otherwise valid files. Empty files can be fingerprinted.
- `/api/fs/serve` retains its original URL/body/MIME and relative-resource behavior. After existing authorization it emits `Cache-Control: private, no-cache`, `Vary: Authorization, Cookie`, and a weak size/mtime/ctime ETag; `sendFile` streams the body and handles conditional requests. This is browser-private revalidation, not a durable-cache guarantee. Tests cover relative CSS/JS, 304, updates and deletion.
- `/api/fs/raw` also streams non-video bodies above 32 MiB. Client complete-body persistence is bounded independently; cold Range responses are not published as complete entries.
- `/api/fs/raw` serves video MIME types (MP4/M4V/MOV/WebM/OGV) using Express's
  streamed `sendFile` after the existing path authorization/realpath checks.
  Explicit Range requests and HEAD use the same path: 206/Content-Range,
  suffix/open-ended reads, 416 and disconnect cancellation are transport-neutral.
  `raw-video.test.js` exercises the real route; the compiled Relay E2E test checks
  that authorized ranges retain metadata/bytes across the encrypted tunnel.
- Keep filesystem policy (read access, workspace root checks for mutations, error mapping, exec timeout behavior) inside this module, not in the composition root.
- Optional `GET /api/fs/read` responses retain their `text/plain` body and set `x-yuri-file-exists` to `true` or `false` so empty files remain distinguishable from missing files.
- If adding new `/api/fs/*` endpoints, add them in `routes.js` and extend this document.
