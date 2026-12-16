/**
 * The claim funnel, one event per step, each keyed on `project-id` (DR-9991):
 *
 * 1. `create_db:claim_page_viewed_client`: the claim page, in a browser.
 * 2. `create_db:claim_button_clicked`: the claim button, in a browser.
 * 3. `create_db:claim_sign_in_started`: the worker sent the browser to sign in.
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
export type ClaimFailureStep =
  | "token-exchange"
  | "project-check"
  | "transfer"
  | "recovery-create"
  | "recovery-transfer";

// Prisma project ids, such as `proj_...` or a bare cuid.
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

// OAuth error codes are short snake_case words, such as `access_denied`.
const OAUTH_ERROR_PATTERN = /^[a-z_]{1,40}$/;

/**
 * The properties of `create_db:claim_sign_in_started`, read from the callback
 * URL the browser asked a sign-in URL for. `undefined` for any URL that is
 * not a claim callback with a project id.
 */
export function signInStartedProperties(
  redirectUri: unknown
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
  if (url.pathname !== "/api/auth/callback") {
    return undefined;
  }
  const projectID = url.searchParams.get("projectID");
  if (!projectID || !PROJECT_ID_PATTERN.test(projectID)) {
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
 * `access_denied` when the person cancels. Only a code-shaped value passes;
 * the free-text `error_description` is never read.
 */
export function readOAuthErrorCode(
  searchParams: URLSearchParams
): string | undefined {
  const error = searchParams.get("error");
  return error && OAUTH_ERROR_PATTERN.test(error) ? error : undefined;
}

// Query parameters that must never reach analytics: the sign-in code and
// state, and anything the sign-in server writes as free text.
const SECRET_PARAMS = ["code", "state", "error_description"];

/** The URL with the sign-in code, state and error text removed. */
export function scrubUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    for (const param of SECRET_PARAMS) {
      url.searchParams.delete(param);
    }
    return url.toString();
  } catch {
    return "";
  }
}
