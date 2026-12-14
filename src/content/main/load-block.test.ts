import { describe, expect, it } from "vitest";
import { classifyLoadBlock } from "./load-block";

describe("classifyLoadBlock", () => {
	it("names a login redirect even when the body says nothing", () => {
		expect(
			classifyLoadBlock("https://www.facebook.com/login/?next=…", ""),
		).toBe("redirected_to_login");
	});

	it("names an identity wall at load", () => {
		for (const text of [
			"Confirm your identity to continue posting",
			"Please verify your identity before you can post",
			"Upload your ID to keep using Marketplace",
			"Upload your I.D. to continue",
		]) {
			expect(classifyLoadBlock("https://www.facebook.com/marketplace/create/rental", text)).toBe(
				"identity_wall",
			);
		}
	});

	it("names a checkpoint / 2FA wall at load", () => {
		for (const text of [
			"Confirm it's you — we noticed unusual activity",
			"Your account is protected. Complete the checkpoint to continue.",
			"Two-factor authentication required",
		]) {
			expect(classifyLoadBlock("https://www.facebook.com/marketplace/create/rental", text)).toBe(
				"checkpoint_wall",
			);
		}
	});

	it("returns null for a plain composer page or an unrelated error", () => {
		expect(
			classifyLoadBlock("https://www.facebook.com/marketplace/create/rental", "Rental details"),
		).toBeNull();
		expect(classifyLoadBlock("https://www.facebook.com/marketplace/", "")).toBeNull();
	});

	it("prefers the login redirect over body-text walls", () => {
		expect(
			classifyLoadBlock("https://www.facebook.com/login/", "Confirm your identity"),
		).toBe("redirected_to_login");
	});
});
