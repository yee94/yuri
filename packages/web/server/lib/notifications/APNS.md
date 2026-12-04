# APNs remote push — signed relay mode

Native iOS background push (notifications even when the app is **suspended or killed**) is
delivered via APNs through a **central relay**, so no user configures an Apple key. Each server
signs its relay requests with an auto-generated keypair, and tokens are bound to the server that
registered them — so a leaked device token alone can't be used to push.

## How it works

Native registration now includes the installed shell's `bundleId`, obtained via
Capacitor App metadata, not the connected Host or web bundle version. The Host
validates and persists this optional field with alert and Live Activity tokens.
It appends `.${bundleId}` to the existing Relay registration signature when present,
and checks app identity in registration caches. Re-registration after restart
or Relay switching preserves it. The Relay owns the allowlist and app-to-APNs-key
mapping; the mobile client never supplies credentials or an arbitrary APNs topic.
Existing tokens without identity retain the default-app behavior; missing fields
must not overwrite an identity already stored. Upgrade Relay before Host/client.
Direct APNs remains single-app and skips explicit tokens for other apps without
deleting them. Browser/desktop/VS Code do not acquire a native app identity; Android
notification-stream behavior is unchanged.

NSH registers the same token with its installed `com.yee94.yuri.nsh` bundle and
an opaque `routeBinding` derived from the saved connection and its authorization.
The Host echoes the binding and reports `deliveryConfigured` after relay binding
or matching direct configuration. This acknowledges the delivery setup only.
The Host groups alert delivery by locale and binding. Only the bound device's
payload gets that binding and, for a scheduled run, the project and task IDs.
NSH verifies the binding against its selected authorization before resolving the
target. Older registrations keep their existing payload shape.

1. The app registers its APNs device token with **its own server** (`POST /api/push/apns-token`,
   `useNativePushRegistration`). PWA/desktop never register — only the native Capacitor app.
2. The server **binds the token on the relay**: it POSTs `{ token, publicKeyJwk, ts, sig }` to
   `POST /v1/push/register-token`, signed with its auto-generated ECDSA P-256 key
   (`getOrCreateRelayKeypair`, persisted in settings like the VAPID keys). The relay records
   `token → serverId` where `serverId = SHA-256(publicKey)`.
3. On a trigger (ready/error/question/permission/goal_*), the server composes **generic,
     content-free** text — a **locale-specific** scenario title (from `apns-titles.js`, keyed off
     the locale stored with each device token at `POST /api/push/apns-token`) + the **session name**
     as the body, no model/project/message content — plus a **`badge`** count (see below).
     Scheduled-task runs add `task_complete` / `task_error` scenario titles (task name as the
     body, error text never crosses), gated by their own settings toggle.
    **Contact turns are the exception:** APNs keeps the assistant nickname as the title and the
    spoken message as the body (`preserveAlert`), and forwards `assistantID` so a tap opens that
    conversation. Tokens are grouped by locale (relay signatures cover `title`, so mixed locales
    cannot share one batch) and each group POSTs `{ tokens, title, body, badge, env,
    data:{sessionId|assistantID}, publicKeyJwk, ts, sig }` to `POST /v1/push/send`
    (`apns-runtime.js` → `sendViaRelay`). It does **not** gate on UI visibility (see below).
    Legacy tokens without a locale fall back to English.
4. The **Push Relay** (`packages/relay-server/src/push/`, process `yuri-push-relay`)
   verifies the signature + `ts` freshness, derives `serverId`, and only delivers to tokens bound
   to that server. It holds the project APNs `.p8` key, signs an ES256 JWT with Node crypto, and
   sends each token to APNs over HTTP/2, returning per-token results; the server drops tokens
   flagged `drop` (410 / BadDeviceToken). The Push database stores `token → serverId` bindings,
   not application plaintext. Layer 1 (`yuri-relay`) never sees these secrets.
5. Tapping a session push deep-links via the forwarded `sessionId`. Tapping a contact push
   opens that assistant via `assistantID` / `yuri://assistant/<id>`.

## Live Activity (update / end)

ActivityKit has issued **update/end push tokens** for an Activity that is
**already started on-device** since **iOS 16.1**. **Push-to-start** (creating an
Activity from APNs while the app is not running) is **iOS 17.2+** and is not
part of this Host path.

The native app registers a Live Activity token with **its own server**
(`POST /api/push/live-activity-token`: `token`, `activityId`, `sessionId`).
Those tokens are stored separately from alert APNs device tokens (same
`apns-tokens.json` file, `version` 2 `liveActivityTokensBySession`; v1 alert
data remains readable) and are never used for banner push. The Host binds them
on the relay at `POST /v1/push/register-live-activity-token` with
`{ token, platform: "ios", kind: "liveactivity", publicKeyJwk, ts, sig }` signed
over `${ts}.${token}.${platform}.${kind}`. Unregister uses
`/v1/push/unregister-live-activity-token` with the same signature, and only the
owning UI session may delete a local token.

