/**
 * Claim message test (WTP E6, December 2026): which wording a database's
 * claim message uses. The variant is a pure function of the project id, so
 * the claim worker computes the same variant when the database is claimed
 * and no new field has to travel with the claim URL. Keep this function in
 * step with `packages/create-db/src/utils/claim-variant.ts`; both are checked
 * against the same vectors in their tests.
 *
 * - `a`: the current claim-first message (control).
 * - `b`: "free, no card" first, then the claim URL, then the deletion
 *   time. The first `b` (PR #108) led with the deletion time and got
 *   fewer claims than `a`, so `b` now tests naming "no card" instead.
 *   Both wordings report `b`; tell them apart by CLI version.
 */
export type ClaimMessageVariant = "a" | "b";

/**
 * FNV-1a over the project id; the top bit picks the variant, about 50/50.
 * @param projectId - The project id, with or without the `proj_` prefix
 */
export function claimMessageVariant(projectId: string): ClaimMessageVariant {
  const id = projectId.replace(/^proj_/, "");
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 31 === 0 ? "a" : "b";
}
