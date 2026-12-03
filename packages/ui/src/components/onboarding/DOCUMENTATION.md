# Five-act setup tour

`SetupTourHost` owns legacy auto-start and workspace handoff. `SetupTourDialog` owns the shared
content across five acts (`0` Welcome, `1` Models, `2` Plugins & Capabilities,
`3` Connect Anywhere, `4` Ready). `OnboardingScreen` continues to own
pre-connection/fullscreen setup, recovery and content indexing. The tour never
opens Add Project.

## Entry and persistence

On a fresh macOS profile, the installed shell opens the native setup window
before creating a workspace. `SetupTourWindow` mounts the OpenCode compatibility
screen and first-run guide in that window with a unified 6-step header
(`01 Welcome` -> `02 OpenCode` -> `03 Models` -> `04 Tools` -> `05 Connect` ->
`06 Ready`). A fresh launch (`step: 0`) opens on Act 0 (Welcome, with
particle-to-contour assembly, luminous outline trace, and staggered reveal);
leaving Welcome verifies live OpenCode readiness. When OpenCode is already
ready (or once it reports readiness from the styled OpenCode initialization
screen `[data-tour-opencode-setup]`), step 02 plays a brief emerald ready
confirmation (`[data-tour-opencode-ready]`, skipped under reduced motion) and
automatically advances to the requested step (Act 1 by default). Resuming an
unfinished first run at a saved step `> 0` verifies OpenCode readiness before
mounting that step, gating on the OpenCode initialization screen if OpenCode is
unavailable. Model, capability and pairing choices can be skipped. The local
workspace opens only after a Ready action passes the shell's final live
readiness check and saves the Host choice. The remote option reuses the
existing Host connection flow. Closing the first-run window keeps setup
pending, with the guide's saved position available on restart.

Opening the native guide from an existing workspace uses that workspace's Host
and directory. Both entries use the same fixed appearance. A starter suggestion
prefills an editable draft in the workspace after it initializes.
Ready offers starters for importing an existing project, setting up ego lite
or cue, customizing the interface and logo, and recruiting an assistant.
History import opens the workspace's import dialog. Older installers, web,
Windows, Linux, and hosted/Capacitor mobile use the shared dialog.
The native guide dismisses the HTML startup overlay after its Host context
is verified and before asking the shell to show the window.

Desktop/web `MainLayout` mounts the host after connection. For shells without
the native startup flow, automatic eligibility
waits for home/config readiness, settings hydration and the authoritative
`projectOrderQueryOptions` snapshot. A successful settings object without a
`projects` property is the fresh-install empty catalog; an explicit malformed
property, malformed response, or failed/pending read is not an empty catalog.
The catalog is Yuri's registered-project list, not OpenCode's discovered root
project. The Host initializes an empty registry before accepting first-launch
directory updates; `lastDirectory` is migrated only from pre-registry settings,
never from a deliberate empty registry.
An existing project snapshot suppresses subsequent automatic onboarding, even if
the last project is later deleted. Opening alone records pending progress, not
completion. Closing or choosing “Skip guide” / “Set up later” from any step
immediately closes the dialog, postpones automatic presentation, retains the
current step without making a configuration change, and allows explicit resume
from the command palette.

`useSetupTourStore` saves only step/dismissal, partitioned by the stable connected
instance through `createInstanceScopedJSONStorage`; the open flag is transient.
Instance changes rehydrate that partition. Transport/generation/directory changes
remount the dialog and cancel its local work/drafts via `AbortController` and
runtime-generation/transport guards so late completions never mutate state or
advance the tour. Hosted/Capacitor mobile mounts the same host in manual-only
mode and skips the device-pairing act. Standalone VS Code has its own project registry and no Host speech settings,
so neither automatic nor manual tour is exposed there. Mini Chat and embedded
conversation roots do not mount it.

### Persistence migration (v2)

`useSetupTourStore` uses persist `version: 2` with valid steps `0 | 1 | 2 | 3 | 4`:

- Version 0 (3-step tour): `0` (Models) -> `1`, `1` (Tools) -> `2`, `2` (Voice) -> `2`.
- Version 1 (4-step tour): `0` (Models) -> `1`, `1` (Tools) -> `2`, `2` (Import) -> `4` (Ready / post-onboarding import handoff), `3` (Voice) -> `2`.
- Version 2 stores the 5-act step indices `0..4` directly while retaining dismissal.

## Real configuration owners

