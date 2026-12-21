// What the create and claim services send, such as `2026-10-30T12:48:58Z`.
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Epoch milliseconds of an ISO 8601 UTC time, or undefined for anything else. */
export function parseDeletionDate(value: unknown): number | undefined {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/**
 * `2026-10-30T12:48:58Z`: ISO 8601 UTC to the second, the one form the JSON,
 * the text output and the env file carry. Rounded up to a whole second, as
 * the create service does, so never before the lifetime is over.
 */
export function toDeletionDate(time: number): string {
  return new Date(Math.ceil(time / 1000) * 1000).toISOString().replace(".000Z", "Z");
}
