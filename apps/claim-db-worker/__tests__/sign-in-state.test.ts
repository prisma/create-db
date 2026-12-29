// The callback goes on only with a `state` that this browser was given.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { drainWorkerTasks } from "./worker-tasks";
import { GET } from "../app/api/auth/callback/route";
import { POST } from "../app/api/auth/url/route";
import { TokenExchangeError } from "@/lib/auth-errors";
import { exchangeCodeForToken, validateProject } from "@/lib/auth-utils";
import { transferProject } from "@/lib/project-transfer";
import { createTemporaryDatabase } from "@/lib/create-database";

vi.mock("@/lib/env", () => ({
  getEnv: () => ({
    CLAIM_DB_RATE_LIMITER: { limit: async () => ({ success: true }) },
    CLIENT_ID: "client-1",
    POSTHOG_API_KEY: "test-key",
    POSTHOG_PROXY_HOST: "https://proxyhog.prisma-data.net",
  }),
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

const ORIGIN = "https://create-db.prisma.io";
const COOKIE = "__Host-claim-state";
const mockFetch = vi.fn();

/** Asks for a sign-in URL the way the page does, with the browser's cookies. */
async function startSignIn(query = "projectID=proj_a", cookie?: string, origin = ORIGIN) {
  const response = await POST(
    new NextRequest(`${origin}/api/auth/url`, {
      method: "POST",
      headers: cookie ? { cookie } : {},
      body: JSON.stringify({ redirectUri: `${origin}/api/auth/callback?${query}` }),
    })
  );
  const { authUrl } = (await response.json()) as { authUrl: string };
  const header = response.headers.get("set-cookie")!;
  return {
    state: new URL(authUrl).searchParams.get("state")!,
    header,
    cookie: header.split(";")[0]!,
  };
}

const comeBack = (state: string, cookie?: string, query = "projectID=proj_a") =>
  GET(
    new NextRequest(`${ORIGIN}/api/auth/callback?code=c&state=${state}&${query}`, {
      headers: cookie ? { cookie } : {},
    })
  );

const pathOf = (response: Response) => {
  const url = new URL(response.headers.get("location")!);
  return url.pathname + url.search;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CLIENT_ID", "client-1");
  vi.stubGlobal("fetch", mockFetch);
  mockFetch.mockImplementation(async () => ({ ok: true, json: async () => ({}) }));
  vi.mocked(exchangeCodeForToken).mockResolvedValue({ access_token: "user-token" });
  vi.mocked(validateProject).mockResolvedValue(undefined);
  vi.mocked(transferProject).mockResolvedValue({ success: true, transferResponse: {} });
});

afterEach(async () => {
  await drainWorkerTasks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("sign-in state", () => {
  it("claims for the browser that started the sign-in, and again on a refresh", async () => {
    const { state, cookie } = await startSignIn();
    for (let i = 0; i < 2; i++) {
      expect(pathOf(await comeBack(state, cookie))).toMatch(/^\/success\?/);
    }
    expect(transferProject).toHaveBeenCalledWith("proj_a", "user-token");
  });

  it("is kept in a cookie only this host can set and scripts cannot read", async () => {
    const { header, state } = await startSignIn();
    expect(state).toMatch(/^[a-f0-9]{32}$/);
    expect(header.startsWith(`${COOKIE}=${state};`)).toBe(true);
    for (const part of [/; Path=\/(;|$)/i, /; Secure/i, /; HttpOnly/i, /; SameSite=lax/i, /; Max-Age=259200/i]) {
      expect(header).toMatch(part);
    }
    expect(header).not.toMatch(/domain=/i);
  });

  it("works over http on a development machine", async () => {
    const { header } = await startSignIn("projectID=proj_a", undefined, "http://localhost:3000");
    expect(header).toMatch(/^claim-state=/);
    expect(header).not.toMatch(/; Secure/i);
  });

  it.each([
    ["no cookie", () => undefined],
    ["the cookie of another sign-in", () => `${COOKIE}=${"a".repeat(32)}`],
    ["a cookie without the host prefix", (state: string) => `claim-state=${state}`],
    ["an empty cookie", () => `${COOKIE}=`],
  ])("goes back to the claim page with %s, and never uses the code", async (_, cookieFor) => {
    const { state } = await startSignIn();
    const response = await comeBack(state, cookieFor(state), "projectID=proj_a&region=eu-central-1");

    expect(pathOf(response)).toBe("/claim?projectID=proj_a&unfinished=1&region=eu-central-1");
    expect(exchangeCodeForToken).not.toHaveBeenCalled();
    expect(transferProject).not.toHaveBeenCalled();

    await drainWorkerTasks();
    const events = mockFetch.mock.calls
      .map(([, init]) => JSON.parse(init.body))
      .filter((e) => e.event !== "create_db:claim_sign_in_started");
    expect(events.map((e) => [e.event, e.properties["failure-step"]])).toEqual([
      ["create_db:claim_callback_received", undefined],
      ["create_db:claim_failed", "state-check"],
    ]);
  });

  it.each([
    ["retry=1", "/claim?projectID=proj_a&unfinished=1&region=eu-central-1"],
    ["recover=1", "/expired?projectID=proj_a&region=eu-central-1"],
    ["recover=1&retry=1", "/expired?projectID=proj_a&region=eu-central-1"],
  ])("checks a callback with %s too, and goes back to its page", async (marker, page) => {
    const response = await comeBack("a".repeat(32), undefined, `projectID=proj_a&region=eu-central-1&${marker}`);
    expect(pathOf(response)).toBe(page);
    expect(exchangeCodeForToken).not.toHaveBeenCalled();
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
  });

  it("does not accept text that is only part of the cookie", async () => {
    const { state, cookie } = await startSignIn();
    for (const part of [state.slice(0, 31), state.slice(1), ".", `${state}.${state}`]) {
      expect(pathOf(await comeBack(part, cookie))).toMatch(/^\/claim\?/);
    }
  });

  it("keeps the sign-ins of several tabs, ten at most", async () => {
    let cookie: string | undefined;
    const states: string[] = [];
    for (let i = 0; i < 11; i++) {
      const started = await startSignIn("projectID=proj_a", cookie);
      cookie = started.cookie;
      states.push(started.state);
    }
    expect(new Set(states).size).toBe(11);
    expect(pathOf(await comeBack(states[0]!, cookie))).toMatch(/^\/claim\?/);
    expect(pathOf(await comeBack(states[1]!, cookie))).toMatch(/^\/success\?/);
    expect(pathOf(await comeBack(states[10]!, cookie))).toMatch(/^\/success\?/);
  });

  it("gives the automatic second sign-in a state of its own", async () => {
    const { state, cookie } = await startSignIn();
    vi.mocked(exchangeCodeForToken).mockRejectedValueOnce(
      new TokenExchangeError(400, '{"error":"invalid_grant"}')
    );
    const retry = await comeBack(state, cookie);
    const second = new URL(retry.headers.get("location")!).searchParams.get("state")!;
    expect(second).not.toBe(state);

    const retryCookie = retry.headers.get("set-cookie")!.split(";")[0]!;
    expect(pathOf(await comeBack(second, retryCookie, "projectID=proj_a&retry=1"))).toMatch(/^\/success\?/);
  });
});
