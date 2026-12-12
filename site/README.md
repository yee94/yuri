# Yuri website and handbook

Build both languages with `node build.mjs` from this directory. `src/index.template.html`
owns the page and `src/i18n.mjs` owns Chinese and English copy. Generated entrypoints
are `dist/index.html` and `dist/en/index.html`. Asset URLs carry content hashes to prevent
stale scripts and markup from being mixed. Node.js 24 and Bun 1.3.14+ are required
at build time: `build.mjs` invokes the Bun Markdown renderer for the handbook.
No package installation or application runtime is needed to build or serve the
site; serve `dist/` with any static server. Only referenced public resources
and vendor licenses are copied to `dist/`; source, tests and deployment state are
not published or committed as build output.

Set `SITE_STATS_URL` to the public HTTPS board URL to enable the live stats link
in both homepage headers. The `Website` workflow reads `SITE_STATS_URL` from
repository variables and uses it for both deployment targets.

## Visual direction and sequence

The page is a continuous dark canvas, not a feature-card grid. Large, restrained
sans-serif typography accompanies the existing Yuri portrait, fine lines, signal
points, and waveforms. `assets/site.css` defines the static site's semantic surface,
interaction, selection, and primary-action tokens; it does not import React app
primitives or distribute Cursor assets or fonts. Brand masters are unchanged.

The website and handbook retain their original near-black canvas (`#0a0a09`)
and off-white primary buttons (`#eeede8`). Cursor Dark applies to product
screenshots, not the website palette. The theme showcase starts with Cursor and
only lists registered palettes. Both languages reuse the
current sanitized screenshot set described in `docs/references/screenshots/README.md`.
The Remote Projects chapter pairs a sidebar close-up with a full desktop capture
from the real Yuri app (both localized for Chinese and English with sanitized project
and session data).

The sequence moves from overview to native runtime benchmarks, cross-machine workflow, and details:

1. Full-bleed portrait, Yuri wordmark, practical capability headline, and download CTA.
2. Top #1 NSH & Rust Benchmark (`#native`): open, animated head-to-head comparison
   (`20-Task RAM`, `Idle CPU`, `Speed`, `DMG size`) with staggered bar reveals, live counter
   roll-ups triggered via `IntersectionObserver`, and a collapsible full benchmark dataset.
   The Apple Silicon DMG snapshot in `build.mjs` drives the chart, savings and table.
   Refresh the final download byte counts and both localized snapshot notes together.
3. All-platform workspace panorama: desktop diff/preview switcher paired with a
   brushed black-titanium phone shell, followed by a responsive `.platform-deck`
   combining an enlarged titanium Apple Watch APNs alert showcase with the desktop
   (macOS/Windows/Linux), mobile (iOS/iPadOS/Android), and Web/VS Code coverage matrix.
   On wide, tall viewports only, subtle scroll-driven progress scales the hardware
   stage. There is no wheel interception, snap, or scroll hijacking.
4. Cross-machine Remote Projects: three concrete workflow points alongside a sidebar
   close-up (`remote-projects-sidebar.webp`), followed by the full desktop session
   capture (`remote-projects.webp`) showing remote execution and Git diff stats.
5. A tunnel-backed connection selector distinguishes desktop SSH, LAN QR pairing,
   and encrypted relay, with real configuration screenshots and explicit runtime boundaries.
6. Interactive Assistants & IM channels: official WeChat, WeCom, Feishu, and DingTalk
   channel badges plus a live contact switcher built with Yuri's procedural Bot avatars,
   masked Telegram Web K line-art wallpaper (`assets/wallpaper/`), identity-tinted
   bubbles, and session/schedule receipt cards.
7. A phone-centered Mobile & Voice scene leads with hold-to-talk dictation alongside
   assistant, swipe, and schedule screenshots, with a compact desktop/mobile ASR callout.
8. Clickable theme previews, an expandable schedule screenshot, and source-run links.

Mobile has its own natural-flow composition: no sticky scenes, smaller bounded
phones, portrait artwork framing, and stacked controls. No content depends on an
entrance animation. With JavaScript unavailable, all primary screenshots and copy
remain visible, including the original device frames. Native `details` still works.
The selectors require JS; each defaults to a meaningful screenshot.

