/**
 * The fixed words of a claim request. Kept apart from the rest, because the
 * browser's analytics code reads them too.
 */

/**
 * How a request ended. The create-db worker's `CLAIM_RESULTS` is the same
 * list; `gone` is a database that was claimed or deleted without a record, and
 * `uncertain` one that may still move after an attempt without an answer.
 */
export const APPROVAL_RESULTS = [
  "kept",
  "cancelled",
  "already_claimed",
  "deleted",
  "gone",
  "uncertain",
] as const;
export type ApprovalResult = (typeof APPROVAL_RESULTS)[number];

const CLIENTS = ["claude-code", "codex", "cursor", "other"] as const;
export type ApprovalClient = (typeof CLIENTS)[number];

/** Only a name on the list, so no text of the caller is stored or counted. */
export function parseApprovalClient(value: unknown): ApprovalClient {
  return CLIENTS.find((client) => client === value) ?? "other";
}
