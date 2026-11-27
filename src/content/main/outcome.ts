/**
 * Outcome detection: after the member clicks Publish, FB lands on the seller
 * dashboard (`/marketplace/you/selling`) or redirects straight to the item
 * page. We extract the FB item id from the listing row's "Promote now" link
 * (`target_id=<itemId>`) — the path verified in the worker's recon.
 */

export interface Step2State {
  url: string;
  publishFound: boolean;
}

export function detectOutcome(): Step2State {
  const publish = Array.from(document.querySelectorAll<HTMLElement>('[role="button"],button')).find((b) =>
    /publish/i.test(b.textContent || ""),
  );
  return { url: location.href, publishFound: !!publish };
}

export function extractItemId(): { fbItemId: string; fbListingUrl: string } | null {
  // Direct redirect to the item page.
  const direct = location.pathname.match(/\/marketplace\/item\/(\d+)/);
  if (direct) {
    return { fbItemId: direct[1], fbListingUrl: location.href };
  }
  // On the seller dashboard: find the "Promote now" link for the listing.
  const promote = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="target_id"]')).find(
    (a) => /target_id=\d+/.test(a.href),
  );
  if (promote) {
    const m = promote.href.match(/target_id=(\d+)/);
    if (m) {
      return { fbItemId: m[1], fbListingUrl: `https://www.facebook.com/marketplace/item/${m[1]}/` };
    }
  }
  return null;
}
