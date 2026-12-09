import { describe, it, expect } from "vitest";
import { claimMessageVariant } from "@/lib/claim-variant";

// Same vectors as packages/create-db/__tests__/claim-variant.test.ts: the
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
});
