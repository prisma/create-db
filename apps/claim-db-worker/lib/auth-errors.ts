/** The token exchange after sign-in failed. */
export class TokenExchangeError extends Error {
  readonly status: number;
  /** The OAuth `error` code from the response body, such as `invalid_grant`. */
  readonly oauthError?: string;

  constructor(status: number, responseText: string) {
    super(
      `Token exchange failed - Status: ${status}, Response: ${responseText}`
    );
    this.name = "TokenExchangeError";
    this.status = status;
    this.oauthError = readOAuthError(responseText);
  }
}

/** The claim worker's check of the project to claim failed. */
export class ProjectCheckError extends Error {
  readonly status: number;

  constructor(status: number, responseText: string) {
    super(
      `Project check failed - Status: ${status}, Response: ${responseText}`
    );
    this.name = "ProjectCheckError";
    this.status = status;
  }
}

function readOAuthError(responseText: string): string | undefined {
  try {
    const body = JSON.parse(responseText) as { error?: unknown };
    if (typeof body.error === "string") {
      return body.error;
    }
  } catch {
    // Not JSON: fall through to the text.
  }
  return responseText.includes("invalid_grant") ? "invalid_grant" : undefined;
}

/**
 * The sign-in code was rejected: already used, expired, or issued for another
 * request. A new sign-in gets a new code.
 */
export function isInvalidGrant(error: unknown): boolean {
  return (
    error instanceof TokenExchangeError && error.oauthError === "invalid_grant"
  );
}

/** The project no longer exists: an unclaimed database past its lifetime. */
export function isProjectGone(error: unknown): boolean {
  return error instanceof ProjectCheckError && error.status === 404;
}