On top-level session **completion** or **error** (child sessions and small-model
system sessions suppressed; independent of ordinary notification settings and UI
visibility) the Host calls `sendLiveActivityEnd`. Relay send is
`POST /v1/push/live-activity` with `{ tokens, event, contentState,
dismissalDate?, staleDate?, publicKeyJwk, ts, sig }` signed over
`${ts}.${sortedTokens}.${event}.${status}.${eventVersion}.${updatedAt}.${endedAt}.${dismissalDate}.${staleDate}`.
Direct mode uses HTTP/2 token auth, `apns-topic: ${bundleId}.push-type.liveactivity`,
`apns-push-type: liveactivity`, and no alert.

While sessions are still working, a periodic refresh
(`live-activity-refresh-runtime.js`, default every 30s,
`YURI_LIVE_ACTIVITY_REFRESH_INTERVAL_MS`, `0` disables) recomputes each
persisted Live Activity snapshot from the authoritative server-side session
states and pushes an **update** only when something changed — a busy→retry
transition, a newly visible top-level session, a missed idle completion, or a
stale row recovering to working. Unchanged snapshots never send, because APNs
budgets Live Activity updates per hour. Update payloads reuse the signed
live-activity contract above (`staleDate = updatedAt + 20min`, snapshot `items`
with `sessionID`/`title`/`status` rows — the same shape the foreground app
writes via ActivityKit); when the recomputed snapshot has no working row left,
the refresh sends `end` and clears accepted tokens locally. A tick is a no-op
(one token-store read) when no device registered a Live Activity token.

The APNs / relay payload **must not** carry `sessionId` or user/session content.
`contentState` is only `{ status, eventVersion, updatedAt, endedAt }`.
`complete` uses a 15-minute dismissal and `error` a 60-minute dismissal (same as
native). `staleDate = updatedAt + 20min` is for **update** events only. After a
successfully accepted `end`, the Host clears the local Activity tokens for those
devices. A Live Activity failure does not drop alert tokens or block ordinary
push. Do not log Live Activity tokens or session ids.

## Foreground suppression

APNs is **not** gated on UI visibility. A backgrounded WKWebView can't reliably report "hidden"
before iOS suspends it, so a server-side visibility gate dropped background push for short
responses. Instead the server always sends, and **iOS** suppresses the foreground banner
(`PushNotifications.presentationOptions: []` in `capacitor.config`) — so there is no notification
while the app is active, with no race. APNs is the native app's **only** channel; local
notifications were removed (a WKWebView can't tell foreground from background — `document.hasFocus()`
is unreliable — so they leaked while the app was open). The Push Relay is contacted only when a
native app with notifications on has a registered token and a trigger fires.

## App-icon badge

Each push carries an **absolute** `aps.badge` = the number of **distinct collapse-ids (`tag`)
pushed since the app was last foregrounded**. It mirrors the lock-screen banner stack.

The count is a `Set<tag>` (`pendingPushTags`) in the trigger runtime (`runtime.js`):
`toApnsGenericPayload` adds the push `tag` and returns the set size as the badge. We key by **`tag`,
not sessionId**, because the tag *is* the banner identity — iOS uses it as `apns-collapse-id`, so
same-tag pushes replace one banner while different tags are distinct banners. One session can raise
several banners (`ready-<id>`, `question-<id>`, `permission-<requestKey>` are different tags), so
counting sessionIds both over- and under-counts the stack; counting tags matches it.

It is deliberately **not** derived from the live attention snapshot (`needsAttention`/`isViewed`):
that machinery drives in-app indicators on *connected* clients, where a backgrounded client stays
"viewing" and `needsAttention` is set by a separate `session.status` event that races the push
trigger. The set self-clears via `clearPendingPushBadge` on any signal that the user is engaging
with the app: the visibility beacon (`updateUiVisibility` wrapper, `visible:true`), **plus** opening
a session (`POST /api/sessions/:id/view`) and sending a message (`POST /api/sessions/:id/
message-sent`). The latter two need no auth and fire reliably on the native app when it foregrounds,
so they are the dependable reset — the visibility beacon alone proved unreliable in WKWebView. This
mirrors the device zeroing its icon badge on `sceneDidBecomeActive` (`AppDelegate.swift`), keeping
server and device in sync.

The value flows `runtime.js` (`toApnsGenericPayload`) → `apns-runtime.js` (`sendViaRelay` body /
direct-mode `aps.badge`) → Push Relay (`packages/relay-server/src/push/schema.js` → `aps.badge`).
It is **not** signed (like `body`/`data`); the relay still only delivers to bound tokens. The set
is server-global, so every device token of a server sees the same badge.

## Modes

