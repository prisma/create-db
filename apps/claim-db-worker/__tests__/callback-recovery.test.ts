// The sign-in callback's recovery paths: an expired database, and a sign-in
// code that the token exchange rejects.
import { drainWorkerTasks } from "./worker-tasks";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "../app/api/auth/callback/route";
import { ProjectCheckError, TokenExchangeError } from "@/lib/auth-errors";

afterEach(async () => {
  await drainWorkerTasks();
});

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

vi.mock("@/lib/response-utils", () => ({
  redirectToClaim: vi.fn(() => new Response(null, { status: 302 })),
  redirectToError: vi.fn(() => new Response(null, { status: 302 })),
  redirectToSuccess: vi.fn(() => new Response(null, { status: 302 })),
  redirectToExpired: vi.fn(() => new Response(null, { status: 302 })),
  getBaseUrl: vi.fn(() => "http://localhost:3000"),
}));

vi.mock("@/lib/project-transfer", () => ({
  transferProject: vi.fn(),
}));

vi.mock("@/lib/create-database", () => ({
  createTemporaryDatabase: vi.fn(),
}));

vi.mock("@/lib/freebuff", () => ({
  reportFreebuffClaim: vi.fn(),
  linkFreebuffWorkspace: vi.fn(),
}));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const { exchangeCodeForToken, validateProject } =
  await import("@/lib/auth-utils");
const { redirectToError, redirectToSuccess, redirectToExpired } =
  await import("@/lib/response-utils");
const { transferProject } = await import("@/lib/project-transfer");
const { createTemporaryDatabase } = await import("@/lib/create-database");

const PROJECT_GONE = new ProjectCheckError(404, '{"error":"not found"}');
const INVALID_GRANT = new TokenExchangeError(
  400,
  '{"error":"invalid_grant","error_description":"code already used"}'
);

/** The PostHog events this request sent, by name, with their properties. */
function sentEvents(): Array<{
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
}> {
  return mockFetch.mock.calls
    .filter(([url]) => String(url).includes("proxyhog"))
    .map(([, init]) => JSON.parse((init as { body: string }).body));
}

const STATE = "0123456789abcdef0123456789abcdef";

function callback(query: string) {
  return new NextRequest(
    `http://localhost:3000/api/auth/callback?code=test-code&state=${STATE}&${query}`,
    { headers: { cookie: `claim-state=${STATE}` } }
  );
}

