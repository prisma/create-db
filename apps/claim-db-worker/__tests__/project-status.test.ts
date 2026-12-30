// A database's state before sign-in (DR-9408): the lookup and GET /api/status.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const limit = vi.hoisted(() => vi.fn());
const context = vi.hoisted(() => vi.fn());
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: context }));
vi.mock("@/lib/env", () => ({
  getEnv: vi.fn(() => ({
    INTEGRATION_TOKEN: "integration-token",
  })),
}));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const { readProjectStatus } = await import("@/lib/project-status");
const { GET } = await import("../app/api/status/route");

function status(query: string) {
  return GET(new NextRequest(`https://create-db.prisma.io/api/status?${query}`));
}

beforeEach(() => {
  vi.clearAllMocks();
  context.mockReturnValue({ env: { CLAIM_DB_RATE_LIMITER: { limit } } });
  mockFetch.mockReset();
  limit.mockResolvedValue({ success: true });
});

describe("readProjectStatus", () => {
  it("is unclaimed while create-db still has the project", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: { id: "proj_a", createdAt: "2026-12-16T14:39:52.756Z" },
      }),
    });

    // Only the state: nothing from the project's details is passed on.
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
    });
    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.prisma.io/v1/projects/proj_a",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer integration-token",
        }),
        // The claim page waits on this; it gives up instead of hanging.
        signal: expect.any(AbortSignal),
      })
    );
  });

  it("passes the page deadline to the upstream fetch", async () => {
    const { signal } = new AbortController();
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    await readProjectStatus("proj_a", signal);
    expect(mockFetch.mock.calls[0][1].signal).toBe(signal);
  });

  it("is claimed_or_deleted when the API no longer finds it", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "claimed_or_deleted",
    });
  });

  it("is unknown when the lookup fails another way", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({ state: "unknown" });

    mockFetch.mockRejectedValue(new Error("network"));
    await expect(readProjectStatus("proj_a")).resolves.toEqual({ state: "unknown" });
  });

  it("never sends a value that isn't a project id", async () => {
    await expect(readProjectStatus("../workspaces")).resolves.toEqual({
      state: "unknown",
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("is unknown, not a state, when the lookup times out", async () => {
    mockFetch.mockRejectedValue(
      Object.assign(new Error("timed out"), { name: "TimeoutError" })
    );
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unknown",
    });
  });
});

