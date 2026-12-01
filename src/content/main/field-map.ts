/**
 * The FB rental composer field map and fill primitives.
 *
 * Ported from the verified spike (`fb-extension-spike`), which itself was
 * grounded in `rentbamboo-fb-worker/docs/fb-marketplace-recon.md` (live
 * verified 2026-11-12). Selector conventions:
 *   - fields wrapped in `label` (class `x78zum5 xh8yej3`)
 *   - comboboxes `[role="combobox"]` with aria-labels; options `[role="option"]`
 *   - photo input `input[type="file"][accept*="image"]`
 *
 * IMPORTANT (proven in the spike): FB's ADDRESS combobox selects via KEYBOARD
 * navigation (ArrowDown highlights, Enter commits), NOT via clicks on the
 * `<li role="option">`. Never rely on clicking the address suggestion.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** React-safe value setter: native value setter + input/change events. */
export function nativeSet(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Find a field by its wrapping label's text. */
function labeled(re: RegExp): HTMLInputElement | HTMLTextAreaElement | null {
  const labels = Array.from(document.querySelectorAll("label"));
  const l = labels.find((x) => re.test((x.textContent || "").slice(0, 120)));
  if (!l) return null;
  return (l.querySelector("input, textarea") as HTMLInputElement | HTMLTextAreaElement | null) || null;
}

/**
 * True once the composer's core fields have mounted. FB renders the form
 * asynchronously after document_idle; the driver waits on this before
 * touching anything so fields (especially the photo input) aren't looked up
 * on a still-empty page.
 */
export function composerSentinelsReady(): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!document.querySelector('input[type="file"][accept*="image"]')) missing.push("photos");
  if (!document.querySelector('input[aria-label="Address"]') && !labeled(/address/i)) {
    missing.push("address");
  }
  if (!labeled(/price/i)) missing.push("price");
  return { ok: missing.length === 0, missing };
}

/** Open a combobox (by label/aria) and pick an option by label regex. */
export async function pickCombobox(
  labelRe: RegExp,
  optionRe: RegExp,
  logName: string,
  steps: string[],
): Promise<string | null> {
  const box = Array.from(document.querySelectorAll<HTMLElement>('[role="combobox"]')).find((c) => {
    const lab = c.closest("label");
    return (lab && labelRe.test((lab.textContent || "").slice(0, 120))) || labelRe.test(c.getAttribute("aria-label") || "");
  });
  if (!box) {
    steps.push(`${logName}: combobox not found`);
    return null;
  }
  box.click();
  await sleep(900);
  const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
  const match = options.find((o) => optionRe.test((o.textContent || "").trim())) || options[0];
  if (!match) {
    steps.push(`${logName}: no options rendered`);
    return null;
  }
  const picked = (match.textContent || "").trim();
  match.click();
  await sleep(600);
  steps.push(`${logName}: picked "${picked}"`);
  return picked;
}

/** Toggle a switch to a desired state. */
export async function clickSwitch(
  labelRe: RegExp,
  wantOn: boolean,
  logName: string,
  steps: string[],
): Promise<boolean> {
  const holder = labeled(labelRe);
  const sw =
    holder && holder.getAttribute("role") === "switch"
      ? (holder as unknown as HTMLElement)
      : holder?.querySelector<HTMLElement>('[role="switch"]');
  if (!sw) {
    steps.push(`${logName}: switch not found`);
    return false;
  }
  const on = sw.getAttribute("aria-checked") === "true";
  if (on !== wantOn) {
    sw.click();
    await sleep(400);
  }
  steps.push(`${logName}: ${wantOn ? "ON" : "OFF"}`);
  return true;
}

/** Set a text field by label. */
export function setText(
  labelRe: RegExp,
  value: string,
  logName: string,
  steps: string[],
): void {
  const el = labeled(labelRe);
  if (!el) {
    steps.push(`${logName}: field not found`);
    return;
  }
  nativeSet(el, value);
  steps.push(`${logName}: set`);
}

