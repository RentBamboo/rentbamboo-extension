/** Shared types between popup, service worker, and content driver. */

export type FbAction = "create" | "edit" | "remove";

export interface FbPayload {
  kind: "unit";
  title: string;
  price: number;
  propertyType: "apartment" | "house" | "townhouse";
  bedrooms: number;
  bathrooms: number;
  squareFootage: number | null;
  address: string;
  description: string;
  photos: string[]; // remote URLs, hero-first, ≤50
  availableDate: string | null;
  laundry: "in_unit" | "in_building" | "available" | "none" | null;
  parking: "garage" | "street" | "off_street" | "available" | "none" | null;
  airConditioning: "central" | "available" | "none" | null;
  heating: "central" | "electric" | "gas" | "radiator" | "available" | "none" | null;
  pets: { cats: boolean; dogs: boolean };
}

/** A job the popup hands to the service worker when the member clicks Post. */
export interface FbJob {
  listingId: string;
  teamId: string;
  accountId: string;
  action: FbAction;
  payload: FbPayload;
  /** For edit: the existing FB item id + URL. */
  fbItemId?: string | null;
  fbListingUrl?: string | null;
  /**
   * Opt-in auto-publish: when true, the driver clicks Publish after filling
   * (creates only, from the alarm loop). Absent/false = assisted publish.
   */
  autoPublish?: boolean;
}

/** A property link row for the Quick links section (from insert-links). */
export interface PropertyLink {
  id: string;
  propertyName: string;
  customScheduleUrl?: string | null;
  applicationUrl?: string | null;
  virtualTourUrl?: string | null;
  videos?: Array<{ id?: string | null; title?: string | null; url?: string | null }>;
  status?: string | null;
  photo?: string | null;
}

/** The report the MAIN-world driver posts back after a fill. */
export interface FillReport {
  version: string;
  steps: string[];
  errors: string[];
  next: { found: boolean; ariaDisabled: string | null };
  step2: { url: string; publishFound: boolean; skipped?: string };
  addressUnresolved: boolean;
  addressCommitted?: boolean;
  addressFinal?: string;
}