- **Relay (default):** Host has no Apple key. `YURI_PUSH_RELAY_URL` selects the Push
  send URL independently. Without that override, a custom effective Relay `wss://`/`ws://`
  URL maps to same-host `https://`/`http://` `/v1/push/send` (register URL is
  `/v1/push/register-token`). The product default Workers Relay provides data transport
  only: APNs and Live Activity delivery require a separate Push URL or direct credentials,
  and no device tokens are sent to that Worker. A Push origin switch re-registers persisted
  tokens and binds them again before the first send. Resolver failure leaves Push unavailable.
- **Direct (fallback):** set `YURI_PUSH_RELAY_DISABLED=true` + `YURI_APNS_KEY_ID/
  TEAM_ID/P8` to sign+send from the server itself (HTTP/2 + ES256 JWT); no relay binding needed.

## Config

Host (`apns-runtime.js`):
- `YURI_PUSH_RELAY_URL` (explicit send-URL override), `YURI_APNS_ENVIRONMENT`
  (`production` default for TestFlight/App Store builds; set `sandbox` for Xcode development
  builds). The signing keypair is auto-generated — nothing to set.
- Direct fallback: `YURI_APNS_KEY_ID`, `YURI_APNS_TEAM_ID`, `YURI_APNS_P8`
  (or `_P8_PATH`), `YURI_APNS_BUNDLE_ID`, `YURI_PUSH_RELAY_DISABLED=true`.

Push process (`packages/relay-server/src/push/`, env prefix `YURI_PUSH_RELAY_`):
`HOST` (default `127.0.0.1`), `PORT` (default `8788`), `TRUST_PROXY`, `DATABASE_PATH`,
timestamp/replay/rate-limit/token/`MAX_IN_FLIGHT` limits, plus APNs `APNS_KEY_ID`,
`APNS_TEAM_ID`, `APNS_BUNDLE_ID`, and `APNS_P8` or `APNS_P8_PATH`. See
`packages/relay-server/README.md`. SQLite is single-instance. Do not log `.p8` material,
device tokens, or signatures.

## Apple setup (one-time)

1. Apple **Keys** (not Certificates) → create an **APNs Auth Key** (`.p8`) → Key ID + Team ID;
   enable **Push Notifications** on the App ID. TestFlight / App Store builds of this product
   use bundle ID `com.yee94.yuri`.
2. Give those values only to the Push process (environment or Docker secret). Do not put the
   `.p8` on Layer 1 or on each Yuri Host when using Relay mode.
3. Xcode: confirm the Push Notifications capability; Clean Build Folder; run on device.
   Hosts default to APNs `production` (TestFlight/App Store tokens). Xcode development
   builds (sandbox tokens) need `YURI_APNS_ENVIRONMENT=sandbox`.

## Security posture

- The device token is a per-install secret, but no longer the *only* defence: every relay request
  is signed by the server's private key, and the relay only delivers to a token from its bound
  `serverId`. A leaked token alone is useless — an attacker has neither the private key nor a
  matching binding.
- `serverId` self-certifies (`SHA-256(publicKey)`). A SQLite leak exposes `token → serverId`
  bindings, not Host private keys or application plaintext. The signed `ts` (±5 min window)
  blocks replay. Signature verification lives in `packages/relay-server/src/push/crypto.js`
  and must stay aligned with `packages/web/server/lib/relay/signing-key.js`.
- Residual: trust-on-first-bind (whoever registers a token first owns it) — acceptable, since
  registering already requires possessing the token. Process rate limits are defence-in-depth.

## Data confidentiality (what the relay / Apple can see)

The push payload is **not** application-encrypted, so there is no decryption step. The text is
sent in plaintext, protected only by **TLS in transit** (HTTPS to the relay, TLS from the relay
to APNs). The request **signature is authentication, not encryption** — the relay *verifies* it
(valid / invalid), it does not hide anything.

Who can read the alert text:

- **Network hops:** nothing (TLS).
- **The Push Relay process:** the generic title + body (session name), the device token, and
  `sessionId`. It stores `token → serverId` bindings (no alert text, no payload).
- **Apple APNs:** the alert text too — APNs always reads the alert payload of an `alert` push.
- **The device:** displays it.

Ordinary session triggers stay **content-free**: a fixed scenario title (localized per device) +
the session name only — no model, project, or message content (`runtime.js` →
`toApnsGenericPayload` → `localizeApnsPayload`). The session name is the single semi-personal
field that crosses the relay/Apple on that path.

Contact-turn alerts are an intentional exception: nickname + spoken message cross the relay so
the banner reads like a normal contact. To hide even that from Apple would require an end-to-end
**encrypted payload** (`mutable-content` + a Notification Service Extension that decrypts
on-device with a key never sent to the relay) — not implemented.

## Android notification delivery

FCM delivery is not implemented. Current Android shells use `YuriNotificationService`,
a native foreground service subscribing to the Host's authenticated notification-only SSE
over direct HTTP or the existing E2EE relay. It emits local Android notifications without
Firebase or manufacturer push accounts. See `packages/mobile/README.md` → Native Android
Background Notifications for permission, reconnect, replay and process-lifetime limits.