1. **Act 0 — Welcome (`step: 0`):** Zero-write hero entry with `TourEmblem` and
   behind-content `TourStageCanvas` particles that gather during the emblem's
   entrance. “Start setup” advances to Models; “Skip guide” closes
   without reading plugin catalogs, desktop tools, or writing configuration.
2. **Act 1 — Models (`step: 1`):** Magpie is `opencode-magpie-plugin`, pre-selected
   by default and applied once in this step. The tour submits one
   `PUT /api/config/plugins` to the connected Host for each non-empty plugin
   selection. It merges missing package names into user config in one atomic write
   and retains existing pins/options. OpenCode owns package installation and
   activation.
   Host user-scope plugin creation fills missing `$schema` with
   `https://opencode.ai/config.json` and missing `lsp` with `true`, alongside the
   selected `plugins` entries. Existing explicit values and JSONC comments survive.
   Saving the Magpie entry immediately advances the tour to Plugins & Capabilities,
   without requesting plugin inventory, activation, or waiting for a model catalog.
   Magpie itself must be set up on the connected Host (local or remote) as
   described in its setup guide (`https://usemagpie.ai/docs/start`).
   OpenAI Codex starts its advertised OAuth flow in place and DeepSeek opens the
   shared API-key field beneath the recommended cards. Additional providers
   (Anthropic, GitHub Copilot, Google Gemini, OpenRouter, Ollama or custom) reuse
   the embedded Provider editor. Both presentations keep the provider's console
   or documentation link at the point of entry. A confirmed credential write or
   OAuth grant triggers a fresh `providerCatalogQueryOptions` check for that
   provider's models. Verified connections reload providers and display the **Awake** state
   (`TourEmblem` with orbit/pulse/zoom-in, stage burst, “Add another provider”,
   and “Next”). Empty/partial catalogs or network failures keep the step open and
   surface an error alert.
3. **Act 2 — Plugins & Capabilities (`step: 2`):**
   - **Theater & Recommended Plugins:** Displays `TourCapabilitiesTheater` (paused
     while an embedded sub-view is open) and offers only **Eficy**
     (`@eficy/opencode2-plugin`) and **yee-profile** (`@yee94/opencode-profile`),
     both selected by default, rendered with `TourPluginGlyph` and independent npm
     homepage links that do not toggle card selection. Magpie is never repeated
     here. The Host deduplicates by exact npm package name across user config
     layers without reading the project or plugin inventory. “Save and continue”
     advances once the write is confirmed; an empty selection advances without a
     write. Neither rendering nor saving fetches plugin metadata or invokes
     installation, activation, or a post-save refresh. Saving is not a claim that
     a plugin or model is already usable. Failed writes preserve the selection for
     retry and show `role="alert"`.
   - **Local Capabilities (3-column grid):**
     - **ego lite** (Browser Use, `https://lite.ego.app/`) and **cue** (Computer
       Use, `https://usecue.dev/`) are backed by `useOnboardingDesktopToolsQuery`
       (`GET /api/yuri/onboarding/desktop-tools`, enabled on step 2). Detection
       runs on the connected Host and distinguishes `'installed'`, `'missing'`,
       and `'unknown'`. Query errors map to `'unknown'` and never fabricate
       `'missing'` or `'installed'`. Non-installed tools offer a “Re-check” action
       and official guide/website link.
     - **Voice** occupies the 3rd column in the same grid, reading
       `speechSettingsQueryOptions(transport)` (`enabled: step === 2 || page === 'voice'`).
       Its footer includes a direct link to the Volcengine speech console
       (`https://console.volcengine.com/speech/new`). Opening it mounts the
       embedded Voice editor sub-view with quick tabs for Doubao (`TourVoiceForm`
       reusing `useSpeechSettingsForm`, `VolcengineSpeechSettings`, and
       `/api/voice/settings`), speech recognition (`VoiceSettings section="asr"`),
       and read-aloud (`VoiceSettings section="tts"`). Entering an editor never
       changes the saved provider. API keys remain only in the form until
       submitted to the connected Host and are never added to tour persistence or
       Query keys. Failed saves retain the draft; successful Doubao saves return
       to Act 2 with the configured badge.
4. **Act 3 — Connect Anywhere (`step: 3`):** Renders `TourConnectView` showing the
   multi-device topology (phone, channels, local host, SSH hosts, E2EE relay) and
   integrates Pairing v2 inline (`pairingOpen` toggled by “Pair mobile device”,
   tracking `pairedDevice` via `onPairedChange`). Confirmed redemption returns to
   the topology with the paired device name. The footer exposes the self-hosted
   relay guide and allows skipping pairing or proceeding after confirmation.