/** API answers for the user's token: not in their account, then PostHog. */
function projectNotInAccount() {
  mockFetch.mockImplementation(async (url: string) => {
    if (String(url).includes("proxyhog")) {
      return { ok: true, json: async () => ({}) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockReset();
  vi.mocked(exchangeCodeForToken).mockResolvedValue({
    access_token: "user-token",
  });
});

describe("expired database", () => {
  it("shows the expired page instead of an error, and still reports the failed claim", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    projectNotInAccount();

    const request = callback("projectID=proj_old&region=eu-central-1");
    await GET(request);

    expect(redirectToExpired).toHaveBeenCalledWith(
      request,
      "proj_old",
      "eu-central-1"
    );
    expect(redirectToError).not.toHaveBeenCalled();
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
    expect(transferProject).not.toHaveBeenCalled();

    await drainWorkerTasks();
    const events = sentEvents();
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_failed",
    ]);
    expect(events[1]!.properties["project-id"]).toBe("proj_old");
    expect(events[1]!.properties["already-claimed"]).toBe(false);
  });

  it("shows the success page when the project is already in the user's account", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    mockFetch.mockImplementation(async (url: string) => {
      if (String(url).endsWith("/projects/proj_old")) {
        return {
          ok: true,
          json: async () => ({ data: { workspace: { id: "wksp_ws1", name: "Acme" } } }),
        };
      }
      if (String(url).endsWith("/projects/proj_old/databases")) {
        return { ok: true, json: async () => ({ data: [{ id: "db_db1" }] }) };
      }
      return { ok: true, json: async () => ({}) };
    });

    const request = callback("projectID=proj_old");
    await GET(request);

    expect(redirectToSuccess).toHaveBeenCalledWith(
      request,
      "old",
      "ws1",
      "db1",
      { workspaceName: "Acme" }
    );
    await drainWorkerTasks();
    expect(sentEvents().map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_failed",
      "create_db:claim_already_owned",
    ]);
    expect(redirectToExpired).not.toHaveBeenCalled();
  });

  it("keeps the error page for a project check that fails another way", async () => {
    vi.mocked(validateProject).mockRejectedValue(
      new ProjectCheckError(500, "boom")
    );
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    const request = callback("projectID=proj_old");
    await GET(request);

    expect(redirectToError).toHaveBeenCalledWith(
      request,
      "Project Not Found",
      expect.any(String),
      expect.stringContaining("Status: 500")
    );
    expect(redirectToExpired).not.toHaveBeenCalled();
  });

  it("creates a new database in the same region and claims it", async () => {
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
    mockFetch.mockImplementation(async (url: string) => {
      if (String(url).endsWith("/projects/proj_new")) {
        return {
          ok: true,
          json: async () => ({ data: { workspace: { id: "wksp_ws1", name: "Acme" } } }),
        };
      }
      if (String(url).endsWith("/projects/proj_new/databases")) {
        return { ok: true, json: async () => ({ data: [{ id: "db_db2" }] }) };
      }
      if (String(url).includes("proxyhog")) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const request = callback(
      "projectID=proj_old&region=eu-central-1&recover=1"
    );
    await GET(request);

    // Sign-in sent this exact redirect URI; the exchange must repeat it.
    expect(exchangeCodeForToken).toHaveBeenCalledWith(
      "test-code",
      "http://localhost:3000/api/auth/callback?projectID=proj_old&region=eu-central-1&recover=1"
    );
    expect(createTemporaryDatabase).toHaveBeenCalledWith({
      region: "eu-central-1",
      utmSource: "claim_expired_recovery",
    });
    expect(transferProject).toHaveBeenCalledWith("proj_new", "user-token");
    expect(redirectToSuccess).toHaveBeenCalledWith(
      request,
      "new",
      "ws1",
      "db2",
      { recovered: true, workspaceName: "Acme" }
    );

    await drainWorkerTasks();
    const events = sentEvents();
    // The old project's expected 404 is not a second failed claim.
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_expired_recovered",
    ]);
    expect(events[0]!.properties).toEqual({
      $process_person_profile: false,
      "project-id": "proj_old",
      "claim-message-variant": "final",
      "has-code": true,
      recover: true,
    });
    expect(events[1]!.properties).toMatchObject({
      "project-id": "proj_new",
      "expired-project-id": "proj_old",
      region: "eu-central-1",
      "workspace-id": "ws1",
      "database-id": "db2",
    });
    expect(events[1]!.distinct_id).toBe("project:proj_new");
  });

  it("still reports the recovered claim when the lookups after it fail", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    vi.mocked(createTemporaryDatabase).mockResolvedValue({
      response: {},
      projectId: "proj_new",
      region: "us-east-1",
      name: "n",
    });
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    mockFetch.mockImplementation(async (url: string) => {
      if (String(url).includes("proxyhog")) {
        return { ok: true, json: async () => ({}) };
      }
      if (String(url).includes("proj_new")) {
        throw new Error("network down");
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const request = callback("projectID=proj_old&recover=1");
    await GET(request);

    await drainWorkerTasks();
    expect(sentEvents().map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_expired_recovered",
    ]);
    expect(redirectToSuccess).toHaveBeenCalledWith(request, "new", "", "", {
      recovered: true,
      workspaceName: "",
    });
    expect(redirectToError).not.toHaveBeenCalled();
  });

  it("does not create a replacement when the account lookup fails", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    mockFetch.mockImplementation(async (url: string) => {
      if (String(url).includes("proxyhog")) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    });

    const request = callback("projectID=proj_old&recover=1");
    await GET(request);

    expect(createTemporaryDatabase).not.toHaveBeenCalled();
    expect(redirectToExpired).not.toHaveBeenCalled();
    expect(redirectToError).toHaveBeenCalledWith(
      request,
      "Unexpected Error",
      expect.any(String),
      expect.stringContaining("Status: 500")
    );

    await drainWorkerTasks();
    const events = sentEvents();
    expect(events.map((event) => event.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_failed",
    ]);
    expect(events[1]!.properties["failure-step"]).toBe("project-check");
    expect(events[1]!.properties).not.toHaveProperty("already-claimed");
  });

  it("shows the error page when the replacement transfer throws", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    vi.mocked(createTemporaryDatabase).mockResolvedValue({
      response: {},
      projectId: "proj_new",
      region: "us-east-1",
      name: "n",
    });
    vi.mocked(transferProject).mockRejectedValue(new Error("socket hang up"));
    projectNotInAccount();

    const request = callback("projectID=proj_old&recover=1");
    await expect(GET(request)).resolves.toBeInstanceOf(Response);

    expect(redirectToError).toHaveBeenCalledWith(
      request,
      "Unexpected Error",
      expect.any(String),
      "socket hang up"
    );
  });

  it("does not repeat recovery after the browser refreshes the callback", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    vi.mocked(createTemporaryDatabase).mockResolvedValue({
      response: {},
      projectId: "proj_new",
      region: "us-east-1",
      name: "n",
    });
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    projectNotInAccount();

    const first = callback("projectID=proj_old&recover=1");
    await GET(first);
    expect(redirectToSuccess).toHaveBeenCalledTimes(1);

    await drainWorkerTasks();
    vi.mocked(exchangeCodeForToken).mockRejectedValueOnce(INVALID_GRANT);
    const replay = await GET(callback("projectID=proj_old&recover=1"));
    await drainWorkerTasks();
    const signIn = new URL(replay.headers.get("location")!);
    const retry = new URL(signIn.searchParams.get("redirect_uri")!);
    expect(retry.searchParams.get("retry")).toBe("1");
    retry.searchParams.set("code", "fresh-code");
    retry.searchParams.set("state", signIn.searchParams.get("state")!);
    const cookie = replay.headers.get("set-cookie")!.split(";")[0]!;
    const request = new NextRequest(retry, { headers: { cookie } });
    await GET(request);

    expect(createTemporaryDatabase).toHaveBeenCalledTimes(1);
    expect(transferProject).toHaveBeenCalledTimes(1);
    expect(redirectToExpired).toHaveBeenCalledWith(request, "proj_old", undefined);
    await drainWorkerTasks();
    const events = sentEvents();
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_expired_recovered",
      "create_db:claim_callback_received",
      "create_db:claim_sign_in_retried",
      "create_db:claim_callback_received",
    ]);
    expect(events.at(-1)?.properties["sign-in-retry"]).toBe(true);
  });

  it("uses the default region when the claim URL named none", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    vi.mocked(createTemporaryDatabase).mockResolvedValue({
      response: {},
      projectId: "proj_new",
      region: "us-east-1",
      name: "n",
    });
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    projectNotInAccount();

    await GET(callback("projectID=proj_old&recover=1"));

    expect(createTemporaryDatabase).toHaveBeenCalledWith({
      region: "us-east-1",
      utmSource: "claim_expired_recovery",
    });
  });

  it("claims the original project when it still exists", async () => {
    vi.mocked(validateProject).mockResolvedValue(undefined);
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    await GET(callback("projectID=proj_old&recover=1"));

    expect(createTemporaryDatabase).not.toHaveBeenCalled();
    expect(transferProject).toHaveBeenCalledWith("proj_old", "user-token");
  });

  it("reports a failed claim when the new database cannot be created", async () => {
    vi.mocked(validateProject).mockRejectedValue(PROJECT_GONE);
    vi.mocked(createTemporaryDatabase).mockRejectedValue(
      new Error("Prisma API error: 500")
    );
    projectNotInAccount();

    const request = callback("projectID=proj_old&recover=1");
    await GET(request);

    expect(transferProject).not.toHaveBeenCalled();
    expect(redirectToError).toHaveBeenCalledWith(
      request,
      "Database Not Created",
      expect.any(String),
      "Prisma API error: 500"
    );
    await drainWorkerTasks();
    expect(sentEvents().map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_failed",
    ]);
  });
});

