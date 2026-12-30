# API v1

Base path: `/api/v1`

All private endpoints require the `session` HTTP-only cookie or `Authorization: Bearer <token>` — session lifetime is 30 days, with server-side revocation

Web mutations require the exact configured `Origin` — native clients omit `Origin` and use bearer authentication

JSON errors use `{ "error": "Human-readable message" }` with an appropriate `4xx` or `5xx` status — all API responses are non-cacheable

## Authentication

| Method | Path                             | Behavior                                                                                                                                          |
| ------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/config`                        | Reports Apple readiness and approved mail hosts                                                                                                   |
| GET    | `/auth/apple/start`              | Redirects to Apple’s web authorization flow                                                                                                       |
| POST   | `/auth/apple/callback`           | Validates state, exchanges code, verifies identity token, creates or finds the Apple user, sets a cookie, and redirects home                      |
| POST   | `/auth/apple/native/options`     | Creates a single-use `{ challengeId, nonce }` for the app’s Sign in with Apple request                                                            |
| POST   | `/auth/apple/native`             | Verifies `{ challengeId, identityToken, name? }` against `APPLE_APP_IDS`, finds or creates the Apple user, and returns `{ ok, token, expiresIn }` |
| POST   | `/auth/passkey/register/options` | Requires a session — creates options for an additional passkey                                                                                    |
| POST   | `/auth/passkey/register/verify`  | Requires the original session — verifies `{ challengeId, response }`                                                                              |
| POST   | `/auth/passkey/login/options`    | Creates discoverable credential options — accepts `{ native: true }` to request a bearer token on successful verification                         |
| POST   | `/auth/passkey/login/verify`     | Verifies `{ challengeId, response }` — a verified native flow returns `{ ok, token, expiresIn }`                                                  |
| GET    | `/me`                            | Profile, registered passkeys, and active sessions with a `current` flag                                                                           |
| POST   | `/auth/logout`                   | Revokes the current session                                                                                                                       |
| DELETE | `/sessions/:id`                  | Revokes an owned session                                                                                                                          |
| DELETE | `/passkeys/:id`                  | Removes an owned passkey — the last passkey cannot be removed while Apple is unlinked                                                                             |

Passkey option endpoints return `{ options, challengeId }` — pass `options` to WebAuthn, and return the credential as its JSON representation

Registration never creates a user — Apple signup must happen first

### Unlink Sign in with Apple

Authenticated `POST /auth/apple/unlink/options` returns `{ options, challengeId }` for a fresh passkey assertion with required user verification and only the current user's registered passkeys
Returns HTTP 409 if no passkey is registered or Apple is already unlinked

Authenticated `POST /auth/apple/unlink/verify` accepts `{ challengeId, response }` and returns `{ ok: true }` after verifying the signature, origin, relying party, user verification, credential ownership, and original session
The challenge expires after five minutes and is single-use and specific to unlinking — a login assertion cannot authorize unlinking

`GET /me` includes `appleLinked` and a nullable `appleUserId`
Unlinking removes only the Apple identity association — mail accounts, passkeys, and active sessions remain
The existing account becomes passkey-only — signing in with the unlinked Apple identity subsequently creates a separate workspace
The server refuses deletion of the last passkey on an unlinked account to preserve access
An automatic transactional migration allows a null Apple identity and preserves existing user IDs and dependent records

### Link Sign in with Apple

Authenticated `POST /auth/apple/link/options` returns a single-use `{ challengeId, nonce }` bound to the current user and session — the account must be unlinked
Use that nonce in a native Apple authorization request, then send `{ challengeId, identityToken }` to authenticated `POST /auth/apple/link/verify`
The server verifies Apple's signature, issuer, native audience, expiry, and nonce before adding the Apple identity to the current account
Both endpoints return HTTP 409 if Apple is already linked — verification also returns HTTP 409 if the identity belongs to another Mail Otter account
Linking never merges accounts, creates a workspace, changes mail data, or replaces the current session

## Mail and device state

| Method | Path                                   | Body or query                                                                                                                         |
| ------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/sync?since=<revision>`               | Returns `Snapshot`, or HTTP 204 when the revision matches                                                                             |
| GET    | `/events`                              | Authenticated SSE stream — sends `event: revision` with the current revision as numeric `data` on connect and after committed changes |
| POST   | `/accounts`                            | `{ name, email, username?, password, imapHost, smtpHost, smtpPort }` — validates IMAP and SMTP before storing credentials             |
| POST   | `/accounts/:id/reconnect`              | Same body as `/accounts` with the existing email — verifies credentials and keeps the account ID, cached messages, and drafts         |
| DELETE | `/accounts/:id`                        | Disconnects from all devices and removes cached mail and associated drafts — provider mail is untouched                               |
| POST   | `/mail/sync`                           | `{ accountId? }` — synchronizes one or all owned accounts and returns the snapshot plus an `errors` array                             |
| PATCH  | `/messages`                            | `{ id, read?, starred?, folder? }` — destination folder is `inbox`, `archive`, `junk`, or `trash`                                             |
| PATCH  | `/messages/bulk`                       | `{ ids, read?, starred?, folder?, permanentlyDelete? }` — applies one change to up to 1000 messages, using one provider connection per account |
| GET    | `/attachment?id=<messageId>&index=<n>` | Downloads one attachment as an opaque file                                                                                            |
| GET    | `/messages/source?id=<messageId>` | Downloads the original email source with all headers and the complete MIME body for debugging, up to 20 MB, without caching |
| PUT    | `/drafts`                              | `{ draft }` — `updatedAt` is empty for a new draft, or the timestamp from the last fetched version                                    |
| DELETE | `/drafts/:id`                          | Removes an owned draft                                                                                                                |
| POST   | `/send`                                | Multipart: `draft` as JSON, `requestId` as a UUID, and optional repeated `files` fields                                               |

