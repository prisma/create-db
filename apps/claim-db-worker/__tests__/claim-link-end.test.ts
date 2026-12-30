// The public claim link of a database that somebody asked to keep by email ends
// before the database does. The callback asks the create-db worker for that
// time right before it would move the database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { ProjectCheckError } from "@/lib/auth-errors";

const context = vi.hoisted(() => vi.fn());
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: context }));
vi.mock("@/lib/env", () => ({
  getEnv: () => ({
    CLAIM_DB_RATE_LIMITER: { limit: async () => ({ success: true }) },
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

const { GET } = await import("../app/api/auth/callback/route");
const { exchangeCodeForToken, validateProject } = await import("@/lib/auth-utils");
const { transferProject } = await import("@/lib/project-transfer");
const { createTemporaryDatabase } = await import("@/lib/create-database");

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const AHEAD = "2026-12-29T12:00:01Z";
const PASSED = "2026-12-29T12:00:00Z";
const STATE = "0123456789abcdef0123456789abcdef";
const MISSING_METHOD = new TypeError(
  'The RPC receiver does not implement the method "getClaimLinkEnd".'
);

const getClaimLinkEnd = vi.fn();
const mockFetch = vi.fn();
const tasks: Promise<unknown>[] = [];
let consoleError: ReturnType<typeof vi.spyOn>;

const contextWith = (env: unknown) =>
  context.mockReturnValue({
    env,
    ctx: { waitUntil: (task: Promise<unknown>) => tasks.push(task) },
  });

/** Sign-in comes back. Gives the page it leads to, without the origin. */
async function comeBack(query = "projectID=proj_a", state = STATE) {
  const response = await GET(
    new NextRequest(
      `https://create-db.prisma.io/api/auth/callback?code=code&state=${state}&${query}`,
      { headers: { cookie: `__Host-claim-state=${STATE}` } }
    )
  );
  return new URL(response.headers.get("location")!);
}

/** The events of this claim, without the one that sign-in came back. */
async function outcome() {
  await Promise.all(tasks);
  return mockFetch.mock.calls
    .filter(([url]) => String(url).includes("proxyhog"))
    .map(([, init]) => JSON.parse(init.body))
    .filter(({ event }) => event !== "create_db:claim_callback_received")
    .map(({ event, properties }) => [event, properties["project-id"], properties["failure-step"]]);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal("fetch", mockFetch);
  tasks.length = 0;
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  mockFetch.mockImplementation(async () => ({ ok: true, json: async () => ({}) }));
  vi.mocked(exchangeCodeForToken).mockResolvedValue({ access_token: "user-token" });
  vi.mocked(transferProject).mockResolvedValue({ success: true, transferResponse: {} });
  contextWith({ CREATE_DB_WORKER: { getClaimLinkEnd, recordClaim: async () => {} } });
});

afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function expectClaimed(projectID = "proj_a") {
  const page = await comeBack(`projectID=${projectID}`);
  expect(page.pathname).toBe("/success");
  expect(transferProject).toHaveBeenCalledExactlyOnceWith(projectID, "user-token");
  expect(await outcome()).toEqual([["create_db:claim_successful", "proj_a", undefined]]);
}

describe("a claim goes on as before", () => {
  it.each([
    ["the database lives no longer than its link", null],
    ["the link ends in a second", AHEAD],
  ])("when %s", async (_, endsAt) => {
    getClaimLinkEnd.mockResolvedValue(endsAt);
    await expectClaimed();
    expect(getClaimLinkEnd).toHaveBeenCalledExactlyOnceWith("proj_a");
  });

  it.each([
    ["the create-db worker is older than this check", MISSING_METHOD],
    [
      "local development runs without a create-db worker",
      new Error('Worker "create-db-worker" not found. Make sure it is running locally.'),
    ],
  ])("when %s", async (_, error) => {
    getClaimLinkEnd.mockRejectedValue(error);
    await expectClaimed();
    expect(getClaimLinkEnd).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no binding", {}],
    ["no bindings at all", undefined],
  ])("with %s", async (_, env) => {
    contextWith(env);
    await expectClaimed();
  });

  it("without a Cloudflare context", async () => {
    context.mockImplementation(() => {
      throw new Error("no Cloudflare context");
    });
    expect((await comeBack()).pathname).toBe("/success");
    expect(transferProject).toHaveBeenCalledTimes(1);
  });
});

describe("a claim after the link has ended", () => {
  it.each(["proj_a", "a"])("moves nothing and says so on the claim page: %s", async (projectID) => {
    getClaimLinkEnd.mockResolvedValue(PASSED);
    const page = await comeBack(`projectID=${projectID}&region=eu-central-1`);

    expect(page.pathname + page.search).toBe(
      `/claim?projectID=${projectID}&ended=1&region=eu-central-1`
    );
    // The create-db worker finds the same record for an id without `proj_`.
    expect(getClaimLinkEnd).toHaveBeenCalledExactlyOnceWith(projectID);
    expect(transferProject).not.toHaveBeenCalled();
    expect(await outcome()).toEqual([["create_db:claim_failed", "proj_a", "link-ended"]]);
  });

  it("counts from when sign-in comes back, not from when it started", async () => {
    getClaimLinkEnd.mockResolvedValue("2026-12-29T12:05:00Z");
    vi.setSystemTime(NOW + 5 * 60_000 - 1);
    expect((await comeBack()).pathname).toBe("/success");
    vi.setSystemTime(NOW + 5 * 60_000);
    expect((await comeBack()).searchParams.get("ended")).toBe("1");
    expect(transferProject).toHaveBeenCalledTimes(1);
  });

  it("also ends for somebody who asked for a new database, while the old one is still there", async () => {
    getClaimLinkEnd.mockResolvedValue(PASSED);
    expect((await comeBack("projectID=proj_a&recover=1")).searchParams.get("ended")).toBe("1");
    expect(transferProject).not.toHaveBeenCalled();
    expect(createTemporaryDatabase).not.toHaveBeenCalled();
  });
});

describe("a claim without an answer about the link", () => {
  async function expectStopped(page: URL) {
    expect(page.pathname).toBe("/error");
    expect(page.searchParams.get("title")).toBe("We couldn't check this link");
    expect(page.searchParams.get("message")).toBe(
      "Nothing was changed. Please open the claim link again in a minute."
    );
    expect(transferProject).not.toHaveBeenCalled();
    expect(await outcome()).toEqual([["create_db:claim_failed", "proj_a", "link-check"]]);
    // The log line helps to find the request, and quotes no answer.
    expect(consoleError.mock.calls).toEqual([
      [
        `We couldn't check this link (request ${page.searchParams.get("requestId")}): No answer from the create-db worker`,
      ],
    ]);
  }

  it("asks once more, and then moves nothing", async () => {
    getClaimLinkEnd.mockRejectedValue(new Error("secret detail of proj_a"));
    const page = await comeBack();
    expect(getClaimLinkEnd).toHaveBeenCalledTimes(2);
    await expectStopped(page);
    expect(page.search).not.toContain("secret");
  });

  it.each([["a word", "soon"], ["nothing", undefined], ["a number", NOW - 1000]])(
    "does not take %s for one",
    async (_, answer) => {
      getClaimLinkEnd.mockResolvedValue(answer);
      await expectStopped(await comeBack());
    }
  );

  it("takes the second answer when the first call fails", async () => {
    getClaimLinkEnd.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(null);
    expect((await comeBack()).pathname).toBe("/success");

    getClaimLinkEnd.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(PASSED);
    expect((await comeBack()).searchParams.get("ended")).toBe("1");
    expect(transferProject).toHaveBeenCalledTimes(1);
  });

  const after = (ms: number, answer: () => null) =>
    new Promise((resolve) => setTimeout(resolve, ms)).then(answer);
  const fail = () => {
    throw new Error("down");
  };

  it.each([
    ["one call that never ends", () => getClaimLinkEnd.mockReturnValue(new Promise(() => {}))],
    [
      "two slow calls together",
      () =>
        getClaimLinkEnd
          .mockReturnValueOnce(after(3000, fail))
          .mockReturnValueOnce(new Promise(() => {})),
    ],
  ])("gives up after 5 seconds: %s", async (_, arrange) => {
    arrange();
    let page: URL | undefined;
    const claim = comeBack().then((result) => (page = result));
    await vi.advanceTimersByTimeAsync(4999);
    expect(page).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await claim;
    await expectStopped(page!);
  });

  it("does not trip over an answer that comes later than that", async () => {
    getClaimLinkEnd.mockImplementation(() => after(6000, fail));
    const claim = comeBack();
    await vi.advanceTimersByTimeAsync(5000);
    expect((await claim).pathname).toBe("/error");
    // The first call fails now, and the second one after it.
    await vi.advanceTimersByTimeAsync(20_000);
  });

  it("still takes an answer after 4 seconds", async () => {
    getClaimLinkEnd.mockImplementation(() => after(4000, () => null));
    const claim = comeBack();
    await vi.advanceTimersByTimeAsync(4000);
    expect((await claim).pathname).toBe("/success");
  });
});

describe("the link is not asked about", () => {
  afterEach(() => expect(getClaimLinkEnd).not.toHaveBeenCalled());

  const databaseIsGone = () => {
    vi.mocked(validateProject).mockRejectedValue(new ProjectCheckError(404, "Not Found"));
    // Not in the account of the person who signed in either.
    mockFetch.mockImplementation(async (url: string) =>
      url.includes("proxyhog") ? { ok: true } : { ok: false, status: 404, json: async () => ({}) }
    );
  };

  it("for a sign-in that this browser did not start", async () => {
    const page = await comeBack("projectID=proj_a", "a".repeat(32));
    expect(page.pathname + page.search).toBe("/claim?projectID=proj_a&unfinished=1");
  });

  it("for a database that is gone", async () => {
    databaseIsGone();
    expect((await comeBack()).pathname).toBe("/expired");
    expect(transferProject).not.toHaveBeenCalled();
  });

  it("for the new database that replaces one that is gone", async () => {
    databaseIsGone();
    vi.mocked(createTemporaryDatabase).mockResolvedValue({
      response: {},
      projectId: "proj_new",
      region: "us-east-1",
      name: "n",
    });
    expect((await comeBack("projectID=proj_a&recover=1")).pathname).toBe("/success");
    expect(transferProject).toHaveBeenCalledExactlyOnceWith("proj_new", "user-token");
  });
});