describe("sign-in retry", () => {
  it("starts sign-in again once when the code is rejected with invalid_grant", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(INVALID_GRANT);
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    const response = await GET(
      callback("projectID=proj_1&region=eu-central-1")
    );

    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(
      "https://auth.prisma.io/authorize"
    );
    expect(location.searchParams.get("client_id")).toBe("test-client-id");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/api/auth/callback?projectID=proj_1&region=eu-central-1&retry=1"
    );
    expect(redirectToError).not.toHaveBeenCalled();
    // The first callback: reached, then the one retry; no outcome yet.
    await drainWorkerTasks();
    expect(sentEvents().map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_sign_in_retried",
    ]);
  });

  it("shows the error when the second sign-in fails too", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(INVALID_GRANT);
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    const request = callback("projectID=proj_1&retry=1");
    await GET(request);

    expect(exchangeCodeForToken).toHaveBeenCalledWith(
      "test-code",
      "http://localhost:3000/api/auth/callback?projectID=proj_1&retry=1"
    );
    expect(redirectToError).toHaveBeenCalledWith(
      request,
      "Authentication Failed",
      expect.any(String),
      expect.stringContaining("invalid_grant")
    );
    await drainWorkerTasks();
    const events = sentEvents();
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_failed",
    ]);
    expect(events.every((e) => e.properties["sign-in-retry"] === true)).toBe(
      true
    );
  });

  it("does not retry other token exchange failures", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(
      new TokenExchangeError(500, "server error")
    );
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    const request = callback("projectID=proj_1");
    await GET(request);

    expect(redirectToError).toHaveBeenCalledWith(
      request,
      "Authentication Failed",
      expect.any(String),
      expect.stringContaining("Status: 500")
    );
  });

  it("marks a claim that succeeded on the second sign-in", async () => {
    vi.mocked(validateProject).mockResolvedValue(undefined);
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    await GET(callback("projectID=proj_1&retry=1"));

    await drainWorkerTasks();
    const events = sentEvents();
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_successful",
    ]);
    expect(events.every((e) => e.properties["sign-in-retry"] === true)).toBe(
      true
    );
    expect(events[1]!.properties["claim-message-variant"]).toBe("final");
  });
});
