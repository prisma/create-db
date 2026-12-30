// DR-10023: what happens after a claim, for first-time and returning users.
// main already resumes on these paths; these tests pin that, so a later
// change can't add a second project or a setup step. The real redirect
// helpers are used, so the tests read the URL the browser is sent to.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { ProjectCheckError, TokenExchangeError } from "@/lib/auth-errors";

vi.mock("@/lib/env", () => ({
  getEnv: vi.fn(() => ({
    CLAIM_DB_RATE_LIMITER: {
      limit: vi.fn(() => Promise.resolve({ success: true })),
    },
    CLIENT_ID: "test-client-id",
    POSTHOG_API_KEY: "test-key",
    POSTHOG_PROXY_HOST: "https://proxyhog.prisma-data.net",
  })),
}));
vi.mock("@/lib/auth-utils", () => ({
  exchangeCodeForToken: vi.fn(),
  validateProject: vi.fn(),
}));
vi.mock("@/lib/project-transfer", () => ({ transferProject: vi.fn() }));
vi.mock("@/lib/create-database", () => ({ createTemporaryDatabase: vi.fn() }));
vi.mock("@/lib/freebuff", () => ({
  reportFreebuffClaim: vi.fn(),
  linkFreebuffWorkspace: vi.fn(),
}));

const recordClaim = vi.hoisted(() => vi.fn());
vi.mock("@/lib/claim-record", () => ({ recordClaim }));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const { GET } = await import("../app/api/auth/callback/route");
const { exchangeCodeForToken, validateProject } = await import("@/lib/auth-utils");
const { transferProject } = await import("@/lib/project-transfer");
const { createTemporaryDatabase } = await import("@/lib/create-database");

const PROJECT_GONE = new ProjectCheckError(404, '{"error":"not found"}');

const STATE = "0123456789abcdef0123456789abcdef";

function callback(query: string) {
  return new NextRequest(
    `https://create-db.prisma.io/api/auth/callback?code=c&state=${STATE}&${query}`,
    { headers: { cookie: `__Host-claim-state=${STATE}` } }
  );
}

async function landsOn(query: string) {
  const response = await GET(callback(query));
  return new URL(response.headers.get("location")!);
}

