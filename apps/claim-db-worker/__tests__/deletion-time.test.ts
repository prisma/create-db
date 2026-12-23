// The deletion time on the claim page (DR-9407): text built without a clock
// or a locale, so the server and every browser print the same.
import { describe, it, expect } from "vitest";
import {
  describeDeletion,
  formatTimeLeft,
  formatUtcMinute,
  parseDeletionDate,
} from "@/lib/deletion-time";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DELETION_DATE = "2026-10-30T12:48:58Z";
const DELETE_AT = Date.UTC(2026, 9, 30, 12, 48, 58);

describe("parseDeletionDate", () => {
  it("reads an ISO 8601 UTC time, with or without milliseconds", () => {
    expect(parseDeletionDate(DELETION_DATE)).toBe(DELETE_AT);
    expect(parseDeletionDate("2026-10-30T12:48:58.123Z")).toBe(DELETE_AT + 123);
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a number", DELETE_AT],
    ["an empty string", ""],
    ["a word", "soon"],
    ["a date without a time", "2026-10-30"],
    ["a local time", "2026-10-30T12:48:58"],
    ["another zone", "2026-10-30T12:48:58+02:00"],
    ["a time that does not exist", "2026-13-45T99:99:99Z"],
    ["text around a time", ` ${DELETION_DATE}`],
  ])("refuses %s", (_, value) => {
    expect(parseDeletionDate(value)).toBeUndefined();
  });
});

describe("formatUtcMinute", () => {
  it("prints UTC, cut to the minute", () => {
    expect(formatUtcMinute(DELETE_AT)).toBe("2026-10-30 12:48 UTC");
    expect(formatUtcMinute(Date.UTC(2027, 0, 1, 0, 0, 59, 999))).toBe(
      "2027-01-01 00:00 UTC"
    );
    expect(formatUtcMinute(Date.UTC(2026, 11, 31, 23, 59, 0))).toBe(
      "2026-12-31 23:59 UTC"
    );
  });

  it("does not depend on the machine's time zone", () => {
    const zone = process.env.TZ;
    try {
      for (const tz of ["Asia/Tokyo", "America/Los_Angeles", "UTC"]) {
        process.env.TZ = tz;
        expect(formatUtcMinute(DELETE_AT)).toBe("2026-10-30 12:48 UTC");
      }
    } finally {
      if (zone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = zone;
      }
    }
  });
});

describe("formatTimeLeft", () => {
  it.each([
    [72 * HOUR, "72 h"],
    [72 * HOUR - 1, "71 h 59 min"],
    [24 * HOUR + 30 * MINUTE, "24 h 30 min"],
    [2 * HOUR, "2 h"],
    [2 * HOUR - 20 * 1000, "1 h 59 min"],
    [HOUR, "1 h"],
    [45 * MINUTE, "45 min"],
    [MINUTE, "1 min"],
    [MINUTE - 1, "less than 1 min"],
    [1, "less than 1 min"],
  ])("%d ms is %s: never more than is left", (ms, text) => {
    expect(formatTimeLeft(ms)).toBe(text);
  });
});

describe("describeDeletion", () => {
  it("gives the UTC time and the time left from the given clock", () => {
    expect(describeDeletion(DELETION_DATE, DELETE_AT - 2 * HOUR)).toEqual({
      dateTime: "2026-10-30T12:48:58.000Z",
      utc: "2026-10-30 12:48 UTC",
      left: "2 h",
    });
    expect(describeDeletion(DELETION_DATE, DELETE_AT - 72 * HOUR)?.left).toBe(
      "72 h"
    );
    expect(describeDeletion(DELETION_DATE, DELETE_AT - 1)?.left).toBe(
      "less than 1 min"
    );
  });

  it.each([
    ["there is no time", undefined, DELETE_AT - HOUR],
    ["the value is not a time", "soon", DELETE_AT - HOUR],
    ["there is no clock reading", DELETION_DATE, undefined],
    ["the clock reading is not a number", DELETION_DATE, Number.NaN],
    ["the time has come", DELETION_DATE, DELETE_AT],
    ["the time has passed", DELETION_DATE, DELETE_AT + HOUR],
    [
      "the time is further away than a database lives",
      DELETION_DATE,
      DELETE_AT - 73 * HOUR,
    ],
  ])("says nothing when %s", (_, deletionDate, now) => {
    expect(describeDeletion(deletionDate, now)).toBeUndefined();
  });
});