`Snapshot` contains `revision`, `accounts`, `messages`, `drafts`, and `blockedSenders` — the canonical TypeScript wire shapes are in `src/lib/types.ts`

Mailbox sync publishes metadata and queues body downloads separately — a message may initially omit `html` while content is pending, and a later revision supplies its body and attachments — `html: null` marks a loaded plain-text message

Messages may include `bimiLogo`, a base64-encoded 192 × 192 PNG from trusted receiving-provider BIMI results — `null` means checked without usable artwork, and an absent field means not checked yet or an older server

BIMI checks run during metadata sync, including a one-time header backfill for cached messages — the result belongs to the individual message and is never inherited from another message with the same sender

The initial adapter recognizes exact authentication service IDs for Gmail (`mx.google.com`), iCloud (`bimi.icloud.com` and `dmarc.icloud.com`), and Fastmail (`messagingengine.com`), only through their matching IMAP hosts — acceptance requires unique provider results, `dmarc=pass` for the displayed From domain, `bimi=pass`, `policy.authority=pass`, an exact-domain BIMI assertion, and artwork matching the provider's hash — either an embedded `BIMI-Indicator` matching `policy.indicator-hash`, or for iCloud, which only sends `BIMI-Location`, the SVG at its `l=` URL matching `X-BIMI-Indicator-Hash`

This uses the receiving provider's RFC 8601 trust boundary and relies on that provider removing forged results bearing its own authentication service ID — imported or client-appended messages are not independently authenticated by this implementation

iCloud artwork is downloaded only over HTTPS on the default port from a DNS host name, without redirects, capped at 64 KB, and cached by URL and hash — the provider hash pins the exact SVG it validated, so the sender cannot swap the artwork, and empty iCloud results cached before this change are rechecked once

Providers and messages without that complete evidence fall back normally — organizational-domain fallback, standalone certificate verification, and Apple's proprietary Branded Mail are outside this version — no logo URLs are fetched without a matching provider hash

The native client's avatar order is BIMI → Gravatar → business website icon → initials — Gravatar requests use the SHA-256 hash of the trimmed, lowercase sender address and `d=404`, so a missing Gravatar continues to the website fallback

Body downloads use separate IMAP connections and a persistent queue — retries survive restarts, and completed downloads merge only content fields so newer flags and moves are preserved

Account responses never include passwords — passwords can only be supplied through the connect and reconnect endpoints

Accounts with rejected mail credentials report `reconnectRequired: true` and a reconnect suggestion in `error` — reconnect with the same provider and email to restore access

For Google and Microsoft accounts, repeat the mail OAuth flow with the same email to replace authorization while keeping the existing account and cached mail

Flag updates return `{ ok: true, ...Snapshot }` after provider confirmation

Moves return HTTP 202 with `{ ok: true, pending: true, ...Snapshot }` after saving the intent in the database — pending messages stay hidden across refreshes and mailbox syncs while the provider completes the move

Bulk flag updates and permanent deletions return `{ ok, errors, ...Snapshot }` — a provider failure only affects its own account and folder, and `errors` describes it — bulk moves are queued like single moves and return HTTP 202

Background reconciliation and sync requests resume persisted moves after a server restart — a failed move restores the cached message and records an account warning

The events stream sends a heartbeat comment every 15 seconds and rechecks session validity before each write — logout and session revocation close matching streams immediately

