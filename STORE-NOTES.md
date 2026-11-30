# Chrome Web Store listing notes

## Name

RentBamboo — Facebook Marketplace

## Description

Post your RentBamboo rental listings to Facebook Marketplace in one click. The extension fills Facebook's rental composer with the listing's details and photos from your RentBamboo posting queue, on your own logged-in Facebook session; you review the draft and click Publish yourself. Built for property managers who list on RentBamboo.

## Permission justifications

- **cookies** — read the logged-in Facebook account id so listings are attributed to the correct member.
- **storage** — save extension settings and the local log buffer.
- **tabs** — manage the composer tab the extension opens and fills.
- **alarms** — retry pending handoffs on a schedule.
- **scripting** — inject the RentBamboo bridge into RentBamboo tabs.

## Host permissions

- `facebook.com` domains — fill the rental composer on the member's own logged-in session.
- `app.rentbamboo.com` — read the member's posting queue.
- `utfs.io` — download listing photos.

## Privacy disclosure

The extension sends data only to RentBamboo's API and loads listing photos from RentBamboo's CDN. No third-party trackers. Logs stay in local storage unless the user sends them to RentBamboo (via the popup's "Send log to RB").
