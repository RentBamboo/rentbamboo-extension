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
3. **Cutover note:** the old Go worker (Fly app `rentbamboo-fb-worker`) must be scaled to 0 before flipping the flag, so it can't claim rows the extension should post.

## Release an update / bug fix

Extension updates are GitHub Releases — **no website deploy needed**:

1. Bump `version` in `package.json`.
2. `npm run build:store` — builds the minified store zip into `releases/`.
3. `npm run release` — creates the GitHub release and attaches the zip.
4. Users re-download from the stable link below (until the Chrome Web Store listing is live and auto-updates take over):

```
https://github.com/RentBamboo/rentbamboo-fb-extension/releases/latest/download/rentbamboo-fb-extension.zip
```

For the Chrome Web Store: upload the same zip at the CWS developer dashboard and submit for review.

## Troubleshooting

- Reload the extension (`chrome://extensions` → reload), then hard-reload any open RentBamboo/Facebook tabs.
- Check the popup's **Developer** panel: it shows the live log, and **Send log to RB** sends entries to RentBamboo.
- Common errors:
  - *Connect to RentBamboo* — no RentBamboo tab is open; click the button, sign in, done.
  - *Wrong FB account* — signed into a Facebook account that isn't the posting member; switch accounts.
  - *Handoff failed* — the listing couldn't be handed to the FB composer; reload and retry.

## Before first CWS submission

- Fill the Chrome Web Store listing (name, description, permission justifications, privacy). See [STORE-NOTES.md](STORE-NOTES.md).
