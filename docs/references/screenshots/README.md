# Product screenshots

The root READMEs, website and handbook reuse the approved, sanitized WebP assets
under `site/assets/shots/`. English interface captures use the `en-` prefix;
Chinese captures use the corresponding unprefixed filename. The two desktop
cover screenshots are shared by both languages.

- `workspace-diff.webp`: desktop conversation with code diff review and file tree.
- `workspace-preview.webp`: desktop conversation with an interactive page preview.
- `schedule.webp` / `en-schedule.webp`: desktop Schedule.
- `remote-projects.webp` / `en-remote-projects.webp`: desktop Remote Projects workspace.
- `remote-projects-sidebar.webp` / `en-remote-projects-sidebar.webp`: sidebar close-up showing local and remote host repos.
- `m-home.webp` / `en-m-home.webp`: mobile Projects.
- `m-swipe.webp` / `en-m-swipe.webp`: mobile Project row with the pin/archive
  rail revealed.
- `m-assistants.webp` / `en-m-assistants.webp`: assistant contacts.
- `m-schedule.webp` / `en-m-schedule.webp`: scheduled tasks.
- `m-usage.webp` / `en-m-usage.webp`: mobile Usage & Limits overview (spend trend, provider breakdown, activity heatmap, and Liquid Glass usage orb).
- `m-asr-send.webp` / `en-m-asr-send.webp`: mobile session composer with active hold-to-talk voice dictation overlay.

## Current capture set

The current capture set (2026-12) is captured directly from the native NSH
clients — NSH Desktop (macOS AppKit + Rust host) and NSH iOS (UIKit on iPhone
Simulator) — stored as sRGB WebP with embedded metadata stripped:

- Desktop covers: `workspace-diff.webp` (`2000×1319`, real macOS NSH Desktop
  capture used as the README lead hero and website primary stage) and
  `workspace-preview.webp` (`3238×1936`, 2× Retina real macOS NSH Desktop
  interactive preview capture), shared by both languages, showcasing real Yuri
  repository code, multi-hunk syntax-highlighted diffs, staged Git file trees,
  and the live interactive preview pane.
- Desktop views (`remote-projects`, `ssh`, `add-device`, `settings-remote`,
  `schedule`, `assistant`, and four native theme previews `theme-cursor-dark`,
  `theme-tokyonight-dark`, `theme-vitesse-dark-dark`, `theme-nord-dark`, plus
  their `en-` English equivalents): `2880×1800` (2× Retina for `1440×900`
  frames).
- Sidebar focus (`remote-projects-sidebar`, `en-remote-projects-sidebar`):
  `520×760` (2× crop showing local `yuri` alongside `Dev Server` and `GPU Box`).
- Desktop voice close-ups (`asr-desk-close`, `en-asr-desk-close`): `1970×674`.
- Native iOS captures (`m-home`, `m-swipe`, `m-assistants`, `m-schedule`,
  `m-usage`, `m-asr-send`, plus `en-` equivalents): `1170×2532` (3× Retina,
  captured from iPhone 17 Pro iOS 26.5 Simulator with Liquid Glass tab bar and
  usage orb; simulator status bar masked cleanly for the website's `.ti-phone`
  frame).

All captures use authentic Yuri repository code and sanitized remote host
examples (`Dev Server`, `GPU Box`) with no internal or personal workspace data.

Update this list and the captions together when the entry points shown change.
Use repository-relative image paths in the root READMEs and `/assets/shots/`
paths in handbook articles.

中文：根目录 README、官网与手册共用 `site/assets/shots/` 中已脱敏的素材，
按语言选图即可。更新图片时同步检查实际入口和配文，不需要另存一套副本。
