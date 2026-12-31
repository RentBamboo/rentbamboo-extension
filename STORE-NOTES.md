# Chrome Web Store listing notes

**Current version:** 0.5.14

## Name

RentBamboo — Facebook Marketplace

## Description

Post your RentBamboo rental listings to Facebook Marketplace in one click. The extension fills Facebook's rental composer with the listing's details and photos from your RentBamboo posting queue, on your own logged-in Facebook session. You review and click Publish yourself — or, if your team turns on **Automatic Facebook posting** or **Facebook draft creation** in RentBamboo, the extension runs unattended: it publishes listings automatically, or saves them as drafts in your Facebook account for you to publish from the Facebook app. Built for property managers who list on RentBamboo.

## What changed in 0.5.14

- **Fixed the repeated 401 loop ("Couldn't load your queue (401)"):** property links no longer clear or rotate a valid install token when the backend rejects it, a stored token is reused when another call already refreshed it, and concurrent requests share one token bootstrap instead of rotating each other's token. Installs without a RentBamboo tab open also bootstrap directly from the browser's RentBamboo cookies (0.5.13, included here).
- **One install token per browser profile:** the extension sends its install id when bootstrapping, so two Chrome profiles signed into the same RentBamboo account no longer invalidate each other's token.
- **Clearer 401 message:** the popup now says the RentBamboo session expired and asks you to sign in again instead of showing a raw 401.
- **Posting no longer false-times-out:** the popup waits up to 120 seconds for the claim + composer handoff (the old 8-second timeout showed "The extension didn't respond" while the post was still starting).
- **Update banner:** the popup shows an "Update available" banner (with a link to the Chrome Web Store or the latest zip for unpacked installs) when a newer extension release exists.
- **Log privacy:** Clerk sign-in tickets that can appear in tab URLs are redacted before logs are stored or uploaded.

## What changed in 0.5.12

- **Unattended API auth:** after one visit with an open, signed-in RentBamboo tab, the extension saves an install token and calls RentBamboo directly — automatic posting/drafting now runs with no RentBamboo tab open. If the token is rotated or rejected (401), it clears the token and re-bootstraps once through an open RentBamboo tab, falling back to the tab bridge when needed.
- **Stalled-fill watchdog:** once a fill job is handed to the composer tab, the extension expects a fill report/outcome within 100 seconds. If none arrives it uploads a redacted diagnostics snapshot, reports an explicit `driver_no_response` / `composer_stalled` error to RentBamboo, and clears the active job instead of leaving it to a silent claim-TTL release.
- **Driver handshake timeout:** if the Facebook page's driver never announces readiness, the bridge reports `driver_no_response` after 20 seconds and releases the pending job instead of holding it forever.
- **Automatic failure diagnostics:** failed fills/outcomes upload the local diagnostic log once per listing automatically (secrets/tokens redacted); the manual "Send log to RB" action still works.
- **Telemetry wiring:** job team/account ids are threaded through popup and auto-publish launches, and log uploads include the listing id.

## What changed in 0.5.11

- **Automatic Facebook posting** and **Facebook draft creation** settings (mutually exclusive; both off = assisted publish): the extension now clicks Publish, or clicks "Save draft", based on the account settings.
- Release/abort reasons are reported precisely (tab closed, claim expired, manual, orphan) for cleaner diagnostics.
- No more reusing an arbitrary Facebook tab (safer for the member's session).
- Longer composer wait + wall diagnostics (login/identity/checkpoint) so failures are actionable.

## Permission justifications

- **cookies** — read the logged-in Facebook account id so listings are attributed to the correct member.
- **storage** — save extension settings, the install API token, the local log buffer, and the failure-diagnostics upload dedupe list.
- **tabs** — manage the composer tab the extension opens and fills.
- **alarms** — presence heartbeat, auto-post/auto-draft loop, and pending-handoff retries on a schedule.
- **scripting** — inject the RentBamboo bridge into RentBamboo tabs.

## Host permissions

- `facebook.com` domains — fill the rental composer on the member's own logged-in session.
- `rentbamboo.com` — read the member's posting queue and call the extension API directly with the install token.
- `utfs.io` — download listing photos.

## Privacy disclosure

The extension sends data only to RentBamboo's API and loads listing photos from RentBamboo's CDN. No third-party trackers. Logs stay in local storage, except that a failure automatically uploads a redacted diagnostic log (tokens/secrets stripped) to RentBamboo once per listing, and the user can also send them manually via the popup's "Send log to RB". The install token is stored locally in Chrome extension storage and only sent to RentBamboo. Automation is off by default and only runs for accounts whose team explicitly enabled it.