/** Inject photo bytes into FB's file input via DataTransfer (trusted path). */
export async function injectPhotos(
  photoDataUrls: string[],
  steps: string[],
): Promise<boolean> {
  if (photoDataUrls.length === 0) return true;
  // The input can still be mounting when the fill starts; retry briefly so
  // photos are never silently dropped on a slow render. waitForComposer()
  // usually covers this, but a React remount can race the first lookup.
  let input: HTMLInputElement | null = null;
  for (let i = 0; i < 10 && !input; i++) {
    input = document.querySelector<HTMLInputElement>('input[type="file"][accept*="image"]');
    if (!input) await sleep(500);
  }
  if (!input) {
    steps.push("photos: file input not found");
    return false;
  }
  const dt = new DataTransfer();
  photoDataUrls.forEach((dataUrl, i) => {
    const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    const bin = atob(base64);
    const arr = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) arr[j] = bin.charCodeAt(j);
    dt.items.add(new File([arr], `photo-${i}.jpg`, { type: "image/jpeg" }));
  });
  input.files = dt.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(2000);
  steps.push(`photos: injected ${dt.files.length} files`);
  return dt.files.length > 0;
}

/**
 * Address typeahead — reliably SELECT a suggestion, never just type.
 *
 * FB's address combobox is a proper ARIA combobox: it selects via keyboard
 * navigation, not by clicking the `<li>` options. We drive it with the
 * keyboard, pick the suggestion that best matches the typed address, and
 * FAIL SAFE (addressUnresolved) when FB renders no suggestion or the
 * selection doesn't commit — so an unverified address can never reach Next.
 */
export interface AddressResult {
  ok: boolean;
  finalValue: string;
  unresolved: boolean;
  committed: boolean;
  optionHTML?: string;
  errorText: string | null;
}

export async function selectAddress(
  address: string,
  steps: string[],
): Promise<AddressResult> {
  const addr = document.querySelector<HTMLInputElement>('input[aria-label="Address"]') || (labeled(/address/i) as HTMLInputElement | null);
  const result: AddressResult = { ok: false, finalValue: "", unresolved: true, committed: false, errorText: null };
  if (!addr) {
    steps.push("address: field not found");
    return result;
  }

  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const score = (typed: string, optText: string) => {
    const t = norm(typed).split(" ").filter(Boolean);
    const o = norm(optText);
    if (!t.length) return 0;
    let hits = 0;
    for (const w of t) if (o.includes(w)) hits++;
    return hits / t.length;
  };
  const key = (k: string) =>
    addr.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

  addr.focus();
  nativeSet(addr, "");
  await sleep(200);
  nativeSet(addr, address);
  addr.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(300);

  // Poll for a visible listbox of suggestions.
  let options: HTMLElement[] = [];
  for (let i = 0; i < 12 && !options.length; i++) {
    await sleep(500);
    const listboxes = Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).filter(
      (lb) => lb.offsetParent !== null,
    );
    const fromListbox = listboxes.flatMap((lb) => Array.from(lb.querySelectorAll<HTMLElement>('[role="option"]')));
    const fromAnywhere = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    options = (fromListbox.length ? fromListbox : fromAnywhere).filter(
      (o) => (o.textContent || "").trim().length > 0,
    );
  }

  if (!options.length) {
    steps.push("address: FB returned no suggestions — unresolved");
    return result;
  }

  let bestIdx = 0;
  let bestScore = -1;
  options.forEach((o, i) => {
    const s = score(address, o.textContent || "");
    if (s > bestScore) {
      bestScore = s;
      bestIdx = i;
    }
  });
  result.optionHTML = options[bestIdx].outerHTML.slice(0, 300);
  steps.push(
    `address: ${options.length} suggestions, best idx ${bestIdx} score ${bestScore.toFixed(2)} "${(options[bestIdx].textContent || "").trim().slice(0, 50)}"`,
  );

  // Keyboard: ArrowDown (bestIdx+1) times to highlight, Enter to commit.
  for (let k = 0; k <= bestIdx; k++) {
    key("ArrowDown");
    await sleep(150);
  }
  key("Enter");
  addr.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
  await sleep(900);

  // Verify committed via FB's own validation error text (the input value
  // alone is a false-positive trap — typed text persists when un-committed).
  const hasAddrError = () =>
    Array.from(document.querySelectorAll("div,span,p")).some(
      (e) =>
        /choose one of the addresses/i.test((e.textContent || "").trim()) &&
        (e.textContent || "").trim().length < 120,
    );
  const streetCore = norm(address).split(" ").slice(0, 2).join(" ");
  const valueOk = !!addr.value && norm(addr.value).includes(streetCore);
  const committed = valueOk && !hasAddrError();

  result.finalValue = addr.value;
  result.committed = committed;
  result.ok = committed;
  result.unresolved = !committed;
  result.errorText = hasAddrError() ? "FB rejected address" : null;
  steps.push(committed ? `address: committed "${addr.value}"` : "address: not committed — unresolved");
  return result;
}
