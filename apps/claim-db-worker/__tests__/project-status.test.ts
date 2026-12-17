// A database's state before sign-in (DR-9408): the lookup and GET /api/status.
import { describe, it, expect, vi, beforeEach } from "vitest";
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
