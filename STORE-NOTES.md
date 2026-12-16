# Chrome Web Store listing notes

**Current version:** 0.5.11

## Name

RentBamboo — Facebook Marketplace

## Description

Post your RentBamboo rental listings to Facebook Marketplace in one click. The extension fills Facebook's rental composer with the listing's details and photos from your RentBamboo posting queue, on your own logged-in Facebook session. You review and click Publish yourself — or, if your team turns on **Automatic Facebook posting** or **Facebook draft creation** in RentBamboo, the extension runs unattended: it publishes listings automatically, or saves them as drafts in your Facebook account for you to publish from the Facebook app. Built for property managers who list on RentBamboo.

## What changed in 0.5.11

- **Automatic Facebook posting** and **Facebook draft creation** settings (mutually exclusive; both off = assisted publish): the extension now clicks Publish, or clicks "Save draft", based on the account settings.
- Release/abort reasons are reported precisely (tab closed, claim expired, manual, orphan) for cleaner diagnostics.
- No more reusing an arbitrary Facebook tab (safer for the member's session).
- Longer composer wait + wall diagnostics (login/identity/checkpoint) so failures are actionable.

## Permission justifications

- **cookies** — read the logged-in Facebook account id so listings are attributed to the correct member.
- **storage** — save extension settings and the local log buffer.
- **tabs** — manage the composer tab the extension opens and fills.
- **alarms** — presence heartbeat, auto-post/auto-draft loop, and pending-handoff retries on a schedule.
- **scripting** — inject the RentBamboo bridge into RentBamboo tabs.

## Host permissions

- `facebook.com` domains — fill the rental composer on the member's own logged-in session.
- `rentbamboo.com` — read the member's posting queue.
- `utfs.io` — download listing photos.

## Privacy disclosure

The extension sends data only to RentBamboo's API and loads listing photos from RentBamboo's CDN. No third-party trackers. Logs stay in local storage unless the user sends them to RentBamboo (via the popup's "Send log to RB"). Automation is off by default and only runs for accounts whose team explicitly enabled it.
