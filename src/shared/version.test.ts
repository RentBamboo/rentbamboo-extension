import { describe, expect, it } from "vitest";
import { compareVersions, isVersionOutdated, parseVersion } from "./version";

describe("version helpers", () => {
  it("parses clean dotted versions", () => {
    expect(parseVersion("0.5.14")).toEqual([0, 5, 14]);
    expect(parseVersion("v1.2")).toEqual([1, 2]);
    expect(parseVersion("0.5.14-beta")).toBeNull();
    expect(parseVersion("unknown")).toBeNull();
    expect(parseVersion(null)).toBeNull();
    expect(parseVersion("")).toBeNull();
  });

  it("compares numerically with padding", () => {
    expect(compareVersions("0.5.14", "0.5.9")).toBe(1);
    expect(compareVersions("0.5.9", "0.5.14")).toBe(-1);
    expect(compareVersions("0.5", "0.5.0")).toBe(0);
    expect(compareVersions("v0.5.14", "0.5.14")).toBe(0);
    expect(compareVersions("0.5.14", "0.5.14-beta")).toBeNull();
  });

  it("fails open when either version is unknown", () => {
    expect(isVersionOutdated("0.5.13", "0.5.14")).toBe(true);
    expect(isVersionOutdated("0.5.14", "0.5.14")).toBe(false);
    expect(isVersionOutdated("0.5.15", "0.5.14")).toBe(false);
    expect(isVersionOutdated("0.5.13", null)).toBe(false);
    expect(isVersionOutdated(undefined, "0.5.14")).toBe(false);
    expect(isVersionOutdated("garbage", "0.5.14")).toBe(false);
    expect(isVersionOutdated("0.5.14", "0.5.14-beta")).toBe(false);
  });
});
