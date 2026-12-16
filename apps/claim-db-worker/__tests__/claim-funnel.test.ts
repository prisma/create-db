// The claim funnel's step events (DR-9991): one per step, keyed on
// `project-id`, and never with the sign-in code or state.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import {
  readOAuthErrorCode,
  scrubUrl,
  signInStartedProperties,
} from "@/lib/claim-funnel";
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

const { GET } = await import("../app/api/auth/callback/route");
const { POST } = await import("../app/api/auth/url/route");
const { exchangeCodeForToken, validateProject } =
  await import("@/lib/auth-utils");
const { transferProject } = await import("@/lib/project-transfer");

type SentEvent = {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
};

function sentEvents(): SentEvent[] {
  return mockFetch.mock.calls
    .filter(([url]) => String(url).includes("proxyhog"))
    .map(([, init]) => JSON.parse((init as { body: string }).body));
}

function eventsNamed(name: string) {
  return sentEvents().filter((e) => e.event === name);
}

function callback(query: string) {
  return new NextRequest(
    `https://create-db.prisma.io/api/auth/callback?${query}`
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.mocked(exchangeCodeForToken).mockResolvedValue({
    access_token: "user-token",
  });
});

describe("signInStartedProperties", () => {
  it("reads the project id and markers of a claim callback URL", () => {
    expect(
      signInStartedProperties(
        "https://create-db.prisma.io/api/auth/callback?projectID=proj_abc&region=eu-central-1"
      )
    ).toEqual({ "project-id": "proj_abc" });
    expect(
      signInStartedProperties(
        "https://create-db.prisma.io/api/auth/callback?projectID=proj_abc&recover=1&retry=1"
      )
    ).toEqual({
      "project-id": "proj_abc",
      recover: true,
      "sign-in-retry": true,
    });
  });

  it("ignores anything that is not a claim callback with a project id", () => {
    expect(signInStartedProperties(undefined)).toBeUndefined();
    expect(signInStartedProperties("not a url")).toBeUndefined();
    expect(
      signInStartedProperties("https://create-db.prisma.io/other?projectID=p")
    ).toBeUndefined();
    expect(
      signInStartedProperties("https://create-db.prisma.io/api/auth/callback")
    ).toBeUndefined();
    expect(
      signInStartedProperties(
        "https://create-db.prisma.io/api/auth/callback?projectID=<script>"
      )
    ).toBeUndefined();
  });
});

describe("readOAuthErrorCode", () => {
  it("passes only a code-shaped error, never the description", () => {
    expect(
      readOAuthErrorCode(
        new URLSearchParams("error=access_denied&error_description=Jane+said+no")
      )
    ).toBe("access_denied");
    expect(
      readOAuthErrorCode(new URLSearchParams("error=Some free text"))
    ).toBeUndefined();
    expect(readOAuthErrorCode(new URLSearchParams(""))).toBeUndefined();
  });
});

describe("scrubUrl", () => {
  it("removes the sign-in code, state and error text, and keeps the rest", () => {
    const url = new URL(
      scrubUrl(
        "https://create-db.prisma.io/api/auth/callback?projectID=proj_a&code=c1&state=s1&error_description=x&retry=1"
      )
    );
    expect(url.searchParams.get("code")).toBeNull();
    expect(url.searchParams.get("state")).toBeNull();
    expect(url.searchParams.get("error_description")).toBeNull();
    expect(url.searchParams.get("projectID")).toBe("proj_a");
    expect(url.searchParams.get("retry")).toBe("1");
  });

  it("returns nothing for a value that is not a URL", () => {
    expect(scrubUrl("not a url")).toBe("");
  });
});

describe("sign-in started", () => {
  it("is sent once when the browser asks for a claim's sign-in URL", async () => {
    process.env.CLIENT_ID = "client-1";
    await POST(
      new NextRequest("https://create-db.prisma.io/api/auth/url", {
        method: "POST",
        body: JSON.stringify({
          redirectUri:
            "https://create-db.prisma.io/api/auth/callback?projectID=proj_abc",
        }),
      })
    );

    const events = sentEvents();
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_sign_in_started",
    ]);
    expect(events[0]!.properties["project-id"]).toBe("proj_abc");
    expect(events[0]!.distinct_id).toBe("project:proj_abc");
  });

  it("is not sent for a sign-in URL that is not a claim", async () => {
    process.env.CLIENT_ID = "client-1";
    await POST(
      new NextRequest("https://create-db.prisma.io/api/auth/url", {
        method: "POST",
        body: JSON.stringify({
          redirectUri: "https://create-db.prisma.io/somewhere-else",
        }),
      })
    );
    expect(sentEvents()).toEqual([]);
  });
});

