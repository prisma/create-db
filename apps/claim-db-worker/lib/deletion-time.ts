// The deletion time of an unclaimed database, as the claim page shows it.
// Pure functions of their arguments: no clock and no Intl, so the server and
// the browser always build the same text from the same values.

/**
 * The longest an unclaimed database lives: 72 hours, or 30 days once somebody
 * asked to keep it by email.
 */
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// What the create-db worker sends, such as `2026-10-30T12:48:58Z`.
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Epoch milliseconds of an ISO 8601 UTC time, or undefined for anything else. */
export function parseDeletionDate(value: unknown): number | undefined {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/** `2026-10-30 12:48 UTC`: cut to the minute, so it never promises more time. */
export function formatUtcMinute(time: number): string {
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * `2 h`, `1 h 59 min`, `45 min`: cut to the minute for the same reason. Above
 * 72 hours `29 days`, cut to the day.
 */
export function formatTimeLeft(ms: number): string {
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 1) {
    return "less than 1 min";
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (minutes > 72 * 60) {
    return `${Math.floor(hours / 24)} days`;
  }
  if (hours === 0) {
    return `${rest} min`;
  }
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

export type DeletionNotice = {
  /** For `<time dateTime>`. */
  dateTime: string;
  /** `2026-10-30 12:48 UTC` */
  utc: string;
  /** `2 h` or `29 days`, counted from `now`. */
  left: string;
};

/**
 * What to show for a database deleted at `deletionDate`, seen at `now`.
 * Undefined when either is missing or not a time, when the time has passed,
 * or when it is further away than a database can live: the page then says
 * nothing exact rather than something wrong.
 */
export function describeDeletion(
  deletionDate: string | undefined,
  now: number | undefined
): DeletionNotice | undefined {
  const time = parseDeletionDate(deletionDate);
  if (time === undefined || typeof now !== "number" || !Number.isFinite(now)) {
    return undefined;
  }
  const left = time - now;
  // A minute of slack for two clocks that disagree slightly.
  if (left <= 0 || left > MAX_LIFETIME_MS + MINUTE_MS) {
    return undefined;
  }
  return {
    dateTime: new Date(time).toISOString(),
    utc: formatUtcMinute(time),
    left: formatTimeLeft(left),
  };
}