// DR-9407: the time an unclaimed database is deleted, from the create-db
// worker that scheduled the deletion.
describe("deletion time of an unclaimed database", () => {
  const getDeletionDate = vi.fn();
  const DELETION_DATE = "2026-10-30T12:48:58Z";

  beforeEach(() => {
    getDeletionDate.mockReset();
    getDeletionDate.mockResolvedValue(DELETION_DATE);
    context.mockReturnValue({
      env: {
        CLAIM_DB_RATE_LIMITER: { limit },
        CREATE_DB_WORKER: { getDeletionDate },
      },
    });
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
  });

  it("comes from the create-db worker, as it sent it", async () => {
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
      deletionDate: DELETION_DATE,
    });
    expect(getDeletionDate).toHaveBeenCalledTimes(1);
    expect(getDeletionDate).toHaveBeenCalledWith("proj_a");
  });

  it("is asked for while the state is still being looked up", async () => {
    let answer: (response: unknown) => void = () => {};
    mockFetch.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      })
    );

    const status = readProjectStatus("proj_a");
    await Promise.resolve();
    expect(getDeletionDate).toHaveBeenCalledTimes(1);

    answer({ ok: true, status: 200 });
    await expect(status).resolves.toEqual({
      state: "unclaimed",
      deletionDate: DELETION_DATE,
    });
  });

  it.each([
    ["has no record", () => Promise.resolve(null)],
    ["answers with a word", () => Promise.resolve("soon")],
    ["answers with a number", () => Promise.resolve(1793364538000)],
    ["answers with a local time", () => Promise.resolve("2026-10-30T12:48:58")],
    ["answers with a time that does not exist", () => Promise.resolve("2026-13-45T99:99:99Z")],
    ["fails", () => Promise.reject(new Error("worker down"))],
    ["throws", () => {
      throw new Error("no such method");
    }],
  ])("is left out when the create-db worker %s", async (_, answer) => {
    getDeletionDate.mockImplementation(answer);
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
    });
  });

  it("is left out when the create-db worker is older or not bound", async () => {
    context.mockReturnValue({ env: { CREATE_DB_WORKER: {} } });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
    });

    context.mockReturnValue({ env: {} });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
    });

    context.mockImplementation(() => {
      throw new Error("no request context");
    });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
    });
  });

  it("waits for a time that takes longer than 250 ms", async () => {
    vi.useFakeTimers();
    try {
      getDeletionDate.mockReturnValue(
        new Promise((resolve) => setTimeout(() => resolve(DELETION_DATE), 900))
      );
      const result = readProjectStatus("proj_a");
      await vi.advanceTimersByTimeAsync(900);
      await expect(result).resolves.toEqual({
        state: "unclaimed",
        deletionDate: DELETION_DATE,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for a slow answer after 1 s, and keeps the state", async () => {
    vi.useFakeTimers();
    try {
      getDeletionDate.mockReturnValue(new Promise(() => {}));
      let settled: unknown;
      const status = readProjectStatus("proj_a").then((value) => {
        settled = value;
        return value;
      });

      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await expect(status).resolves.toEqual({ state: "unclaimed" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["the time its caller has left, when that is less", 180, 180],
    ["1 s at most", 5000, 1000],
    ["no time at all when its caller has none left", -20, 0],
  ])("waits for a slow answer for %s", async (_, timeLeft, waited) => {
    vi.useFakeTimers();
    try {
      getDeletionDate.mockReturnValue(new Promise(() => {}));
      let settled: unknown;
      const status = readProjectStatus("proj_a", undefined, timeLeft).then(
        (value) => {
          settled = value;
          return value;
        }
      );

      if (waited > 0) {
        await vi.advanceTimersByTimeAsync(waited - 1);
        expect(settled).toBeUndefined();
      }
      await vi.advanceTimersByTimeAsync(1);
      await expect(status).resolves.toEqual({ state: "unclaimed" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is never reported, or waited for, when the database is not unclaimed", async () => {
    // The record outlives a claim until the deletion time; the state decides.
    mockFetch.mockResolvedValue({ ok: false, status: 404 });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "claimed_or_deleted",
    });

    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unknown",
    });

    getDeletionDate.mockReturnValue(new Promise(() => {}));
    mockFetch.mockResolvedValue({ ok: false, status: 404 });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "claimed_or_deleted",
    });
  });

  it("is not asked for a value that isn't a project id", async () => {
    await readProjectStatus("../workspaces");
    expect(getDeletionDate).not.toHaveBeenCalled();
  });

  it("is part of GET /api/status for an unclaimed database only", async () => {
    const unclaimed = await status("projectID=proj_a");
    expect(unclaimed.status).toBe(200);
    expect(unclaimed.headers.get("cache-control")).toBe("no-store");
    await expect(unclaimed.json()).resolves.toEqual({
      state: "unclaimed",
      deletionDate: DELETION_DATE,
    });

    mockFetch.mockResolvedValue({ ok: false, status: 404 });
    const gone = (await (await status("projectID=proj_a")).json()) as Record<
      string,
      unknown
    >;
    expect(Object.keys(gone)).toEqual(["state"]);

    getDeletionDate.mockResolvedValue(null);
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    const older = (await (await status("projectID=proj_a")).json()) as Record<
      string,
      unknown
    >;
    expect(older).toEqual({ state: "unclaimed" });
    expect(Object.keys(older)).toEqual(["state"]);
  });
});

// A database that somebody asked to keep by email lives longer than its public
// claim link.
describe("end of the claim link of an unclaimed database", () => {
  const getDeletionDate = vi.fn();
  const getClaimLinkEnd = vi.fn();
  const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
  const DELETION_DATE = "2027-01-28T09:00:00Z";
  const AHEAD = "2026-12-29T12:00:01Z";
  const PASSED = "2026-12-29T12:00:00Z";
  // 72 hours from now, and a minute for two clocks that disagree slightly.
  const LATEST_FIRST = "2027-01-01T12:01:00Z";
  const LATER = "2027-01-01T12:01:01Z";

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    getDeletionDate.mockReset().mockResolvedValue(DELETION_DATE);
    getClaimLinkEnd.mockReset().mockResolvedValue(AHEAD);
    context.mockReturnValue({
      env: {
        CLAIM_DB_RATE_LIMITER: { limit },
        CREATE_DB_WORKER: { getDeletionDate, getClaimLinkEnd },
      },
    });
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
  });

  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it.each([
    ["ahead", AHEAD, { claimLinkEndsAt: AHEAD }],
    ["reached", PASSED, { claimLinkEndsAt: PASSED, claimLinkEnded: true }],
  ])("comes as the create-db worker sent it, with whether it has passed: %s", async (_, endsAt, fields) => {
    const unclaimed = { state: "unclaimed", deletionDate: DELETION_DATE };
    getClaimLinkEnd.mockResolvedValue(endsAt);
    await expect(readProjectStatus("proj_a")).resolves.toEqual({ ...unclaimed, ...fields });
    expect(getClaimLinkEnd).toHaveBeenCalledExactlyOnceWith("proj_a");

    const response = await status("projectID=proj_a");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    // `state` keeps the value released CLIs know.
    await expect(response.json()).resolves.toEqual({ ...unclaimed, ...fields });
  });

  it("does not need a deletion time", async () => {
    getDeletionDate.mockResolvedValue(null);
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
      claimLinkEndsAt: AHEAD,
    });
  });

  // More time than a new database gets means that the link ends sooner. The
  // deletion time alone would then promise a link that works until that time.
  it.each<[string, unknown]>([
    ["has none", async () => null],
    ["fails", () => Promise.reject(new Error("worker down"))],
    ["answers with a word", async () => "soon"],
    ["is older than this field", undefined],
  ])("is left out when the create-db worker %s, and so is a deletion time it would belong to", async (_, answer) => {
    context.mockReturnValue({
      env: {
        CLAIM_DB_RATE_LIMITER: { limit },
        CREATE_DB_WORKER: { getDeletionDate, getClaimLinkEnd: answer },
      },
    });
    for (const [deletionDate, expected] of [
      [LATEST_FIRST, { state: "unclaimed", deletionDate: LATEST_FIRST }],
      [LATER, { state: "unclaimed" }],
      [DELETION_DATE, { state: "unclaimed" }],
    ] as const) {
      getDeletionDate.mockResolvedValue(deletionDate);
      await expect(readProjectStatus("proj_a")).resolves.toEqual(expected);
      const response = await status("projectID=proj_a");
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(expected);
    }
  });

  it.each([
    ["1 s", undefined, 1000],
    ["the time its caller has left, when that is less", 180, 180],
  ])("costs a slow lookup the end of the link and nothing else, after %s", async (_, timeLeft, waited) => {
    getDeletionDate.mockResolvedValue(LATEST_FIRST);
    getClaimLinkEnd.mockReturnValue(new Promise(() => {}));
    let settled: unknown;
    const lookup = readProjectStatus("proj_a", undefined, timeLeft).then((value) => (settled = value));

    // Both are asked for at once, so they share the time.
    await vi.advanceTimersByTimeAsync(waited - 1);
    expect(getClaimLinkEnd).toHaveBeenCalledTimes(1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(lookup).resolves.toEqual({ state: "unclaimed", deletionDate: LATEST_FIRST });
  });

  it("is never reported for a database that is claimed, deleted or in an unknown state", async () => {
    getClaimLinkEnd.mockResolvedValue(PASSED);
    for (const [code, state] of [[404, "claimed_or_deleted"], [500, "unknown"]] as const) {
      mockFetch.mockResolvedValue({ ok: false, status: code });
      await expect(readProjectStatus("proj_a")).resolves.toEqual({ state });
    }
  });
});

