/**
 * Everything the error page can say. The URL carries only a code, so add an
 * entry here for a new message.
 */
export const ERROR_MESSAGES = {
  "missing-state": {
    title: "Missing State Parameter",
    message: "Please try again.",
  },
  "missing-project": {
    title: "Missing Project ID",
    message:
      "Please ensure you are accessing this page with a valid project ID.",
  },
  "sign-in-failed": {
    title: "Authentication Failed",
    message: "Failed to authenticate with Prisma. Please try again.",
  },
  "project-not-found": {
    title: "Project Not Found",
    message:
      "The project you're trying to claim doesn't exist or you don't have access to it.",
  },
  "transfer-failed": {
    title: "Transfer Failed",
    message: "Failed to transfer the project. Please try again.",
  },
  "database-not-created": {
    title: "Database Not Created",
    message: "Failed to create a new database. Please try again.",
  },
  "database-not-opened": {
    title: "We couldn't open your database",
    message:
      "Please try the claim button again in a minute, or open the claim link that create-db printed.",
  },
  "claim-link-expired": {
    title: "This claim link has expired",
    message:
      "Unclaimed databases are deleted after a limited time. Run npx create-db to get a new one.",
  },
  "link-not-checked": {
    title: "We couldn't check this link",
    message:
      "Nothing was changed. Please open the claim link again in a minute.",
  },
  unexpected: {
    title: "Unexpected Error",
    message: "An unexpected error occurred. Please try again.",
  },
} as const satisfies Record<string, { title: string; message: string }>;

export type ErrorCode = keyof typeof ERROR_MESSAGES;

/** The text for a code from the URL. An unknown one gets the general text. */
export function errorText(code: string | null) {
  return code !== null && Object.hasOwn(ERROR_MESSAGES, code)
    ? ERROR_MESSAGES[code as ErrorCode]
    : ERROR_MESSAGES.unexpected;
}

/** The error page's path and query. */
export function errorPath(code: ErrorCode, requestId?: string): string {
  const params = new URLSearchParams({ code });
  if (requestId) {
    params.set("requestId", requestId);
  }
  return `/error?${params}`;
}
