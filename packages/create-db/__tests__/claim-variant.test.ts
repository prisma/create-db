import { describe, it, expect } from "vitest";
import { randomBytes } from "crypto";
import { claimMessageVariant } from "../src/utils/claim-variant.js";

// Same vectors as apps/claim-db-worker/__tests__/claim-variant.test.ts: the
// CLI and the claim worker must put a database in the same variant.
const VECTORS: Array<[string, "a" | "b"]> = [
  ["proj_cmabc123", "a"],
  ["cmabc123", "a"],
  ["test-project-123", "a"],
  ["proj_cmh0lvb3j00ab2vfz7y6q1k2e", "b"],
  ["cmh0lvb3j00ab2vfz7y6q1k2e", "b"],
  ["cmh0lvb3j00ab2vfz7y6q1k2f", "b"],
];

describe("claimMessageVariant", () => {
  it.each(VECTORS)("%s is variant %s", (id, variant) => {
    expect(claimMessageVariant(id)).toBe(variant);
  });

  it("ignores the proj_ prefix", () => {
    expect(claimMessageVariant("proj_cmxyz")).toBe(claimMessageVariant("cmxyz"));
  });

  it("splits ids about 50/50", () => {
    let b = 0;
    const n = 10000;
    for (let i = 0; i < n; i++) {
      if (claimMessageVariant("cm" + randomBytes(12).toString("hex")) === "b") b++;
    }
    expect(b / n).toBeGreaterThan(0.47);
    expect(b / n).toBeLessThan(0.53);
  });
});