describe("callback received", () => {
  it("is sent once per callback, before the claim's outcome, without the code or state", async () => {
    vi.mocked(validateProject).mockResolvedValue(undefined);
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });

    await GET(callback("code=secret-code&state=secret-state&projectID=proj_a"));

    const events = sentEvents();
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_successful",
    ]);
    expect(events[0]!.properties).toMatchObject({
      "project-id": "proj_a",
      "has-code": true,
    });
    for (const event of events) {
      expect(JSON.stringify(event)).not.toContain("secret-code");
      expect(JSON.stringify(event)).not.toContain("secret-state");
    }
  });

  it("records a cancelled sign-in's error code, and the token exchange as the failed step", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(
      new TokenExchangeError(400, '{"error":"invalid_request"}')
    );

    await GET(
      callback(
        "error=access_denied&error_description=The+user+said+no&state=s&projectID=proj_a"
      )
    );

    const [received] = eventsNamed("create_db:claim_callback_received");
    expect(received!.properties).toMatchObject({
      "project-id": "proj_a",
      "has-code": false,
      "oauth-error": "access_denied",
    });
    const [failed] = eventsNamed("create_db:claim_failed");
    expect(failed!.properties["failure-step"]).toBe("token-exchange");
    expect(JSON.stringify(sentEvents())).not.toContain("said");
  });

  it("marks the automatic second sign-in after invalid_grant", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(
      new TokenExchangeError(400, '{"error":"invalid_grant"}')
    );

    await GET(callback("code=c&state=s&projectID=proj_a"));

    expect(sentEvents().map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_sign_in_retried",
    ]);
  });
});

describe("outcome", () => {
  it("names the project check as the failed step for an expired database", async () => {
    vi.mocked(validateProject).mockRejectedValue(
      new ProjectCheckError(404, "{}")
    );
    mockFetch.mockImplementation(async (url: string) =>
      String(url).includes("proxyhog")
        ? { ok: true, json: async () => ({}) }
        : { ok: false, status: 404, json: async () => ({}) }
    );

    await GET(callback("code=c&state=s&projectID=proj_a"));

    const [failed] = eventsNamed("create_db:claim_failed");
    expect(failed!.properties["failure-step"]).toBe("project-check");
    expect(failed!.properties["already-claimed"]).toBe(false);
    expect(eventsNamed("create_db:claim_already_owned")).toEqual([]);
  });

  it("sends claim_failed without already-claimed when the account lookup fails", async () => {
    vi.mocked(validateProject).mockRejectedValue(
      new ProjectCheckError(404, "{}")
    );
    mockFetch.mockImplementation(async (url: string) =>
      String(url).includes("proxyhog")
        ? { ok: true, json: async () => ({}) }
        : { ok: false, status: 500, json: async () => ({}) }
    );

    const res = await GET(callback("code=c&state=s&projectID=proj_a"));

    const [failed] = eventsNamed("create_db:claim_failed");
    expect(failed!.properties["failure-step"]).toBe("project-check");
    expect(failed!.properties).not.toHaveProperty("already-claimed");
    expect(res.headers.get("location")).toContain("/error");
    expect(res.headers.get("location")).not.toContain("/expired");
  });

  it("sends claim_already_owned, next to the unchanged claim_failed, for a database claimed before", async () => {
    vi.mocked(validateProject).mockRejectedValue(
      new ProjectCheckError(404, "{}")
    );
    mockFetch.mockImplementation(async (url: string) => {
      if (String(url).endsWith("/projects/proj_a")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { workspace: { id: "wksp_ws1" } } }),
        };
      }
      if (String(url).endsWith("/projects/proj_a/databases")) {
        return { ok: true, json: async () => ({ data: [{ id: "db_1" }] }) };
      }
      return { ok: true, json: async () => ({}) };
    });

    await GET(callback("code=c&state=s&projectID=proj_a"));

    expect(sentEvents().map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_failed",
      "create_db:claim_already_owned",
    ]);
    const [failed] = eventsNamed("create_db:claim_failed");
    expect(failed!.properties).toMatchObject({
      "failure-step": "project-check",
      "already-claimed": true,
    });
    const [owned] = eventsNamed("create_db:claim_already_owned");
    expect(owned!.properties).toMatchObject({
      "project-id": "proj_a",
      "workspace-id": "ws1",
    });
  });

  it("names the transfer as the failed step when it fails", async () => {
    vi.mocked(validateProject).mockResolvedValue(undefined);
    vi.mocked(transferProject).mockResolvedValue({
      success: false,
      error: "nope",
      status: 500,
      transferResponse: null,
    });

    await GET(callback("code=c&state=s&projectID=proj_a"));

    const [failed] = eventsNamed("create_db:claim_failed");
    expect(failed!.properties).toMatchObject({
      "failure-step": "transfer",
      error: "nope",
    });
  });
});
