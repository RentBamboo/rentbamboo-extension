# Auto-publish — testing guide

How to see the new opt-in **auto-publish** mode work end to end: instead of
stopping at the Publish button, the extension fills the composer, clicks
**Next**, clicks **Publish**, and reports the live listing — all unattended
(creates only).

## What you need

1. **RentBamboo running locally** (`pnpm dev`) with `.env.local` set:
   - `FB_EXTENSION_ENABLED=true`
   - your team in the pilot gate: `DEV_TEAM=<teamId prefix>` **or**
     `MARKETPLACE_PILOT_TEAM_IDS=<teamId>` (see `src/lib/features/dev-team.ts`)
   - Mongo + Clerk wired as usual
2. **The extension built and loaded:**
   ```sh
   cd rentbamboo-fb-extension
   npm install
   npm run build          # one-shot build → dist/
   ```
   Then `chrome://extensions` → enable **Developer mode** → **Load unpacked** →
   select the `dist/` folder.
3. **In that same Chrome:** signed into **Facebook**, and a **RentBamboo tab**
   open + signed in **at least once**. On the first API call the extension
   exchanges that session for an install token (`rbExtToken`) and then calls
   RentBamboo directly — after that one visit it can run unattended with no
   RentBamboo tab open. If the token is rotated (401), it re-bootstraps when a
   RentBamboo tab is available and otherwise falls back to the tab bridge.

> If you point the extension at a local backend, tick **Use local RentBamboo**
> in the popup's **Developer** panel.

## Steps

1. **Turn the flag on.** Dashboard → Social → Facebook Marketplace → account
   card → **Auto-publish** switch → turn **On**. (The switch has a ban-risk
   caveat — that's the human-opt-in guard.)
2. **Queue a create.** Either let the sweep queue a newly-live unit, or post one
   from the composer. You need one `queued` `create` row that's under the daily
   cap.
3. **Watch it go.** Within ~1 minute the extension's `auto-publish` alarm fires:
   claim → open/activate the FB composer tab → fill → **Next** → **Publish** →
   watch for the item id → report published.
4. **Confirm it landed:**
   - Facebook: the listing is live.
   - RentBamboo Marketplace tab: the row flips to **Live**, and the activity
     feed shows `Published: <title> — $<price>`.
   - PostHog: `marketplace_extension_claim` (and the publish events).
   - Extension popup **Developer → Log**: `auto-publish` and `claim` entries.

## What success / failure looks like

| Signal | Meaning |
|---|---|
| Corner popover → "Published ✓" | fully auto-posted |
| Feed shows `Published: …` + row `live` | RB recorded it |
| Popover → identity/verify text | FB put up the identity wall → reports `identity_verification`, row backoffs, feed shows the failure |
| Popup log `auto-publish/precondition` warn | Chrome open but no FB session / no RB tab → quiet no-op (expected, not a bug) |

## Mongo shortcuts (skip the UI if you prefer)

```js
// 1. Opt the team's account into auto-publish.
db.social_fb_accounts.updateOne(
  { teamId: "<teamId>" },
  { $set: { autoPublish: true } }
);

// 2. Confirm there's a due create to post.
db.social_fb_listings
  .find({ teamId: "<teamId>", status: "queued", action: "create" })
  .toArray();

// 3. Verify the flag reaches the extension (what /extension/todo returns).
db.social_fb_accounts.findOne({ teamId: "<teamId>" }, { autoPublish: 1 });
```

## Watching it with your own eyes

The auto loop reuses `findOrCreateFbTab()`, which **activates** the composer
tab — so the browser will visibly switch to Facebook and you can watch the fill
and the Publish click happen in real time. Keep the popup's Developer log open
in a second window to see each `auto-publish` step.

## Known limits (by design)

- Runs **only while Chrome is open** — it's a foreground-browser worker, not a
  24/7 server.
- Needs a **RentBamboo sign-in once** with an open RentBamboo tab to mint the
  install token; after that no RentBamboo tab is required until the token is
  rotated/revoked and needs a re-bootstrap. No token + no tab → quiet no-op.
- **Creates only** — edits/removals stay human-assisted.
- A member with **multiple** auto-publish teams posts **one per minute** (one
  job at a time).