On narrow screens the hero copy, portrait and bottom links are consecutive flow
blocks, so the artwork cannot cross the description or download controls. The
hero grows with localized text rather than clipping to a fixed viewport height.
The mobile header keeps all links reachable, hiding only the GitHub word label
below 380px while retaining its icon.
Assistant artwork and the voice waveform also follow their headings in normal
flow; connection artwork stays behind the device stage rather than its copy.

## Device and interaction contracts

The connection panorama and the dedicated mobile feature scene share a custom
brushed black-titanium phone shell (`.ti-phone`, expanded at build time via
`{{device:start}}` / `{{device:end}}` in `build.mjs`), paired with a custom CSS
laptop and a responsive titanium Apple Watch alert chassis (`.watch-showcase`).
All phone captures are 3× Retina (`1170×2532`) WebP assets rendered edge-to-edge
beneath an overlaid Dynamic Island status bar using CSS container queries (`cqw`)
with zero JavaScript resize observers.

Selectors are semantic button groups with `aria-pressed`, visible focus, and arrow,
Home, and End keyboard support. Loading previews retain the last decoded image;
failed loads show translated retry guidance, and stale requests cannot replace a
newer selection. Mobile captions use a polite live region. Reduced
motion disables scroll-progress transitions and smooth scrolling without removing any
content. Long English text uses normal document flow, not fixed text boxes.

Scroll performance budget: at most one requestAnimationFrame per scroll frame,
one bounded progress calculation, and one CSS-variable write only when progress
changes. Geometry is read on setup/resize, not per scroll.
Outside the scene, clamped unchanged progress causes no style writes;
mobile and reduced-motion modes have no scroll listener. No timer, continuous
animation loop, or per-scroll screenshot switching is used.

## Download catalog

The header uses the App-backed icon; hero and footer use the approved SVG wordmark. Inline icon symbols
are defined in `src/icons.mjs` (Simple Icons GitHub/Apple/Android paths, CC0-1.0).
`assets/downloads.js` exports a verified release snapshot for static HTML and
refreshes the catalog from GitHub's `/releases/latest` endpoint in the browser and CI.
This keeps the stable installer reachable even after hundreds of OTA releases. It uses
the same installer source as the auto-updater, not the stale repository update
manifest or OTA web bundles. Only the newest published **stable** release is
offered: prereleases, drafts and `mobile-*/v*` OTA tags are skipped, so visitors
never download a beta. A stable publication replaces its predecessor immediately.
HTTP failures preserve the snapshot.
No missing installer URL is synthesized. iOS uses the Yuri Native public TestFlight
link; availability is controlled by App Store Connect.

Browser modules use `.js` because the EdgeOne static host serves `.mjs` as
`application/octet-stream`, which browsers reject for module scripts. Live
verification checks JavaScript MIME types as well as resource hashes.

The website and handbook headers, favicon and repository READMEs reuse
`assets/brand/icon-512.webp`: the existing App icon includes its own rounded
background and contrasting portrait. Keep that backdrop when placing the mark
on arbitrary light/dark pages; the transparent monochrome masters remain available
for intentional compositions on a controlled background.

Production CI runs `sync-downloads.mjs` with its GitHub token before building. It
replaces the marked snapshot in `assets/downloads.js` from published `v*` installer
assets and `TESTFLIGHT_PUBLIC_URL`, which the workflow supplies from `YURI_NSH_IOS_INSTALL_URL`
or the current Yuri Native invitation. OTA archive releases are excluded. Missing
installers or failed catalog requests abort deployment and retain the existing
website. The generated snapshot is shared by static HTML and browser fallback,
so visitors do not need a working anonymous GitHub API request for current links.

UA Client Hints may refine architecture; iPadOS touch detection precedes desktop
classification. Unknown CPU architectures use the all-platform chooser, with
Apple Silicon explicitly required for the current macOS build. No UA data is
sent to the download service. Keep the verified fallback snapshot up to date on
releases; it is also the no-JavaScript and API-rate-limit path.

## Local verification

The handbook reads `packages/docs/content/docs/` and `sidebar.config.json` directly.
Chinese lives at `/docs/`, English at `/en/docs/`. It shares the site's dark tokens
and wordmark, with article navigation, in-page contents, title/description filtering,
and mobile native disclosure navigation. Article reading and navigation work without
JavaScript; filtering is progressive enhancement. The six merged page routes per
language retain redirects; archived translations are not published. See
`packages/docs/CONTRIBUTING.md` for the supported non-executable MDX subset.