/** The Management API, as seen with the user's token. */
function accountHas(projects: Record<string, { ws: string; db: string }>) {
  mockFetch.mockImplementation(async (url: string) => {
    const u = String(url);
    if (u.includes("proxyhog")) return { ok: true, json: async () => ({}) };
    for (const [id, p] of Object.entries(projects)) {
      if (u.endsWith(`/projects/${id}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { workspace: { id: `wksp_${p.ws}`, name: `Team ${p.ws}` } } }),
        };
      }
      if (u.endsWith(`/projects/${id}/databases`)) {
        return { ok: true, json: async () => ({ data: [{ id: `db_${p.db}` }] }) };
      }
    }
    // Not in the workspace this sign-in authorised.
    return { ok: false, status: 404, json: async () => ({}) };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(exchangeCodeForToken).mockResolvedValue({
    access_token: "user-token",
  } as never);
});

describe("after a claim", () => {
  it("records no claim when the transfer fails", async () => {
    vi.mocked(validateProject).mockResolvedValue(undefined);
    vi.mocked(transferProject).mockResolvedValue({
      success: false,
      status: 500,
      error: "no",
      transferResponse: null,
    });
    accountHas({});

    expect((await landsOn("projectID=proj_a")).pathname).toBe("/error");
    expect(recordClaim).not.toHaveBeenCalled();
  });

  it("a first claim lands on the success page with the database's Console ids, and creates nothing", async () => {
    vi.mocked(validateProject).mockResolvedValue(undefined);
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    accountHas({ proj_a: { ws: "ws1", db: "db1" } });

    const response = await GET(callback("projectID=proj_a"));
    const url = new URL(response.headers.get("location")!);
    const cookies = response.headers.getSetCookie();
    for (const cookie of cookies) {
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("Path=/success");
      expect(cookie).toContain("Max-Age=300");
    }
    // The workspace name goes in a cookie only, never in the URL.
    expect(
      cookies.map((cookie) => decodeURIComponent(cookie.split(";")[0]!))
    ).toEqual([
      "claim-result=" + url.searchParams.toString(),
      "claim-workspace=Team ws1",
    ]);

    expect(url.pathname).toBe("/success");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      projectID: "a",
      workspaceId: "ws1",
      databaseId: "db1",
    });
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
    expect(recordClaim.mock.calls).toEqual([["proj_a"]]);
  });

  it("reopening the claim link after the claim lands on the same database, with no second transfer or project", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    accountHas({ proj_a: { ws: "ws1", db: "db1" } });

    const response = await GET(callback("projectID=proj_a"));
    const url = new URL(response.headers.get("location")!);

    expect(url.pathname).toBe("/success");
    expect(url.searchParams.get("workspaceId")).toBe("ws1");
    expect(response.headers.getSetCookie()[1]).toContain(
      "claim-workspace=Team%20ws1;"
    );
    expect(url.searchParams.has("recovered")).toBe(false);
    // The database is in this account, so an earlier claim is certain.
    expect(recordClaim.mock.calls).toEqual([["proj_a"]]);
    expect(transferProject).not.toHaveBeenCalled();
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
  });

  it("a claim whose workspace can't be read clears the name an earlier claim left", async () => {
    vi.mocked(validateProject).mockResolvedValue(undefined);
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    accountHas({});

    const response = await GET(callback("projectID=proj_a"));

    expect(new URL(response.headers.get("location")!).pathname).toBe("/success");
    expect(response.headers.getSetCookie()[1]).toMatch(/^claim-workspace=;/);
  });

  it("a refreshed callback (code already used) signs in again once, without a transfer or a new project", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(
      new TokenExchangeError(400, '{"error":"invalid_grant"}')
    );

    const url = await landsOn("projectID=proj_a");

    expect(url.origin).toBe("https://auth.prisma.io");
    expect(url.searchParams.get("redirect_uri")).toContain("retry=1");
    expect(validateProject).not.toHaveBeenCalled();
    expect(transferProject).not.toHaveBeenCalled();
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
  });

  it("a second refresh after the retry shows an error, not a third sign-in", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(
      new TokenExchangeError(400, '{"error":"invalid_grant"}')
    );

    const url = await landsOn("projectID=proj_a&retry=1");

    expect(url.pathname).toBe("/error");
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
  });

  it("several workspaces: a database claimed into a workspace this sign-in didn't pick gets the expired page and creates nothing by itself", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    accountHas({});

    const url = await landsOn("projectID=proj_a&region=eu-central-1");

    // Claimed elsewhere or deleted: not certain, so nothing is recorded.
    expect(recordClaim).not.toHaveBeenCalled();
    // The token covers one workspace, so the lookup can't see the other one.
    // A replacement is only made after the person clicks on /expired.
    expect(url.pathname).toBe("/expired");
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
  });

  it("a recovered claim is marked, so the success page doesn't promise the old connection string", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    vi.mocked(createTemporaryDatabase).mockResolvedValue({
      response: {},
      projectId: "proj_new",
      region: "eu-central-1",
      name: "n",
    });
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    accountHas({ proj_new: { ws: "ws1", db: "db2" } });

    const url = await landsOn("projectID=proj_old&region=eu-central-1&recover=1");

    expect(url.pathname).toBe("/success");
    expect(url.searchParams.get("recovered")).toBe("1");
    expect(url.searchParams.get("projectID")).toBe("new");
    expect(createTemporaryDatabase).toHaveBeenCalledTimes(1);
    expect(recordClaim.mock.calls).toEqual([["proj_new"]]);
  });

  it("refreshing the recovery callback makes no second database", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    accountHas({ proj_new: { ws: "ws1", db: "db2" } });

    // Hop 1: the reused code is rejected; one more sign-in, nothing created.
    vi.mocked(exchangeCodeForToken).mockRejectedValueOnce(
      new TokenExchangeError(400, '{"error":"invalid_grant"}')
    );
    const first = await landsOn("projectID=proj_old&region=eu-central-1&recover=1");
    expect(first.origin).toBe("https://auth.prisma.io");

    // Hop 2: back with retry=1. The expired page again, not a replacement.
    const second = await landsOn(
      "projectID=proj_old&region=eu-central-1&recover=1&retry=1"
    );
    expect(second.pathname).toBe("/expired");
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
  });
});
