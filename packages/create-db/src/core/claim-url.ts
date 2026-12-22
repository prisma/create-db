/**
 * The claim URL is the one link a person needs to keep their database, and
 * agents copy it verbatim. It is built here, and only here, with `URL` and
 * `URLSearchParams`, so a user agent such as `a b&c#d` can't break the query
 * or cut off `projectID`.
 */

export interface ClaimUrlParams {
  projectId: string;
  /** The `--user-agent` value, or the command name (`create-db`, `create-pg`, ...). */
  utmSource: string;
  utmMedium?: string;
  /**
   * How the CLI printed the result (`default`, `json`, `env`, `quiet`), or
   * `reminder` for the link that `status` without a project id prints.
   */
  utmContent?: string;
}

/** Accept HTTP(S) worker URLs, including local servers and path prefixes. */
export function isClaimWorkerUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value) || /[?#\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Build the claim URL for a project.
 * @param claimDbWorkerUrl - Origin of the claim worker, with or without a trailing slash
 * @param params - Query parameters for the claim page
 * @returns The encoded claim URL
 */
export function buildClaimUrl(
  claimDbWorkerUrl: string,
  { projectId, utmSource, utmMedium = "cli", utmContent }: ClaimUrlParams
): string {
  const url = new URL(`${claimDbWorkerUrl.replace(/\/+$/, "")}/claim`);
  url.searchParams.set("projectID", projectId);
  url.searchParams.set("utm_source", utmSource);
  url.searchParams.set("utm_medium", utmMedium);
  if (utmContent) url.searchParams.set("utm_content", utmContent);
  return url.toString();
}

/**
 * Set one query parameter on an existing claim URL, replacing any earlier value.
 * @param claimUrl - A claim URL from {@link buildClaimUrl}
 * @param name - Parameter name
 * @param value - Parameter value
 * @returns The claim URL with the parameter set
 */
export function setClaimUrlParam(
  claimUrl: string,
  name: string,
  value: string
): string {
  const url = new URL(claimUrl);
  url.searchParams.set(name, value);
  return url.toString();
}
