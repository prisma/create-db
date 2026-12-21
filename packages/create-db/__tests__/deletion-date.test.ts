import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabaseCore } from "../src/core/database.js";
import { lookupProjectStatus } from "../src/core/status.js";
import { parseDeletionDate, toDeletionDate } from "../src/utils/deletion-time.js";

// DR-9407: one clock. The deletion time is the create service's own, and this
// machine's clock is only the fallback for a service that sends none. No test
// here reaches a service: fetch is replaced and the clock is fixed.

const NOW = "2026-10-27T12:48:57.400Z";
const HOUR = 60 * 60 * 1000;
const NOT_A_TIME = [
  "soon",
  "",
  123,
  null,
  true,
  {},
  "2026-10-30",
  "2026-10-30T12:48:58",
  "2026-10-30T12:48:58+09:00",
  "2026-10-30 12:48:58Z",
  "2026-13-45T99:99:99Z",
  " 2026-10-30T12:48:58Z",
];

describe("parseDeletionDate", () => {
  it("reads an ISO 8601 UTC time, with or without a fraction", () => {
    expect(parseDeletionDate("2026-10-30T12:48:58Z")).toBe(Date.UTC(2026, 9, 30, 12, 48, 58));
    expect(parseDeletionDate("2026-10-30T12:48:58.250Z")).toBe(
      Date.UTC(2026, 9, 30, 12, 48, 58, 250)
    );
  });

  it.each([...NOT_A_TIME, undefined])("refuses %j", (value) => {
    expect(parseDeletionDate(value)).toBeUndefined();
  });
});

describe("toDeletionDate", () => {
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it.each(["UTC", "Asia/Tokyo", "America/Los_Angeles"])(
    "is ISO 8601 UTC to the second in %s",
    (zone) => {
      process.env.TZ = zone;
      expect(toDeletionDate(Date.UTC(2026, 9, 30, 12, 48, 58))).toBe("2026-10-30T12:48:58Z");
      expect(toDeletionDate(Date.UTC(2026, 0, 1, 0, 0, 5))).toBe("2026-01-01T00:00:05Z");
    }
  );

  it("rounds up to a whole second", () => {
    expect(toDeletionDate(Date.UTC(2026, 9, 30, 12, 48, 57, 1))).toBe("2026-10-30T12:48:58Z");
    expect(toDeletionDate(Date.UTC(2026, 9, 30, 12, 48, 57, 999))).toBe("2026-10-30T12:48:58Z");
  });
});

function mockCreateService(extra: Record<string, unknown> = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/analytics")) {
      return new Response(null, { status: 202 });
    }
    return new Response(
      JSON.stringify({
        data: {
          id: "proj_1",
          database: {
            name: "db",
            region: { id: "us-east-1" },
            connections: [
              { endpoints: { direct: { connectionString: "postgres://example" } } },
            ],
          },
        },
        ...extra,
      }),
      { status: 201 }
    );
  });
}

const create = (ttlMs?: number, source: "cli" | "programmatic" = "cli") =>
  createDatabaseCore(
    "us-east-1",
    "https://create.example.test",
    "https://claim.example.test",
    undefined,
    undefined,
    source,
    ttlMs
  );

describe("createDatabaseCore deletionDate", () => {
  beforeEach(() => {
    // Only the clock is fixed; the analytics timer stays real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["cli", "programmatic"] as const)(
    "is the create service's own time (%s)",
    async (source) => {
      mockCreateService({ deletionDate: "2026-10-30T12:48:56Z" });
      const result = await create(undefined, source);
      expect(result).toMatchObject({ success: true, deletionDate: "2026-10-30T12:48:56Z" });
    }
  );

  it("keeps the service's time when this machine's clock is wrong", async () => {
    vi.setSystemTime(new Date("2001-01-01T00:00:00Z"));
    mockCreateService({ deletionDate: "2026-10-27T14:48:56Z" });
    const result = await create(2 * HOUR);
    expect(result).toMatchObject({ success: true, deletionDate: "2026-10-27T14:48:56Z" });
  });

  it("stays within a second of a service time that has a fraction", async () => {
    const scheduled = "2026-10-30T12:48:56.250Z";
    mockCreateService({ deletionDate: scheduled });
    const result = await create();
    expect(result).toMatchObject({ success: true, deletionDate: "2026-10-30T12:48:57Z" });
    if (!result.success) return;
    const difference = Date.parse(result.deletionDate) - Date.parse(scheduled);
    expect(difference).toBeGreaterThanOrEqual(0);
    expect(difference).toBeLessThan(1000);
  });

  it.each([
    [undefined, "2026-10-30T12:48:58Z"],
    [2 * HOUR, "2026-10-27T14:48:58Z"],
    [30 * 60 * 1000, "2026-10-27T13:18:58Z"],
  ])(
    "falls back to this machine's clock plus the lifetime when the service sends none (%s)",
    async (ttlMs, expected) => {
      mockCreateService();
      const result = await create(ttlMs);
      expect(result).toMatchObject({ success: true, deletionDate: expected });
    }
  );

  it.each(NOT_A_TIME)("falls back when the service sends %j", async (deletionDate) => {
    mockCreateService({ deletionDate });
    const result = await create();
    expect(result).toMatchObject({ success: true, deletionDate: "2026-10-30T12:48:58Z" });
  });
});

describe("lookupProjectStatus deletionDate", () => {
  const lookup = (body: unknown) =>
    lookupProjectStatus("https://claim.example.test", "proj_1", async () =>
      Response.json(body)
    );

  it("keeps the claim service's time for an unclaimed database", async () => {
    await expect(
      lookup({ state: "unclaimed", deletionDate: "2026-10-30T12:48:58Z" })
    ).resolves.toEqual({
      success: true,
      status: { projectId: "proj_1", state: "unclaimed", deletionDate: "2026-10-30T12:48:58Z" },
    });
  });

  it("has no time when the service sends none", async () => {
    await expect(lookup({ state: "unclaimed" })).resolves.toEqual({
      success: true,
      status: { projectId: "proj_1", state: "unclaimed" },
    });
  });

  it.each(NOT_A_TIME)("keeps the state and drops %j", async (deletionDate) => {
    await expect(lookup({ state: "unclaimed", deletionDate })).resolves.toEqual({
      success: true,
      status: { projectId: "proj_1", state: "unclaimed" },
    });
  });

  it("never reports a time for a claimed or deleted database", async () => {
    await expect(
      lookup({ state: "claimed_or_deleted", deletionDate: "2026-10-30T12:48:58Z" })
    ).resolves.toEqual({
      success: true,
      status: { projectId: "proj_1", state: "claimed_or_deleted" },
    });
  });
});
