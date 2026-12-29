// The claim funnel's step events (DR-9991): one per step, keyed on
// `project-id`, and never with the sign-in code or state.
import { drainWorkerTasks } from "./worker-tasks";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  analyticsProjectId,
  readOAuthErrorCode,
  signInStartedProperties,
} from "@/lib/claim-funnel";
import { ProjectCheckError, TokenExchangeError } from "@/lib/auth-errors";

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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
  timestamp: string;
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

const STATE = "0123456789abcdef0123456789abcdef";

function callback(query: string) {
  return new NextRequest(
    `https://create-db.prisma.io/api/auth/callback?${query}`,
    { headers: { cookie: `__Host-claim-state=${STATE}` } }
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
  function read(uri: unknown) {
    return signInStartedProperties(uri, "https://create-db.prisma.io");
  }
  it("reads the project id and markers of a claim callback URL", () => {
    expect(
      read(
        "https://create-db.prisma.io/api/auth/callback?projectID=proj_abc&region=eu-central-1"
      )
    ).toEqual({ "project-id": "proj_abc" });
    expect(
      read(
        "https://create-db.prisma.io/api/auth/callback?projectID=proj_abc&recover=1&retry=1"
      )
    ).toEqual({
      "project-id": "proj_abc",
      recover: true,
      "sign-in-retry": true,
    });
  });

  it("ignores anything that is not a claim callback with a project id", () => {
    expect(
      read("https://other.invalid/api/auth/callback?projectID=proj_abc")
    ).toBeUndefined();
    expect(read(undefined)).toBeUndefined();
    expect(read("not a url")).toBeUndefined();
    expect(
      read("https://create-db.prisma.io/other?projectID=p")
    ).toBeUndefined();
    expect(
      read("https://create-db.prisma.io/api/auth/callback")
    ).toBeUndefined();
    expect(
      read("https://create-db.prisma.io/api/auth/callback?projectID=<script>")
    ).toBeUndefined();
  });
});

describe("readOAuthErrorCode", () => {
  it("passes only known errors, never the description", () => {
    expect(
      readOAuthErrorCode(new URLSearchParams("error=private_text"))
    ).toBeUndefined();
    expect(
      readOAuthErrorCode(
        new URLSearchParams(
          "error=access_denied&error_description=Jane+said+no"
        )
      )
    ).toBe("access_denied");
    expect(
      readOAuthErrorCode(new URLSearchParams("error=Some free text"))
    ).toBeUndefined();
    expect(readOAuthErrorCode(new URLSearchParams(""))).toBeUndefined();
  });
});