Desktop article navigation remembers the sidebar scroll offset and advanced-group
disclosures in session storage, scoped to the tab and language. Restore disclosures
before the offset, after revealing search, so the scroll range is ready. Save only
on page exit, not on scroll; mobile document scrolling and filtered results do not
overwrite desktop navigation state. Blocked storage leaves ordinary navigation
usable. Article scroll and browser history restoration remain browser-owned.

From the repository root:

```sh
bun run site:build
bun run site:check
bun run site:test
python3 -m http.server 8794 --directory site/dist
```

## CI/CD

`.github/workflows/site.yml` validates website and handbook pull requests. Changes to `site/`, `packages/docs/`, or `scripts/docs/`
on `main`, published releases, completion of the `Release` workflow, and manual workflow dispatch deploy the verified
revision to the existing Vercel website project. PR jobs never receive deployment
credentials. Production deploys are serialized, with live HTML, anchors and asset
hash checks after deployment. A release event checks out `main`, not the possibly
older application tag. This workflow does not publish application installers or
change the update service. `workflow_run` is required because releases published
with `GITHUB_TOKEN` do not trigger another workflow's `release` event. Completion
also refreshes installers when a later OTA job fails; only public releases enter
the catalog, and release-triggered builds always use the website on `main`.

Required GitHub settings:

- Secret `VERCEL_TOKEN`: existing Vercel deployment credential.
- Variables `SITE_VERCEL_ORG_ID`, `SITE_VERCEL_PROJECT_ID`: the website project,
  intentionally separate from update-service IDs.
- Variable `SITE_URL`: public production origin used by smoke verification.
- Variable `YURI_RELEASE_IDENTITIES_VERIFIED=true`: repository publishing gate.

The same verified `site/dist/` output can also be published to a separate EdgeOne
Makers direct-upload project in the global area (including mainland China).
Set `SITE_EDGEONE_PROJECT_NAME` to enable this second deployment and provide the
dedicated `SITE_EDGEONE_TOKEN` repository secret from the account owning that
project and its bound domain; a token from another account can create a different
project with the same name. Set `SITE_EDGEONE_URL` to the custom
HTTPS origin after DNS and its certificate are ready to enable live verification.
The domain is bound in EdgeOne, and its DNS provider must publish the CNAME returned
by EdgeOne; mainland acceleration requires the domain's ICP filing. Preset preview
domains may require access tokens and are not the public verification origin.
Both providers deploy before live verification. Once the shared build passes,
failure of either provider does not skip deployment or verification of the other.
Live verification retries up to twelve times, ten seconds apart, to allow
production-domain propagation; every attempt still checks exact HTML and asset
hashes. Exhausted retries fail the workflow without rolling back either provider.
Rerunning the workflow retries publication. Until the
workflow change reaches `main`, only manual EdgeOne uploads update the mirror.

The CLI deployment root is `site/`, build is `node build.mjs`, output is `dist`.
The workflow runs `vercel pull` and `vercel build --prod` inside the full repository,
then `vercel deploy --prebuilt --prod`. This includes handbook sources outside
`site/` without copying them into the website. Do not deploy the `site/` directory
alone as a remote source build. No local `.vercel/` is committed. A Git integration
would need access to the sibling docs package and Bun at build time; keep the
workflow as the single production deployment path.
For rollback, revert the website commit on `main`, or redeploy a known-good
deployment in Vercel. Build artifacts and unused draft images are excluded from
the repository; keep approved brand masters in the repository's brand directory.

Download regressions: `bunx vitest run --config site/vitest.config.mjs` from
the repository root (OS/CPU detection, release selection, and fetch failure).

Run `node build.mjs`, `node --check assets/site.js`, and `node --check src/i18n.mjs`.
Inspect Chinese and English at 1440×900 and 390×844, plus a short desktop viewport.
Verify the connection's beginning/middle/end, all selectors (including keyboard),
schedule disclosure, locale links, image loading, hash-versioned resources, device
bounds, no horizontal overflow, no-JS, and reduced motion. A static site preview
does not exercise real pairing, relay, SSH, voice recognition, or task execution.
