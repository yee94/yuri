# `packages/nsh/kit` Shared Contract for Refactoring

## Goal
Replace raw, repetitive NSH Signal/fetch/cache/event/timer/form boilerplate across `packages/nsh` with Solid-style primitives in `packages/nsh/kit/`, targeting ~50% line reduction with **zero functional regression** and **finer-grained signal reactivity**.

## Primitives (`import { ... } from './kit'`)
1. **`createScopeLane(options?)`** (`kit/scope.ts`)
   - Unified Host/Lease/Lifecycle authority lane with automatic `AbortSignal`.
   - Replaces `createPageOperations`, `settingsPageLifetime`, manual `replaceLane` glue, and `let alive = true` guards.
   - `createLaneOwner(initial?)` replaces `createSettingsLaneOwner` in pure/headless modules.
   - `createActive(active?, requireLifecycle?)` replaces repeated `alive && active() && lifecycle() === 'active'`.
2. **`createStore(initial)` / `createKeySet()`** (`kit/store.ts`)
   - Solid-style `[state, setState] = createStore(...)`: per-field Signals, batched `setState(partial)`, `Object.is` dedupe, `setState.reset()`, `setState.peek()`.
   - Replaces `changed(snapshot())` coarse single-signal anti-pattern in `*-core.ts` / `*-model.ts`.
3. **`queryClient` / `createQuery` / `createInfiniteQuery` / `createMutation`** (`kit/query.ts`)
   - Keyed LRU cache + in-flight dedupe + `staleTime` + `keepPreviousData` + `invalidateOn` runtime events + `refetchInterval`.
   - Replaces manual `sequence++ / attempt / loading / error` loops, `createReadSWR`, `workspaceStatuses`, and scattered `*Revision` cross-page signals.
4. **`kit/primitives.ts`**
   - `createTimeout`, `createInterval`, `createDebouncedCallback`, `createThrottledCallback`, `createDebouncedSignal`, `createRuntimeEvent`, `createStorageSignal`, `createPullToRefresh`, `createToastSignal`, `createConfirmAction`.
   - All automatically register `cleanup()`.
5. **`createForm(initial, options?)`** (`kit/form.ts`)
   - Fine-grained form draft, `dirty()`, `changed()`, `validate()`, `confirmDiscard()`, `hydrate()`, `acceptBaseline()`.

## Mandatory Refactoring Rules
1. **Preserve 100% of observable behavior, testIDs, accessibilityLabels, i18n keys, and lease/authority invariants.**
2. **Do not remove or modify unrelated existing comments.**
3. **Beware of NSH test harnesses**: Many `packages/nsh/*.test.ts` tests transpile source files with `ts.transpileModule` and stub `require(...)` imports (like `'./page-operations'`, `'./settings-controls'`, `'./read-swr'`).
   - Always grep for tests referencing every file you edit!
   - Either keep public exports backwards-compatible or update the corresponding test stubs cleanly, AND run every affected test file with:
     `bunx vitest run --config packages/nsh/vitest.config.ts <test-files>`
4. **Eliminate real redundancy, never minify or crush readability**: Delete duplicate boilerplate, dead wrappers, manual seq/alive/timer/event/cache/snapshot plumbing, and redundant bridge layers — keep code clean, idiomatic TypeScript!
5. **Check TypeScript** with `bun run --cwd packages/nsh nsh:check` (ignore pre-existing errors in `../ui/src/*` and `history-grouped-layout-fixture.tsx`; introduce ZERO new errors in any file you touch).
