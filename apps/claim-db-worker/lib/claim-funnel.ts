/**
 * The claim funnel, one event per step, each keyed on `project-id` (DR-9991):
 *
 * 1. `create_db:claim_page_viewed_client`: the claim page, in a browser.
 * 2. `create_db:claim_button_clicked`: the claim button, in a browser.
 * 3. `create_db:claim_sign_in_started`: the worker sent the browser to sign in.
 *    `utm_content` is the claim link's own tag, `reminder` for the link that
 *    `create-db status` prints. Join it to the outcome by `project-id`.
 * 4. `create_db:claim_callback_received`: sign-in came back to the callback.
 *    `create_db:claim_sign_in_retried` marks the one automatic second sign-in
 *    after an `invalid_grant`.
 * 5. The outcome: `create_db:claim_successful`, `create_db:claim_already_owned`
 *    (claimed before, into the signed-in account), or `create_db:claim_failed`
 *    with the `failure-step` that failed.
 * 6. `create_db:claim_success_page_viewed`: the success page, in a browser.
 *
 * None of them carries the sign-in code, state or tokens.
 */

/** The callback step that failed, on `create_db:claim_failed`. */
export const FAILURE_STEPS = [
  "state-check",
  "token-exchange",
  "project-check",
  "link-check",
  "link-ended",
  "transfer",
  "recovery-create",
  "recovery-transfer",
] as const;
export type ClaimFailureStep = (typeof FAILURE_STEPS)[number];

export function analyticsId(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value)
    ? value
    : undefined;
}

/** Keep the original id for OAuth and API requests. Normalize only telemetry. */
export function analyticsProjectId(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const bare = analyticsId(value.replace(/^proj_/, ""));
  if (
    !bare ||
    bare.startsWith("proj_") ||
    bare === "undefined" ||
    bare === "null"
  ) {
    return undefined;
  }
  return analyticsId(`proj_${bare}`);
}

// Only known OAuth response codes. Even a lowercase word can be private.
const OAUTH_ERRORS = new Set([
  "invalid_request",
  "unauthorized_client",
  "access_denied",
  "unsupported_response_type",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
  "login_required",
  "interaction_required",
  "account_selection_required",
  "consent_required",
]);

export function oauthErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && OAUTH_ERRORS.has(value)
    ? value
    : undefined;
}

/**
 * The properties of `create_db:claim_sign_in_started`, read from the callback
 * URL the browser asked a sign-in URL for. `undefined` for any URL that is
 * not a claim callback with a project id.
 */
export function signInStartedProperties(
  redirectUri: unknown,
  origin: string
): Record<string, unknown> | undefined {
  if (typeof redirectUri !== "string") {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return undefined;
  }
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.pathname !== "/api/auth/callback"
  ) {
    return undefined;
  }
  const projectID = analyticsProjectId(url.searchParams.get("projectID"));
  if (!projectID) {
    return undefined;
  }
  return {
    "project-id": projectID,
    ...(url.searchParams.get("recover") === "1" ? { recover: true } : {}),
    ...(url.searchParams.get("retry") === "1" ? { "sign-in-retry": true } : {}),
  };
}

/**
 * The OAuth `error` code the sign-in sent back instead of a code, such as
 * `access_denied` when the person cancels. Only a known code passes;
 * the free-text `error_description` is never read.
 */
export function readOAuthErrorCode(
  searchParams: URLSearchParams
): string | undefined {
  return oauthErrorCode(searchParams.get("error"));
}
