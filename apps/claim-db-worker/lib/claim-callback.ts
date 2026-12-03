/**
 * The sign-in callback URL of a claim, built the same way on both sides.
 *
 * The browser sends it to sign-in as the `redirect_uri`, and the callback
 * builds it again for the token exchange. OAuth rejects an exchange whose
 * `redirect_uri` differs from the one sign-in got (`invalid_grant`), so both
 * sides use this one function, which always writes the same parameters in the
 * same order. A plain claim gets `?projectID=...` only, as before.
 */

/** The region of a new database when the claim URL does not name one. */
export const DEFAULT_REGION = "us-east-1";

// Prisma Postgres region ids, such as `us-east-1` or `ap-southeast-1`.
const REGION_PATTERN = /^[a-z]{2}-[a-z]+-\d{1,2}$/;

export type ClaimCallback = {
  projectID: string;
  /** The region of the database, when the claim URL named one. */
  region?: string;
  /** Set by the expired-database page: create a new database and claim it. */
  recover?: boolean;
  /** Set on the one automatic second sign-in after a failed token exchange. */
  retry?: boolean;
};

export function parseRegion(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const region = value.trim().toLowerCase();
  return REGION_PATTERN.test(region) ? region : undefined;
}

export function claimCallbackUrl(origin: string, callback: ClaimCallback): URL {
  const url = new URL("/api/auth/callback", origin);
  url.searchParams.set("projectID", callback.projectID);
  const region = parseRegion(callback.region);
  if (region) {
    url.searchParams.set("region", region);
  }
  if (callback.recover) {
    url.searchParams.set("recover", "1");
  }
  if (callback.retry) {
    url.searchParams.set("retry", "1");
  }
  return url;
}

export function readClaimCallback(
  searchParams: URLSearchParams,
  projectID: string
): ClaimCallback {
  return {
    projectID,
    region: parseRegion(searchParams.get("region")),
    recover: searchParams.get("recover") === "1",
    retry: searchParams.get("retry") === "1",
  };
}
