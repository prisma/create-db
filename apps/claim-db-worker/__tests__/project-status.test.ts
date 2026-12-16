// A database's state before sign-in (DR-9408): the lookup and GET /api/status.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const limit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/env", () => ({
  getEnv: vi.fn(() => ({
    CLAIM_DB_RATE_LIMITER: { limit },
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

    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
      createdAt: "2026-12-16T14:39:52.756Z",
    });
    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.prisma.io/v1/projects/proj_a",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer integration-token",
        }),
      })
    );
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

  it("leaves out a createdAt that isn't a date", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { createdAt: "soon" } }),
    });
    await expect(readProjectStatus("proj_a")).resolves.toEqual({
      state: "unclaimed",
    });
  });
});

describe("GET /api/status", () => {
  it("answers the state with the project id and no caching", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });

    const response = await status("projectID=proj_a");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      projectId: "proj_a",
      state: "claimed_or_deleted",
    });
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
    expect(JSON.parse(body)).toEqual({ projectId: "proj_a", state: "unknown" });
  });

  it("refuses a missing or malformed project id without a lookup", async () => {
    expect((await status("")).status).toBe(400);
    expect((await status("projectID=a%2Fb")).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("is rate limited", async () => {
    limit.mockResolvedValue({ success: false });
    const response = await status("projectID=proj_a");
    expect(response.status).toBe(429);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
