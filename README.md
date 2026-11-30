# RentBamboo — Facebook Marketplace extension

Chrome MV3 extension (Vite + React + TypeScript) that auto-fills Facebook Marketplace rental listings from RentBamboo's posting queue. It stops at the Publish button — the member reviews the listing and clicks Publish themselves (assisted publish).

## Dev setup

1. `npm install`
2. `npm run dev` (or `npm run build` for a one-shot build)
3. Chrome → `chrome://extensions` → enable Developer mode → **Load unpacked** → select `dist/`
4. In the popup's **Developer** panel, tick **Use local RentBamboo** to point the extension at your local backend.
5. Local RentBamboo needs `FB_EXTENSION_ENABLED=true` and `MARKETPLACE_PILOT_TEAM_IDS` set (see rentbamboo-com).

## Deploy (RentBamboo side)

1. Deploy rentbamboo-com as usual.
2. Set `FB_EXTENSION_ENABLED=true` in the prod environment.
3. **Cutover note:** pause the old Go worker (Fly app `rentbamboo-fb-worker`) before flipping the flag, so it can't claim rows the extension should post.

## Release to the Chrome Web Store

1. Bump `version` in `package.json`.
2. `npm run build:store` — builds and zips `dist/` into `releases/`.
3. Upload the zip at the Chrome Web Store developer dashboard (as an update, or a new unlisted item).
4. Submit for review.

## Update / bug-fix flow

Same 4 steps as above. After the update ships, tell users to reload the extension.

## Troubleshooting

- Reload the extension (`chrome://extensions` → reload), then hard-reload any open RentBamboo/Facebook tabs.
- Check the popup's **Developer** panel: it shows the live log, and **Send log to RB** sends entries to RentBamboo.
- Common errors:
  - *Bridge not loaded* — the rb-bridge script isn't running on the RentBamboo tab; reload that tab.
  - *Wrong FB account* — signed into a Facebook account that isn't the posting member; switch accounts.
  - *Handoff failed* — the listing couldn't be handed to the FB composer; reload and retry.

## Before first submission

- Replace the placeholder icons in `public/icons/`.
- Fill the Chrome Web Store listing (name, description, permission justifications, privacy). See [STORE-NOTES.md](STORE-NOTES.md).