describe("sign-in started", () => {
  it("is sent once when the browser asks for a claim's sign-in URL", async () => {
    vi.stubEnv("CLIENT_ID", "client-1");
    await POST(
      new NextRequest("https://create-db.prisma.io/api/auth/url?secret=query", {
        headers: { "user-agent": "private-agent" },
        method: "POST",
        body: JSON.stringify({
          redirectUri:
            "https://create-db.prisma.io/api/auth/callback?projectID=proj_abc",
        }),
      })
    );

    await drainWorkerTasks();
    const events = sentEvents();
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_sign_in_started",
    ]);
    expect(events[0]!.properties).toEqual({
      "project-id": "proj_abc",
      "claim-message-variant": "final",
      $process_person_profile: false,
    });
    expect(events[0]!.distinct_id).toBe("project:proj_abc");
  });

  it.each([
    [{ utm_source: "create-db", utm_medium: "cli", utm_content: "reminder" }, "reminder"],
    [{ utm_source: "create-db", utm_medium: "cli", utm_content: "json" }, "json"],
    // Not one of the tags the CLI sends: left out, never passed on.
    [{ utm_source: "create-db", utm_medium: "cli", utm_content: "someone@example.test" }, undefined],
    [{ utm_source: "create-db", utm_medium: "cli" }, undefined],
    [undefined, undefined],
  ])("carries the claim link's tag when it is a known one (%j)", async (utm, tag) => {
    vi.stubEnv("CLIENT_ID", "client-1");
    await POST(
      new NextRequest("https://create-db.prisma.io/api/auth/url", {
        method: "POST",
        body: JSON.stringify({
          redirectUri:
            "https://create-db.prisma.io/api/auth/callback?projectID=proj_abc",
          utm,
        }),
      })
    );
    await drainWorkerTasks();
    const [event] = sentEvents();
    expect(event!.event).toBe("create_db:claim_sign_in_started");
    expect(event!.properties).toEqual({
      "project-id": "proj_abc",
      "claim-message-variant": "final",
      $process_person_profile: false,
      ...(tag && { utm_content: tag }),
    });
  });

  it("is not sent for a sign-in URL that is not a claim", async () => {
    vi.stubEnv("CLIENT_ID", "client-1");
    await POST(
      new NextRequest("https://create-db.prisma.io/api/auth/url", {
        method: "POST",
        body: JSON.stringify({
          redirectUri: "https://create-db.prisma.io/somewhere-else",
        }),
      })
    );
    await drainWorkerTasks();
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

    await GET(callback(`code=secret-code&state=${STATE}&projectID=proj_a`));

    await drainWorkerTasks();
    const events = sentEvents();
    expect(events.map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_successful",
    ]);
    expect(events[0]!.properties).toMatchObject({
      "project-id": "proj_a",
      "has-code": true,
    });
    expect(JSON.stringify(events)).not.toMatch(
      /secret-code|0123456789abcdef|user-token|current_url|user_agent|callback\?/
    );
  });

  it("records a cancelled sign-in's error code, and the token exchange as the failed step", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(
      new TokenExchangeError(400, '{"error":"invalid_request"}')
    );

    await GET(
      callback(
        `error=access_denied&error_description=The+user+said+no&state=${STATE}&projectID=proj_a`
      )
    );

    await drainWorkerTasks();
    const [received] = eventsNamed("create_db:claim_callback_received");
    expect(received!.properties).toMatchObject({
      "project-id": "proj_a",
      "has-code": false,
      "oauth-error": "access_denied",
    });
    const [failed] = eventsNamed("create_db:claim_failed");
    expect(failed!.properties["failure-step"]).toBe("token-exchange");
    expect(JSON.stringify(sentEvents())).not.toMatch(
      /said|invalid_request|current_url|user_agent|error_description/
    );
  });

  it("marks the automatic second sign-in after invalid_grant", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(
      new TokenExchangeError(400, '{"error":"invalid_grant"}')
    );

    await GET(callback(`code=c&state=${STATE}&projectID=proj_a`));

    await drainWorkerTasks();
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

    await GET(callback(`code=c&state=${STATE}&projectID=proj_a`));

    await drainWorkerTasks();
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

    const res = await GET(callback(`code=c&state=${STATE}&projectID=proj_a`));

    await drainWorkerTasks();
    const [failed] = eventsNamed("create_db:claim_failed");
    expect(failed!.properties["failure-step"]).toBe("project-check");
    expect(failed!.properties).not.toHaveProperty("already-claimed");
    expect(res.headers.get("location")).toContain("/error");
    expect(res.headers.get("location")).not.toContain("/expired");
  });

  it("sends claim_already_owned, next to claim_failed, for a database claimed before", async () => {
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

    await GET(callback(`code=c&state=${STATE}&projectID=proj_a`));

    await drainWorkerTasks();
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

    await GET(callback(`code=c&state=${STATE}&projectID=proj_a`));

    await drainWorkerTasks();
    const [failed] = eventsNamed("create_db:claim_failed");
    expect(failed!.properties["failure-step"]).toBe("transfer");
    expect(failed!.properties).not.toHaveProperty("error");
    expect(JSON.stringify(sentEvents())).not.toContain("nope");
  });
});

