/**
 * Wall classification for a composer that never mounted.
 *
 * FB can bounce `/marketplace/create/rental` straight into a login page or a
 * wall (identity / checkpoint) before any form field mounts. The composer
 * wait then times out with the sentinels still missing, and the fill report
 * must name the wall precisely — RB's profile ledger maps the message to
 * `signed_out` / `identity_wall` / `challenged`, while the generic "form
 * never loaded" carries no state implication.
 *
 * Pure so the mapping is unit-testable without a DOM.
 */
export type LoadBlock =
	| "redirected_to_login"
	| "identity_wall"
	| "checkpoint_wall"
	| null;

export function classifyLoadBlock(href: string, bodyText: string): LoadBlock {
	if (/\/login\//.test(href)) return "redirected_to_login";
	if (
		/confirm (your )?identity|verify (your )?identity|upload (your )?(id|i\.?d\.?)/i.test(
			bodyText,
		)
	) {
		return "identity_wall";
	}
	if (/confirm it'?s you|checkpoint|two-?factor/i.test(bodyText)) {
		return "checkpoint_wall";
	}
	return null;
}