Fetch `/sync?since=<revision>` after a newer revision notification and after reconnecting — notifications are invalidations, with no replay history, and the initial event always announces the latest revision

Up to 6 streams may share one session — slow consumers are disconnected instead of buffering indefinitely, and EventSource automatically reconnects

The server watches each connected inbox using IMAP IDLE and reconciles all supported folders every 10 minutes, independently of browser activity — authentication failures pause listeners until the account is reconnected

Message identifiers include the account, folder path, UIDVALIDITY, and UID — treat them as opaque strings and URI-encode them where needed

## Blocked senders

| Method | Path               | Body                                                          |
| ------ | ------------------ | ------------------------------------------------------------- |
| POST   | `/blocked-senders` | `{ sender }` — an email address or a domain, case-insensitive |
| DELETE | `/blocked-senders` | `{ sender }`                                                  |

Both return `{ ok: true, ...Snapshot }` — `blockedSenders` lists the user's entries in alphabetical order and applies to every connected account, up to 1000 entries

A domain entry also covers its subdomains, so `example.com` blocks `news@mail.example.com` but not `news@myexample.com`

Inbox sync moves new arrivals from a blocked sender to the provider's Trash and marks them read before they are cached, so they never appear in the inbox or trigger a push notification

Blocking also queues cached inbox mail from that sender for Trash like a regular move — unblocking leaves trashed mail where it is

A message the user moves back into the inbox stays there, and a failed provider move keeps the message in the inbox instead of dropping it

## Draft conflicts

Send the draft’s original `updatedAt` when saving — keep an unsaved local copy until the server acknowledges it

If another device updated or deleted that draft, the server returns `409` instead of overwriting it — fetch the current snapshot and let the user resolve the conflict

## Sending and retries

Generate one UUID per logical send and reuse it for transport retries — never generate a new ID automatically after a timeout

A previously confirmed send returns success without sending again — an in-progress or uncertain submission returns `409`, requiring the user to check Sent

Idempotency records are retained for 7 days — the server cannot guarantee exactly-once SMTP delivery across an ambiguous provider failure

Attachments: up to 10 files, at most 15 MB combined — entire multipart request at most 16 MB

An SMTP acceptance can return a `warning` if some recipients were rejected or saving a Sent copy failed

## Native push notifications

Mail alerts include `aps.category: "MAIL_MESSAGE"` and a top-level `messageId` containing the server message ID
Alerts also include `aps.mutable-content: 1` and a `sender` object with `name`, `address`, and `websiteIconDomains` so the native notification service extension can show the sender avatar through communication notifications They also include `aps.content-available: 1` so the app wakes in the background to save and index the message
Avatar lookup runs on the device with no persistent notification image cache and falls back to sender initials when artwork is unavailable
The native app registers a destructive Delete action for that category and sends `PATCH /api/v1/messages` with `{"id":"<messageId>","folder":"trash"}` without marking the message read

When an alerted message becomes read, on any device or in another mail app, or is moved out of the inbox through this API, every device that was alerted receives a silent background push so the app can remove its notification

```json
{ "aps": { "content-available": 1 }, "readMessageIds": ["<messageId>"] }
```

IDs are batched per device once the user's queued moves have finished, and undelivered read pushes expire after one day

Authenticated `PUT /api/v1/push/devices` registers or refreshes an APNs installation

```json
{ "token": "hex-encoded APNs device token", "environment": "development" }
```

`environment` accepts `development` or `production` and must match the signed app's APNs entitlement
The topic is controlled by the server, never by the client
Returns `{"ok":true}`, or HTTP 503 if APNs credentials are not configured
Authenticated `DELETE /api/v1/push/devices` accepts the same body and removes only a registration owned by that session
Logging out, revoking a session, or deleting a user removes the associated device registrations and queued deliveries
Expired sessions cannot receive pushes

Notifications contain sender, subject, and a `messageId` for navigation, without the message body
The first inbox sync and UIDVALIDITY changes establish a baseline without sending historical alerts
Subsequent new unread inbox messages are queued transactionally, with per-device deduplication, retries, and a one-hour expiry

Messages include `websiteIconDomains` in priority order: the exact sender domain followed by its registrable domain when different — the Public Suffix List includes private suffixes, so fallbacks never cross into shared parents such as `co.uk` or `github.io` — personal mail providers and invalid or unrecognized domains return an empty list

Native avatars try these website icons only after BIMI and Gravatar — website artwork remains decorative and does not establish sender authenticity — candidates are computed for existing messages in each snapshot without a database migration
