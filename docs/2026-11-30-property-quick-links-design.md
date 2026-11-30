# FB Extension — Property Quick Links + Sectioned Popup Foundation — Design

**Date:** 2026-11-30
**Repos:** `rentbamboo-fb-extension` (popup), `rentbamboo-com` (endpoint reuse)
**Status:** Draft for review

## 1. Background / problem

Agents often need a property's shareable links — Tour URL, Application URL,
Virtual tour — while working, and today they must open the property page or
the composer's Insert menu. The composer already has an "Insert → Tour URL /
Application URL / Virtual tour" picker (`src/components/dashboard/composer/`,
backed by `src/lib/properties/insert-links.ts`), but that's only reachable
inside a message/email composer.

Separately, the extension popup has grown organically. We want to formalize
it into labeled sections with dividers so future features slot in cleanly,
and surface the property links right next to the posting workflow agents
already use.

## 2. Goals

1. Add a **Property links** section to the extension popup: an accordion of
   the team's properties, each with a square thumbnail, expanding to
   Tour / Application / Virtual tour links with one-tap copy.
2. Restructure the popup into **labeled sections with dividers** (Posting,
   Property links, Developer) so it's a foundation for future features.
3. Reuse the existing link-resolution logic and endpoint — no new
   link-building, no duplication.
4. Preserve all existing posting functionality (team selector, due listings,
   Post button).

## 3. Non-goals

- Editing property links from the extension (read-only).
- Global hotkey overlay (deferred; popup section first).
- Any change to the composer's existing Insert menu.

## 4. Approach (chosen: Spacious, sectioned)

### 4.1 Extension popup (`rentbamboo-fb-extension`)

Restructure `src/popup/Popup.tsx` into a section system. Each section is a
small self-contained block (label bar + divider + count badge + body) so new
features are additive.

| Section | Contents | Source |
|---|---|---|
| **Marketplace posting** | team selector, due listings w/ thumbnails, Post button | existing (unchanged) |
| **Property links** | accordion: per property square thumbnail + name + city → Tour / Application / Virtual tour with Copy | new |
| **Developer** | bridge, log, local toggle | existing (unchanged) |

**Property links section behavior:**
- Loads the team's properties via the existing RB endpoint
  `/api/teams/properties/insert-links?teamId=` (already Clerk-authed and
  returns `{ id, propertyName, customScheduleUrl, applicationUrl, virtualTourUrl, videos, status }`).
- For each property, resolve the three link kinds using the same rules as
  the composer: `resolveInsertLinkUrl(property, kind)` for
  `tour` / `application` / `virtual`. Because the extension can't import the
  RB TS lib, the RB endpoint (or a thin extension proxy) resolves the URLs;
  the extension only renders.
- Copy: `navigator.clipboard.writeText(url)` → "Copied ✓" feedback.
- Square thumbnails: from the property's first photo. The `insert-links`
  endpoint does NOT project photos (it's deliberately lightweight), so the
  extension fetches property thumbnails from the existing formatted
  properties route, or the endpoint gains an optional `photos` projection.
  **Decision: add a small optional `includePhotos` flag to the insert-links
  endpoint** that projects one hero photo URL per property, so the popup
  stays one request. The thumbnail is `photos[0]` (property photos are a
  flat `photos: string[]` of URLs; there is no separate hero/cover field).
- "Not set" rows render muted with the label.

### 4.2 RB (`rentbamboo-com`)

- Add optional `includePhotos=1` to `GET /api/teams/properties/insert-links`
  that additionally projects the property's first photo (`photos[0]` or a
  hero photo field) so the popup has a thumbnail without a second request.
- No new link logic — reuse `resolveInsertLinkUrl`.

## 5. Testing

- **RB:** extend `insert-links` route test for `includePhotos` (photo present
  when flag set, absent when not; auth/team gating unchanged).
- **Extension:** vitest for the section rendering and the copy helper; manual
  e2e in the real popup (property thumbnail shows, accordion expands, copy
  puts the right URL on the clipboard, "Not set" rows muted).
- Verify the Posting section is unchanged (existing flow still posts).

## 6. Open items

- Confirm the property photo field name to project (hero vs `photos[0]`).
- Whether the extension should call `insert-links` directly or through the
  existing same-origin rb-bridge (it should — same pattern as `/todo`).
