/**
 * The claim page's A/B test (DR-9991), 50/50 by project:
 *
 * - `button`: one "Claim database" button that opens the login page.
 * - `sign-up-options`: every way to sign up, on the claim page itself.
 */
export const CLAIM_PAGE_VARIANTS = ["button", "sign-up-options"] as const;
export type ClaimPageVariant = (typeof CLAIM_PAGE_VARIANTS)[number];

export function parseClaimPageVariant(
  value: unknown
): ClaimPageVariant | undefined {
  return CLAIM_PAGE_VARIANTS.find((variant) => variant === value);
}

/**
 * The variant of a project's claim page. It depends on the id alone, so a
 * second visit shows the same page, with or without the `proj_` prefix.
 */
export function claimPageVariant(projectID: string): ClaimPageVariant {
  // FNV-1a, then a mix so that every bit of the hash reaches the lowest one.
  let hash = 0x811c9dc5;
  for (const character of projectID.replace(/^proj_/, "")) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 0x01000193);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash ^= hash >>> 13;
  return CLAIM_PAGE_VARIANTS[hash & 1];
}