// What happened to a database that create-db no longer has.
describe("outcome of a claimed or deleted database", () => {
  const getProjectOutcome = vi.fn();

  beforeEach(() => {
    getProjectOutcome.mockReset();
    context.mockReturnValue({
      env: {
        CLAIM_DB_RATE_LIMITER: { limit },
        CREATE_DB_WORKER: { getProjectOutcome },
      },
    });
    mockFetch.mockResolvedValue({ ok: false, status: 404 });
  });

  it.each(["claimed", "deleted"])("is %s when the create-db worker says so", async (outcome) => {
    getProjectOutcome.mockResolvedValue(outcome);
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "claimed_or_deleted",
      outcome,
    });
    expect(getProjectOutcome).toHaveBeenCalledWith("proj_a");

    const response = await status("projectID=proj_a");
    expect(response.status).toBe(200);
    // `state` keeps the value released CLIs know.
    await expect(response.json()).resolves.toEqual({
      state: "claimed_or_deleted",
      outcome,
    });
  });

  it.each([
    ["has no record", () => Promise.resolve(null)],
    ["answers with another word", () => Promise.resolve("moved")],
    ["fails", () => Promise.reject(new Error("worker down"))],
  ])("is left out when the create-db worker %s", async (_, answer) => {
    getProjectOutcome.mockImplementation(answer);
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "claimed_or_deleted",
    });
  });

  it("is never reported for a database that is still unclaimed, or in an unknown state", async () => {
    getProjectOutcome.mockResolvedValue("claimed");
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({ state: "unclaimed" });
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({ state: "unknown" });
  });

  it("tells the caller that the database is gone before it waits for the answer", async () => {
    const onGone = vi.fn();
    let answer: (outcome: string) => void = () => {};
    getProjectOutcome.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const result = readProjectStatus("proj_a", undefined, undefined, onGone);
    await vi.waitFor(() => expect(onGone).toHaveBeenCalledTimes(1));
    answer("deleted");
    await expect(result).resolves.toEqual({ state: "claimed_or_deleted", outcome: "deleted" });

    onGone.mockClear();
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    await readProjectStatus("proj_a", undefined, undefined, onGone);
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    await readProjectStatus("proj_a", undefined, undefined, onGone);
    expect(onGone).not.toHaveBeenCalled();
  });

  it("waits for an answer that takes longer than 250 ms", async () => {
    vi.useFakeTimers();
    try {
      getProjectOutcome.mockReturnValue(
        new Promise((resolve) => setTimeout(() => resolve("claimed"), 900))
      );
      const result = readProjectStatus("proj_a");
      await vi.advanceTimersByTimeAsync(900);
      await expect(result).resolves.toEqual({
        state: "claimed_or_deleted",
        outcome: "claimed",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // The caller's limit is there so that no claim waits, and here nothing can be
  // claimed any more.
  it.each([
    ["no limit", undefined],
    ["a shorter limit for the deletion time", 300],
    ["no time left for the deletion time", -5],
  ])("stops waiting for a slow answer after 1 s, and keeps the state: %s", async (_, timeLeft) => {
    vi.useFakeTimers();
    try {
      getProjectOutcome.mockReturnValue(new Promise(() => {}));
      const settled = vi.fn();
      const result = readProjectStatus("proj_a", undefined, timeLeft);
      void result.then(settled);
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith({ state: "claimed_or_deleted" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("GET /api/status", () => {
  it("answers a bare 404 as claimed_or_deleted, never as one of the two, with only the state and no caching", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });

    const response = await status("projectID=proj_a");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({ state: "claimed_or_deleted" });
    expect(Object.keys(body)).toEqual(["state"]);
  });

  it("answers an unclaimed database with only its state", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: { id: "proj_a", workspace: { id: "wksp_1" }, name: "n" },
      }),
    });

    const response = await status("projectID=proj_a");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ state: "unclaimed" });
  });

  it("never passes on the API's response text", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: "internal detail" }),
      text: async () => "internal detail",
    });

    const response = await status("projectID=proj_a");

    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).not.toContain("internal detail");
    expect(JSON.parse(body)).toEqual({ state: "unknown" });
  });

  it("refuses a missing or malformed project id without a lookup", async () => {
    expect((await status("")).status).toBe(400);
    expect((await status("projectID=a%2Fb")).status).toBe(400);
    expect((await status("projectID=..%2Fregions%2Fpostgres")).status).toBe(400);
    expect((await status("projectID=")).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("skips upstream when the Worker binding is missing or fails", async () => {
    context.mockReturnValueOnce({ env: {} });
    limit.mockRejectedValueOnce(new Error("unavailable"));
    for (let i = 0; i < 2; i++) {
      const response = await status("projectID=proj_a");
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ state: "unknown" });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("is rate limited", async () => {
    limit.mockResolvedValue({ success: false });
    const response = await status("projectID=proj_a");
    expect(response.status).toBe(429);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