5. **Act 4 — Ready & Post-Onboarding History Import Handoff (`step: 4`):**
   Entering Act 4 triggers the `TourStageCanvas` confetti celebration (guarded so
   Radix Portal mount ordering never drops it) and renders honest summary pills
   for confirmed models, saved plugin entries, configured voice and redeemed
   pairing. Saving the Magpie entry earns a Magpie pill without implying any
   model is ready.
   - **Start chatting** closes the tour and opens a clean New Chat draft for the
     connected Host through `openNewSessionDraftForActiveLayout()`.
   - **Conversation suggestions** use the same handoff to prefill an editable
     prompt for importing a project, setting up desktop tools, customizing Yuri,
     or recruiting an assistant. The user edits or sends it from New Chat.
   - **Import past conversations** opens the same New Chat and immediately opens
     its shared history import dialog. New Chat also exposes that entry on its
     own after setup.

### Post-onboarding `HistoryImportStep` invariants

`HistoryImportStep` owns source selection, read-only examples and the explicit
“Next” import action. Host-owned `/api/yuri/history-import/*` routes read Claude
Code, Codex, Cursor editor/CLI, DeepSeek Harness and current-instance OpenCode
histories. OpenCode selection registers its original projects and indexes
existing sessions without copying them or rewriting native configuration. Entering
this view detects sources once through a runtime-scoped Query (60s freshness,
five-minute cache retention, no focus refetch). Discovery reads only; nothing is
written until “Next”. The job Query polls only a running job. Five compact
horizontal cards show logo, source name, installation dot and metadata-derived
counts (`≈` for positive candidate counts; unavailable counts omitted; empty
inventory shows `0`). Executable/application probes run on the connected Host and
do not launch agents. Installed, not detected and unknown are distinct; readable
history remains selectable even after its tool was uninstalled.

Read-only conversation cards are grouped by source, up to five each, with title,
source logo, localized date and an excerpt preferring assistant text over user
text (excluding thinking/tool records). Sample import-state checks run in a
separate Query and mark verified entries “Already imported” without disabling
“Next”; failed/unknown checks show no status. Every source starts unchecked;
submitting with no selected sources returns without starting a job. Confirmed
jobs continue on the Host after closing the dialog; cancellation stops between
items; retries are idempotent through deterministic session IDs and verified
provenance. Tour/background source jobs import conversations only and never copy
or activate project rules, skills, or configuration. See Host
`history-import/DOCUMENTATION.md` for formats, conflict policy, limits and
intentionally lossy conversion.

## Metadata and presentation

Magpie and tool cards expose a full-card pressed button with a corner check and
selected surface. Deselection only excludes a plugin from this tour's apply batch
and never removes configuration. External documentation, console, and homepage
links remain separate controls (`target="_blank" rel="noreferrer"`) and do not
toggle cards.

The stage navigation and progress bar sit above the scrollable stage. The
welcome scene uses an animated emblem. The model stage shows the Magpie
constellation above the direct provider cards. The pairing stage shows the
connection routes between devices. Ready keeps the suggestion and import cards
opaque over the particle canvas. Provider, speech, and pairing forms stay in
the same viewport, with the footer outside the scroll container.

The standalone window and its embedded forms use the guide's fixed dark palette.
The macOS window background matches the guide's `#050508` base before the
renderer loads. Shared controls handle focus, keyboard input, and form layout.
Localized controls use `useI18n()` and retain the original package names.

## Verification

Tests cover authoritative startup gating, existing workspace suppression,
postponement/manual reopening, runtime partitioning, v2 step persistence
migration, Welcome entry, Magpie single-apply without inventory/catalog waits,
direct-provider console links + authoritative model checks + Awake state,
config-only atomic plugin saves/retry, honest desktop tool states (`installed`,
`missing`, `unknown`, query error), embedded Voice Doubao/ASR/TTS editing and
real speech save adapter, Pairing v2 handoff, Ready confetti/honest summary/New
Chat handoff, on-demand HistoryImportStep handoff, late-completion guards, and
absence of automatic work while dismissed. Browser/platform tests must use
isolated configuration or mock mutation routes rather than installing plugins or
altering speech credentials on a developer's active Host.