describe("claim telemetry boundaries", () => {
  it.each([
    "",
    "proj_",
    "proj_proj_duplicate",
    "proj_person@example.invalid",
    "a/b",
    "user?code=private",
    "a".repeat(101),
  ])("ignores malformed project ids (%s)", (id) => {
    expect(analyticsProjectId(id)).toBeUndefined();
  });

  it("skips telemetry for an invalid id without changing the exchange", async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(new Error("private"));
    await GET(callback(`code=c&state=${STATE}&projectID=private%40example.invalid`));
    await drainWorkerTasks();
    expect(exchangeCodeForToken).toHaveBeenCalledOnce();
    expect(sentEvents()).toEqual([]);
  });

  it("returns the auth URL and a retry redirect while delivery hangs, then drains in order", async () => {
    vi.stubEnv("CLIENT_ID", "client-1");
    vi.useFakeTimers();
    const now = new Date("2026-01-01T00:00:00Z");
    vi.setSystemTime(now);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const signals: AbortSignal[] = [];
    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      signals.push(init.signal!);
      return new Promise(() => {});
    });
    const signIn = await POST(
      new NextRequest("https://create-db.prisma.io/api/auth/url", {
        method: "POST",
        body: JSON.stringify({
          redirectUri:
            "https://create-db.prisma.io/api/auth/callback?projectID=a&recover=1",
        }),
      })
    );
    expect(signIn.status).toBe(200);
    vi.mocked(exchangeCodeForToken).mockRejectedValue(
      new TokenExchangeError(400, '{"error":"invalid_grant"}')
    );
    const response = await GET(
      callback(`code=c&state=${STATE}&projectID=a&recover=1`)
    );
    expect(response.headers.get("location")).toContain(
      "https://auth.prisma.io/"
    );
    expect(sentEvents().map((e) => e.event)).toEqual([
      "create_db:claim_sign_in_started",
      "create_db:claim_callback_received",
    ]);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await drainWorkerTasks()).toBe(3);
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(sentEvents()[2]!.event).toBe("create_db:claim_sign_in_retried");
    for (const e of sentEvents()) {
      expect(e.timestamp).toBe(now.toISOString());
      expect(e.distinct_id).toBe("project:proj_a");
      expect(e.properties).toMatchObject({
        "project-id": "proj_a",
        recover: true,
      });
    }
    expect(errors).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])(
    "returns success before any analytics resolves (already owned: %s)",
    async (owned) => {
      if (owned) {
        vi.mocked(validateProject).mockRejectedValue(
          new ProjectCheckError(404, "private")
        );
      } else {
        vi.mocked(validateProject).mockResolvedValue(undefined);
        vi.mocked(transferProject).mockResolvedValue({
          success: true,
          transferResponse: {},
        });
      }
      let release!: () => void;
      const delivery = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockFetch.mockImplementation(async (url: string) => {
        if (url.includes("proxyhog")) await delivery;
        const data = url.endsWith("/databases")
          ? [{ id: "db_123" }]
          : { workspace: { id: "wksp_456" } };
        return { ok: true, json: async () => ({ data }) };
      });
      try {
        const response = await GET(
          callback(`code=private&state=${STATE}&projectID=a`)
        );
        expect(response.headers.get("location")).toContain("/success");
        expect(sentEvents().map((e) => e.event)).toEqual([
          "create_db:claim_callback_received",
        ]);
      } finally {
        release();
      }
      expect(await drainWorkerTasks()).toBe(owned ? 3 : 2);
      expect(sentEvents().at(-1)?.event).toBe(
        owned ? "create_db:claim_already_owned" : "create_db:claim_successful"
      );
      expect(JSON.stringify(sentEvents())).not.toContain("private");
    }
  );

  it("keeps the success redirect and the next event when delivery rejects", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(validateProject).mockResolvedValue(undefined);
    vi.mocked(transferProject).mockResolvedValue({
      success: true,
      transferResponse: {},
    });
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes("proxyhog")) throw new Error("private-transport-detail");
      return { ok: true, json: async () => ({}) };
    });
    const response = await GET(callback(`code=c&state=${STATE}&projectID=a`));
    expect(response.headers.get("location")).toContain("/success");
    expect(await drainWorkerTasks()).toBe(2);
    expect(sentEvents().map((e) => e.event)).toEqual([
      "create_db:claim_callback_received",
      "create_db:claim_successful",
    ]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("private");
  });
});

it("redacts legacy view properties and ignores arbitrary client additions at the server boundary", async () => {
  const { GET: view } = await import("../app/api/claim/route");
  const { POST: analytics } = await import("../app/api/analytics/route");
  await view(
    new NextRequest(
      "https://create-db.prisma.io/api/claim?projectID=abc&utm_source=private%40example.invalid&utm_medium=cli",
      { headers: { "user-agent": "private-browser" } }
    )
  );
  await analytics(
    new NextRequest("https://create-db.prisma.io/api/analytics", {
      method: "POST",
      body: JSON.stringify({
        event: "create_db:claim_page_viewed",
        properties: {
          url: "private",
          referrer: "private",
          full_path: "/error?details=private",
          path: "/private",
          "acq-source": "google",
          distinct_id: "private",
        },
      }),
    })
  );
  expect(sentEvents().map((e) => e.properties)).toEqual([
    {
      "project-id": "proj_abc",
      "claim-message-variant": "final",
      utm_medium: "cli",
      $process_person_profile: false,
    },
    { path: "other", "acq-source": "google", $process_person_profile: false },
  ]);
  expect(JSON.stringify(sentEvents())).not.toContain("private");
});
