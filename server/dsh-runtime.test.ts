import { describe, expect, it } from "vitest";
import {
  DSH_MIN_VERSION,
  compareDshVersions,
  isSupportedDshVersion,
} from "../shared/dsh-runtime.js";

describe("DSH version compatibility", () => {
  it("compares stable and prerelease versions using semver precedence", () => {
    expect(compareDshVersions("0.2.2", DSH_MIN_VERSION)).toBe(1);
    expect(compareDshVersions("0.2.2-rc.5", DSH_MIN_VERSION)).toBe(1);
    expect(compareDshVersions("0.2.2-rc.1", DSH_MIN_VERSION)).toBe(0);
    expect(compareDshVersions("0.2.2-rc.0", DSH_MIN_VERSION)).toBe(-1);
    expect(compareDshVersions("0.2.1", DSH_MIN_VERSION)).toBe(-1);
    expect(compareDshVersions("v0.2.2-rc.5", DSH_MIN_VERSION)).toBe(1);
    expect(compareDshVersions("not-a-version", DSH_MIN_VERSION)).toBeNull();
  });

  it("accepts the supported minimum and newer releases", () => {
    expect(isSupportedDshVersion("0.2.2-rc.1")).toBe(true);
    expect(isSupportedDshVersion("0.2.2-rc.5")).toBe(true);
    expect(isSupportedDshVersion("0.2.2")).toBe(true);
    expect(isSupportedDshVersion("0.2.1")).toBe(false);
    expect(isSupportedDshVersion("invalid")).toBe(false);
  });
});
