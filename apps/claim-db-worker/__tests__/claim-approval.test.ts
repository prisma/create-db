// @vitest-environment node
// DR-10022: an agent asks to keep a database and the person decides in the
// browser. The routes run for real against stand-ins for sign-in, the
// Management API and the create-db worker, with one cookie jar per browser.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const ORIGIN = "https://create-db.prisma.io";
const PROJECT = "proj_abc123";
const DELETION_DATE = new Date(Date.now() + 5 * 3600_000)
  .toISOString()
  .replace(/\.\d{3}Z$/, "Z");

type StoredRequest = {
  projectID: string;
  code: string;
  pollTokenHash: string;
  client: string;
  expiresAt: number;
  result?: string;
  lock?: string;
  browser?: string;
  settledAt?: number;
  settledBefore?: number;
};

// The rules of the create-db worker's `ClaimRequest`, which has its own tests.
const store = vi.hoisted(() => ({
  requests: new Map<string, unknown>(),
  outcome: null as string | null,
  recordClaim: vi.fn(async () => {}),
  bound: true,
}));
const requests = store.requests as Map<string, StoredRequest>;

vi.mock("@opennextjs/cloudflare", () => {
  const all = store.requests as Map<string, StoredRequest>;
  const status = (r: StoredRequest) =>
    r.result ?? (r.expiresAt > Date.now() || r.lock ? "waiting" : "expired");
  const attempt = (r: StoredRequest) =>
    !r.settledAt ? "none" : r.settledAt > Date.now() ? "open" : "past";
  const worker = {
    openClaimRequest: async (id: string, request: StoredRequest) => {
      all.set(id, { ...request });
      return true;
    },
    readClaimRequest: async (id: string) => {
      const r = all.get(id);
      return r
        ? { projectID: r.projectID, code: r.code, client: r.client, expiresAt: r.expiresAt, status: status(r), attempt: attempt(r), browser: r.browser ?? null }
        : null;
    },
    bindClaimRequest: async (id: string, browser: string) => {
      const r = all.get(id);
      if (!r) return false;
      r.browser ??= browser;
      return r.browser === browser;
    },
    pollClaimRequest: async (id: string, hash: string) => {
      const r = all.get(id);
      return r && r.pollTokenHash === hash
        ? { status: status(r), expiresAt: r.expiresAt }
        : null;
    },
    lockClaimRequest: async (id: string) => {
      const r = all.get(id);
      if (!r || r.lock || status(r) !== "waiting") return null;
      r.settledBefore = r.settledAt;
      r.settledAt = Date.now() + 5 * 60_000;
      return (r.lock = crypto.randomUUID());
    },
    unlockClaimRequest: async (id: string, key: string) => {
      const r = all.get(id)!;
      if (r.lock !== key) return;
      r.lock = undefined;
      r.settledAt = r.settledBefore;
    },
    finishClaimRequest: async (id: string, result: string, key?: string) => {
      const r = all.get(id)!;
      const allowed =
        result === "kept"
          ? r.result !== "kept"
          : status(r) === "waiting" && (!r.lock || r.lock === key);
      if (allowed) {
        r.result = result === "cancelled" && attempt(r) === "open" ? "uncertain" : result;
        r.lock = undefined;
      }
      return { status: status(r), ended: allowed };
    },
    getDeletionDate: async () => DELETION_DATE,
    getProjectOutcome: async () => store.outcome,
    recordClaim: store.recordClaim,
    reportFreebuffClaim: async () => "no-click",
    linkFreebuffWorkspace: async () => {},
  };
  return {
    getCloudflareContext: () => ({
      ctx: { waitUntil: () => {} },
      env: {
        CLAIM_DB_RATE_LIMITER: { limit: async () => ({ success: true }) },
        ...(store.bound && { CREATE_DB_WORKER: worker }),
      },
    }),
  };
});

const { POST: open } = await import("../app/api/claim-requests/route");
const { GET: poll } = await import("../app/api/claim-requests/[id]/route");
const { GET: show, POST: answer } = await import("../app/keep/[id]/route");
const { GET: callback } = await import("../app/api/auth/callback/route");

// --- Stand-ins for auth.prisma.io and api.prisma.io

type Account = { email: string; workspace: string };
const ADA: Account = { email: "ada@example.com", workspace: "ada-space" };
const BOB: Account = { email: "bob@example.com", workspace: "bob-space" };

/** Where the database is: create-db's own, a workspace, or deleted. */
let place: string;
let transfer: "ok" | "refused" | "answer-lost" | "down" | "error" | "slow";
/** Ends a `slow` transfer: it moves the database, and then answers. */
let land: () => void;
/** The person's own lookups fail this many times. */
let lookupFailures: number;
let transfers: number;
let events: { event: string; properties: Record<string, unknown> }[];
const codes = new Map<string, Account>();

function fakeFetch(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = String(input);
  const json = (status: number, body?: unknown) =>
    Promise.resolve(new Response(body ? JSON.stringify(body) : null, { status }));
  const bearer = new Headers(init.headers).get("authorization") ?? "";
  const user = [ADA, BOB].find((a) => bearer === `Bearer token-of-${a.email}`);

  if (new URL(url).hostname === "posthog.test") {
    events.push(JSON.parse(String(init.body)));
    return json(200, {});
  }
  if (url === "https://auth.prisma.io/token") {
    const form = new URLSearchParams(String(init.body));
    const account = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? "");
    return account
      ? json(200, { access_token: `token-of-${account.email}` })
      : json(400, { error: "invalid_grant" });
  }
  if (url === "https://api.prisma.io/v1/me") {
    return user
      ? json(200, {
          data: {
            user: { email: user.email, name: null },
            workspace: { id: `wksp_${user.workspace}`, name: `${user.workspace} <b>` },
          },
        })
      : json(401);
  }
  if (url === `https://api.prisma.io/v1/projects/${PROJECT}/transfer`) {
    transfers++;
    const recipient = JSON.parse(String(init.body)).recipientAccessToken;
    const target = [ADA, BOB].find((a) => recipient === `token-of-${a.email}`)!;
    if (transfer === "down") return Promise.reject(new TypeError("fetch failed"));
    if (transfer === "refused") return json(409, { error: "limit reached in secret-detail" });
    if (transfer === "error") return json(502, {});
    if (place !== "create-db") return json(404, { error: "not found" });
    if (transfer === "slow") {
      return new Promise((resolve) => {
        land = () => {
          place = target.workspace;
          resolve(new Response(null, { status: 204 }));
        };
      });
    }
    place = target.workspace;
    return transfer === "answer-lost"
      ? Promise.reject(new TypeError("fetch failed"))
      : json(204);
  }
  if (url === `https://api.prisma.io/v1/projects/${PROJECT}`) {
    if (user && lookupFailures > 0) {
      lookupFailures--;
      return json(503, {});
    }
    const visible = user ? place === user.workspace : place === "create-db";
    return visible
      ? json(200, { data: { id: PROJECT, name: "my-<db>", createdAt: "2026-12-29T08:15:30.123Z", workspace: { id: `wksp_${place}` } } })
      : json(404, { error: "not found" });
  }
  if (url === `https://api.prisma.io/v1/projects/${PROJECT}/databases`) {
    return json(200, { data: [{ id: "db_1" }] });
  }
  throw new Error(`Unexpected request: ${url}`);
}

// --- A browser: a cookie jar, and links and forms on one approval page

class Browser {
  cookies = new Map<string, string>();

  private async send(
    handler: (request: NextRequest) => Promise<Response>,
    url: string,
    init: { method?: string; body?: BodyInit; headers?: Record<string, string> } = {}
  ) {
    const request = new NextRequest(url, {
      ...init,
      headers: {
        ...init.headers,
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      },
    });
    const response = await handler(request);
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split("; ");
      const name = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(name.length + 1);
      if (attributes.includes("Max-Age=0")) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  async visit(url: string, headers: Record<string, string> = {}) {
    const id = new URL(url).pathname.split("/").pop()!;
    const response = await this.send((r) => show(r, { params: Promise.resolve({ id }) }), url, { headers });
    return { response, html: await response.text() };
  }

  /** The hidden field of the page as this tab last showed it. */
  confirmation = "";

  /** Whether this browser has the access token of a sign-in. */
  get holdsSession() {
    return this.cookies.has("__Host-claim-approval");
  }

  /** Presses a button, on a page that was just loaded unless told otherwise. */
  async press(
    url: string,
    action: string,
    headers: Record<string, string> = { origin: ORIGIN },
    loadFirst = true
  ) {
    const id = new URL(url).pathname.split("/").pop()!;
    if (loadFirst) {
      const { html } = await this.visit(url);
      this.confirmation = /name="confirmation" value="([^"]+)"/.exec(html)?.[1] ?? "";
    }
    return this.send((r) => answer(r, { params: Promise.resolve({ id }) }), url, {
      method: "POST",
      body: new URLSearchParams({ action, confirmation: this.confirmation }),
      headers,
    });
  }

  /** Goes to sign-in and back, as this account, and returns the callback's answer. */
  async signIn(url: string, account: Account | "cancel", tamper = (u: URL) => u) {
    const started = await this.press(url, "sign-in");
    const authorize = new URL(started.headers.get("location")!);
    expect(authorize.origin).toBe("https://auth.prisma.io");
    const back = new URL(authorize.searchParams.get("redirect_uri")!);
    back.searchParams.set("state", authorize.searchParams.get("state")!);
    if (account === "cancel") {
      back.searchParams.set("error", "access_denied");
    } else {
      const code = crypto.randomUUID();
      codes.set(code, account);
      back.searchParams.set("code", code);
    }
    return this.returnFromSignIn(tamper(back).toString());
  }

  returnFromSignIn(url: string) {
    return this.send(callback, url);
  }
}

async function ask(body: Record<string, unknown> = {}) {
  const response = await open(
    new NextRequest(`${ORIGIN}/api/claim-requests`, {
      method: "POST",
      body: JSON.stringify({ projectID: PROJECT, client: "claude-code", ...body }),
    })
  );
  return { response, body: (await response.json()) as Opened };
}

type Opened = { requestId: string; approvalUrl: string; pollToken: string; code: string };

async function agentSees({ requestId, pollToken }: Opened, token = pollToken) {
  const response = await poll(
    new NextRequest(`${ORIGIN}/api/claim-requests/${requestId}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({ id: requestId }) }
  );
  return {
    code: response.status,
    body: (await response.json()) as { status?: string },
  };
}

const status = async (opened: Opened) => (await agentSees(opened)).body.status;
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.stubEnv("AGENT_CLAIM", "on");
  vi.stubEnv("CLIENT_ID", "client");
  vi.stubEnv("CLIENT_SECRET", "secret");
  vi.stubEnv("INTEGRATION_TOKEN", "integration");
  vi.stubEnv("POSTHOG_API_KEY", "key");
  vi.stubEnv("POSTHOG_PROXY_HOST", "https://posthog.test");
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  vi.spyOn(console, "error").mockImplementation(() => {});
  requests.clear();
  codes.clear();
  store.outcome = null;
  store.bound = true;
  store.recordClaim.mockClear();
  place = "create-db";
  transfer = "ok";
  transfers = 0;
  lookupFailures = 0;
  events = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("switched off, which is the default", () => {
  it.each(["", "off", "true"])("answers 404 everywhere with AGENT_CLAIM=%j", async (value) => {
    const { body: opened } = await ask();
    vi.stubEnv("AGENT_CLAIM", value);
    expect((await ask()).response.status).toBe(404);
    expect((await agentSees(opened)).code).toBe(404);
    const browser = new Browser();
    expect((await browser.visit(opened.approvalUrl)).response.status).toBe(404);
    expect((await browser.press(opened.approvalUrl, "sign-in")).status).toBe(404);
    const back = await browser.returnFromSignIn(
      `${ORIGIN}/api/auth/callback?approval=${opened.requestId}&code=c&state=s`
    );
    expect(back.status).toBe(404);
  });
});

describe("keeping the database", () => {
  it("shows who, where and until when, moves it on Keep, and tells the agent only that", async () => {
    const { response, body: opened } = await ask();
    expect(response.status).toBe(201);
    // The link has no project id in it: it can't be turned into the claim link.
    expect(opened.approvalUrl).toBe(`${ORIGIN}/keep/${opened.requestId}`);
    expect(JSON.stringify(opened)).not.toContain(PROJECT);

    const browser = new Browser();
    const first = await browser.visit(opened.approvalUrl);
    expect(first.html).toContain(opened.code);
    expect(first.html).toContain(PROJECT);
    expect(first.html).toContain("A tool that says it is Claude Code");
    expect(first.html).not.toContain('value="keep"');

    await browser.signIn(opened.approvalUrl, ADA);
    // Signing in is not the approval.
    expect(transfers).toBe(0);
    expect(await status(opened)).toBe("waiting");

    const { html } = await browser.visit(opened.approvalUrl);
    expect(html).toContain("ada@example.com");
    expect(html).toContain("ada-space &lt;b&gt;");
    expect(html).toContain(PROJECT);
    expect(html).toContain("2026-12-29 08:15 UTC");
    expect(html).not.toContain("my-");
    expect(html).toContain("Whoever has the connection string");
    expect(html).toContain(DELETION_DATE.slice(0, 16).replace("T", " "));
    expect(html).toContain('value="keep"');

    await browser.press(opened.approvalUrl, "keep");
    expect(place).toBe("ada-space");
    expect(store.recordClaim).toHaveBeenCalledWith(PROJECT);
    const { body } = await agentSees(opened);
    expect(Object.keys(body).sort()).toEqual(["expiresAt", "status"]);
    expect(body.status).toBe("kept");

    const done = await browser.visit(opened.approvalUrl);
    expect(done.html).toContain("https://console.prisma.io/ada-space/abc123/1");
    // Another browser with the link learns nothing about the account.
    const other = await new Browser().visit(opened.approvalUrl);
    expect(other.html).not.toMatch(/ada|abc123|saved/);
  });

  it("moves it once for a double click and for a second tab", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    const { html } = await browser.visit(opened.approvalUrl);
    browser.confirmation = /name="confirmation" value="([^"]+)"/.exec(html)![1];
    const press = () => browser.press(opened.approvalUrl, "keep", { origin: ORIGIN }, false);
    await Promise.all([press(), press()]);
    expect(transfers).toBe(1);
    await browser.press(opened.approvalUrl, "keep");
    expect(transfers).toBe(1);
    expect(await status(opened)).toBe("kept");
  });

  it("reports kept when the database moved but the answer was lost", async () => {
    transfer = "answer-lost";
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    await browser.press(opened.approvalUrl, "keep");
    expect(place).toBe("ada-space");
    expect(await status(opened)).toBe("kept");
  });
});

describe("sign-in", () => {
  it("is tagged as coming from an approval page, so sign-ups can be told apart", async () => {
    const { body: opened } = await ask();
    const started = await new Browser().press(opened.approvalUrl, "sign-in");
    const { searchParams } = new URL(started.headers.get("location")!);
    expect(Object.fromEntries(searchParams)).toEqual({
      client_id: "client",
      redirect_uri: `${ORIGIN}/api/auth/callback?approval=${opened.requestId}`,
      response_type: "code",
      scope: "workspace:admin",
      state: expect.stringMatching(/^[a-f0-9]{32}$/),
      utm_source: "create-db",
      utm_medium: "cli",
      utm_content: "approval",
    });
  });
});

describe("cancel", () => {
  it.each(["before", "after"])("changes nothing when pressed %s sign-in", async (when) => {
    const { body: opened } = await ask();
    const browser = new Browser();
    if (when === "after") await browser.signIn(opened.approvalUrl, ADA);
    await browser.press(opened.approvalUrl, "cancel");
    expect(await status(opened)).toBe("cancelled");
    expect(transfers).toBe(0);
    expect(browser.holdsSession).toBe(false);
    expect((await browser.visit(opened.approvalUrl)).html).toContain("Nothing was changed");
  });

  it("counts a refusal on the sign-in page", async () => {
    const { body: opened } = await ask();
    await new Browser().signIn(opened.approvalUrl, "cancel");
    expect(await status(opened)).toBe("cancelled");
  });

  it("cannot be turned into a yes, but the agent can ask again", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    const signedIn = new Map(browser.cookies);
    await browser.press(opened.approvalUrl, "cancel");
    browser.cookies = signedIn;
    await browser.press(opened.approvalUrl, "keep");
    expect(transfers).toBe(0);
    expect(await status(opened)).toBe("cancelled");

    const { body: again } = await ask();
    await browser.signIn(again.approvalUrl, ADA);
    await browser.press(again.approvalUrl, "keep");
    expect(await status(again)).toBe("kept");
  });
});

describe("retry", () => {
  it("keeps the request open after a refused transfer, without its text", async () => {
    transfer = "refused";
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    const failed = await browser.press(opened.approvalUrl, "keep");
    const { html } = await browser.visit(failed.headers.get("location")!);
    expect(html).toContain("choose another workspace");
    expect(html).not.toContain("secret-detail");
    expect(await status(opened)).toBe("waiting");

    transfer = "ok";
    await browser.press(opened.approvalUrl, "keep");
    expect(await status(opened)).toBe("kept");
  });

  it("keeps the request open when Prisma can't be reached", async () => {
    transfer = "down";
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    await browser.press(opened.approvalUrl, "keep");
    expect(await status(opened)).toBe("waiting");
    // The lock runs out by itself: the answer was lost, so it may have moved.
    expect((await browser.press(opened.approvalUrl, "keep")).headers.get("location")).toContain("notice=busy");
    requests.get(opened.requestId)!.lock = undefined;
    transfer = "ok";
    await browser.press(opened.approvalUrl, "keep");
    expect(await status(opened)).toBe("kept");
  });

  it("finds out later when both the answer and the lookup were lost", async () => {
    transfer = "answer-lost";
    lookupFailures = 1;
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    await browser.press(opened.approvalUrl, "keep");
    expect(await status(opened)).toBe("waiting");
    requests.get(opened.requestId)!.lock = undefined;
    // Not even a cancel hides that the database moved.
    await browser.press(opened.approvalUrl, "cancel", { origin: ORIGIN }, false);
    expect(await status(opened)).toBe("waiting");
    await browser.visit(opened.approvalUrl);
    expect(await status(opened)).toBe("kept");
    expect(store.recordClaim).toHaveBeenCalled();
  });

  it("reports kept before it looks anything else up", async () => {
    lookupFailures = 99;
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    await browser.press(opened.approvalUrl, "keep");
    expect(await status(opened)).toBe("kept");
    expect(store.recordClaim).toHaveBeenCalledWith(PROJECT);
  });

  it("does not call a refused transfer kept for someone who can see create-db's own workspace", async () => {
    transfer = "refused";
    const { body: opened } = await ask();
    const browser = new Browser();
    const insider = { email: ADA.email, workspace: "create-db" };
    await browser.signIn(opened.approvalUrl, insider);
    await browser.press(opened.approvalUrl, "keep");
    expect(await status(opened)).toBe("waiting");
    expect(store.recordClaim).not.toHaveBeenCalled();
  });

  it("lets a failed sign-in start again, and a reload of the callback do nothing", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    const failed = await browser.signIn(opened.approvalUrl, ADA, (url) => {
      url.searchParams.set("code", "used");
      return url;
    });
    expect(failed.headers.get("location")).toContain("notice=sign-in-failed");
    let address = "";
    await browser.signIn(opened.approvalUrl, ADA, (url) => {
      address = url.toString();
      return url;
    });
    const reloaded = await browser.returnFromSignIn(address);
    expect(reloaded.headers.get("location")).toBe(opened.approvalUrl);
    expect((await browser.visit(opened.approvalUrl)).html).toContain("ada@example.com");
  });
});

describe("a move without a clear answer", () => {
  const MINUTE = 60_000;
  /** Presses Keep, and leaves the answer open. */
  async function unanswered(how: typeof transfer = "down") {
    transfer = how;
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    await browser.press(opened.approvalUrl, "keep");
    const request = requests.get(opened.requestId)!;
    request.lock = undefined;
    return { opened, browser, request };
  }
  const later = (minutes: number) =>
    vi.useFakeTimers({ now: Date.now() + minutes * MINUTE, toFake: ["Date"] });

  it("is not called cancelled while the database may still move", async () => {
    const { opened, browser } = await unanswered();
    await browser.press(opened.approvalUrl, "cancel");
    expect(await status(opened)).toBe("uncertain");
    const { html } = await browser.visit(opened.approvalUrl);
    expect(html).toContain("can't tell yet".replace("'", "&#39;"));
    expect(html).not.toContain("Nothing was changed");

    // It did move. The page finds out, and then the agent can too.
    place = "ada-space";
    await browser.visit(opened.approvalUrl);
    expect(await status(opened)).toBe("kept");
  });

  it("is cancelled once it can no longer move and the database is still here", async () => {
    const { opened, browser } = await unanswered();
    later(6);
    await browser.press(opened.approvalUrl, "cancel");
    expect(await status(opened)).toBe("cancelled");
    expect(browser.holdsSession).toBe(false);
  });

  it("is called expired only after a fresh look at the database", async () => {
    const { opened, request } = await unanswered();
    request.expiresAt = Date.now() - 1;
    expect(await status(opened)).toBe("uncertain");
    later(6);
    expect(await status(opened)).toBe("expired");
    place = "somewhere";
    expect(await status(opened)).toBe("uncertain");
  });

  it("finds the database in the account after the request has expired", async () => {
    const { opened, browser, request } = await unanswered();
    request.expiresAt = Date.now() - 1;
    place = "ada-space";
    await browser.visit(opened.approvalUrl);
    expect(await status(opened)).toBe("kept");
    expect(store.recordClaim).toHaveBeenCalledWith(PROJECT);
  });

  it("counts a server error as no answer, and a refusal as an answer", async () => {
    const failed = await unanswered("error");
    await failed.browser.press(failed.opened.approvalUrl, "cancel");
    expect(await status(failed.opened)).toBe("uncertain");
    const refused = await unanswered("refused");
    await refused.browser.press(refused.opened.approvalUrl, "cancel");
    expect(await status(refused.opened)).toBe("cancelled");
  });

  it("does not forget it after a later refusal", async () => {
    const { opened, browser } = await unanswered();
    transfer = "refused";
    await browser.press(opened.approvalUrl, "keep");
    await browser.press(opened.approvalUrl, "cancel");
    expect(await status(opened)).toBe("uncertain");
  });

  it("reports an answer that comes after the page stopped waiting for it", async () => {
    transfer = "slow";
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const until = async (done: () => boolean) => {
      while (!done()) await new Promise((resolve) => setImmediate(resolve));
    };
    const pressed = browser.press(opened.approvalUrl, "keep");
    await until(() => transfers === 1);
    vi.advanceTimersByTime(45_000);
    expect((await pressed).headers.get("location")).toContain("notice=busy");
    requests.get(opened.requestId)!.lock = undefined;
    await browser.press(opened.approvalUrl, "cancel");
    expect(await status(opened)).toBe("uncertain");
    land();
    await until(() => requests.get(opened.requestId)!.result === "kept");
    expect(await status(opened)).toBe("kept");
    expect(store.recordClaim).toHaveBeenCalledWith(PROJECT);
  });
});

describe("expiry", () => {
  it("ends after 10 minutes, and a late Keep moves nothing", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    vi.useFakeTimers({ now: Date.now() + 10 * 60_000 + 1000, toFake: ["Date"] });
    await browser.press(opened.approvalUrl, "keep");
    expect(transfers).toBe(0);
    expect(await status(opened)).toBe("expired");
    expect((await browser.visit(opened.approvalUrl)).html).toContain("has expired");
  });

  it("reports a database that was deleted while the person signed in", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    place = "deleted";
    store.outcome = "deleted";
    await browser.press(opened.approvalUrl, "keep");
    expect(await status(opened)).toBe("deleted");
  });
});

describe("wrong account", () => {
  it("lets the person change the account before anything moves", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, BOB);
    expect((await browser.visit(opened.approvalUrl)).html).toContain("bob@example.com");
    await browser.signIn(opened.approvalUrl, ADA);
    const { html } = await browser.visit(opened.approvalUrl);
    expect(html).toContain("ada@example.com");
    expect(html).not.toContain("bob@example.com");
    await browser.press(opened.approvalUrl, "keep");
    expect(place).toBe("ada-space");
  });

  it("does not move it to an account that another tab signed in with", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    const { html } = await browser.visit(opened.approvalUrl);
    browser.confirmation = /name="confirmation" value="([^"]+)"/.exec(html)![1];
    await browser.signIn(opened.approvalUrl, BOB);
    const response = await browser.press(opened.approvalUrl, "keep", { origin: ORIGIN }, false);
    expect(response.headers.get("location")).toContain("notice=account-changed");
    expect(transfers).toBe(0);
    await browser.press(opened.approvalUrl, "keep");
    expect(place).toBe("bob-space");
  });

  it("does not ask when the account can't be read", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    const back = await browser.signIn(opened.approvalUrl, {
      email: "unknown@example.com",
      workspace: "x",
    });
    expect(back.headers.get("location")).toContain("notice=account-unreadable");
    expect((await browser.visit(opened.approvalUrl)).html).not.toContain('value="keep"');
  });
});

describe("already claimed", () => {
  it.each([
    ["claimed", "already_claimed"],
    ["deleted", "deleted"],
    [null, "gone"],
  ])("opens no request for a database whose record says %s", async (outcome, expected) => {
    place = "bob-space";
    store.outcome = outcome;
    const { response, body } = await ask();
    expect(response.status).toBe(409);
    expect(body).toEqual({ error: "not_claimable", status: expected });
  });

  it("says the same to the owner and to anyone else, and names nobody", async () => {
    const pages = [];
    for (const account of [ADA, BOB]) {
      place = "create-db";
      store.outcome = null;
      const { body: opened } = await ask();
      const browser = new Browser();
      await browser.signIn(opened.approvalUrl, account);
      // Bob claims it with the ordinary link in the meantime.
      place = "bob-space";
      store.outcome = "claimed";
      pages.push((await browser.visit(opened.approvalUrl)).html);
      expect((await agentSees(opened)).body.status).toBe("already_claimed");
    }
    const withoutNonce = pages.map((html) => html.replace(/nonce="[^"]+"/, ""));
    expect(withoutNonce[0]).toBe(withoutNonce[1]);
    expect(withoutNonce[0]).not.toMatch(/bob|ada@/);
  });

  it("does not move a database that someone else claimed first", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    place = "bob-space";
    store.outcome = "claimed";
    await browser.press(opened.approvalUrl, "keep");
    expect(place).toBe("bob-space");
    expect(await status(opened)).toBe("already_claimed");
  });
});

describe("who can decide", () => {
  it("refuses a form from another site, or without an origin", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    for (const headers of [{ origin: "https://evil.example" }, { origin: "null" }, {}]) {
      const response = await browser.press(opened.approvalUrl, "keep", headers as Record<string, string>);
      expect(response.status).toBe(403);
    }
    expect(transfers).toBe(0);
  });

  it("needs the browser that signed in", async () => {
    const { body: opened } = await ask();
    await new Browser().signIn(opened.approvalUrl, ADA);
    const other = new Browser();
    const response = await other.press(opened.approvalUrl, "keep");
    expect(response.status).toBe(403);
    expect(transfers).toBe(0);
  });

  it("belongs to the browser that opened it first, from start to end", async () => {
    const { body: opened } = await ask();
    const first = new Browser();
    await first.visit(opened.approvalUrl);

    const other = new Browser();
    const page = await other.visit(opened.approvalUrl);
    expect(page.response.status).toBe(403);
    expect(page.html).toContain("belongs to another browser");
    expect(page.html).not.toContain(opened.code);
    expect(page.html).not.toContain("<form");
    for (const action of ["sign-in", "keep", "cancel"]) {
      expect((await other.press(opened.approvalUrl, action)).status).toBe(403);
    }
    // Not with a value of its own either.
    other.cookies.set("__Host-claim-browser", "a".repeat(64));
    expect((await other.press(opened.approvalUrl, "cancel")).status).toBe(403);
    expect(await status(opened)).toBe("waiting");

    await first.signIn(opened.approvalUrl, ADA);
    await first.press(opened.approvalUrl, "keep");
    expect(place).toBe("ada-space");
    expect((await other.visit(opened.approvalUrl)).response.status).toBe(403);
  });

  it("goes to one of two browsers that open it at the same time", async () => {
    const { body: opened } = await ask();
    const pages = await Promise.all(
      [new Browser(), new Browser()].map((browser) => browser.visit(opened.approvalUrl))
    );
    expect(pages.map(({ response }) => response.status).sort()).toEqual([200, 403]);
  });

  it("takes no form from a browser that never opened the page", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    const response = await browser.press(opened.approvalUrl, "cancel", { origin: ORIGIN }, false);
    expect(response.status).toBe(403);
    expect(requests.get(opened.requestId)!.browser).toBeUndefined();
    expect(await status(opened)).toBe("waiting");
  });

  it("stores no value of the browser, and another hash for every request", async () => {
    const { body: one } = await ask();
    const { body: two } = await ask();
    const browser = new Browser();
    await browser.visit(one.approvalUrl);
    await browser.visit(two.approvalUrl);
    const value = browser.cookies.get("__Host-claim-browser")!;
    const hashes = [one, two].map(({ requestId }) => requests.get(requestId)!.browser);
    expect(new Set([value, ...hashes]).size).toBe(3);
    // Both pages still work side by side.
    expect((await browser.visit(one.approvalUrl)).response.status).toBe(200);
  });

  it.each([
    { "sec-fetch-mode": "cors" },
    { "sec-fetch-mode": "no-cors" },
    { "sec-fetch-mode": "same-origin" },
    { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
  ])("answers only a visit of the page: %o", async (headers) => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    const { html } = await browser.visit(opened.approvalUrl);
    browser.confirmation = /name="confirmation" value="([^"]+)"/.exec(html)![1];

    const page = await browser.visit(opened.approvalUrl, headers as Record<string, string>);
    expect(page.response.status).toBe(403);
    expect(page.html).toBe("Forbidden");
    const response = await browser.press(
      opened.approvalUrl,
      "keep",
      { origin: ORIGIN, "sec-fetch-site": "same-origin", ...headers } as Record<string, string>,
      false
    );
    expect(response.status).toBe(403);
    expect(transfers).toBe(0);
  });

  it("takes the form as browsers send it, and only from this site", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    const visit = { origin: ORIGIN, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    for (const site of ["same-site", "cross-site", "none"]) {
      const response = await browser.press(opened.approvalUrl, "keep", { ...visit, "sec-fetch-site": site });
      expect(response.status).toBe(403);
    }
    await browser.press(opened.approvalUrl, "keep", { ...visit, "sec-fetch-site": "same-origin" });
    expect(place).toBe("ada-space");
  });

  it("ignores a sign-in that another browser started, or with another state", async () => {
    const { body: opened } = await ask();
    let address = "";
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, BOB, (url) => {
      address = url.toString();
      url.searchParams.set("state", "0".repeat(32));
      return url;
    });
    expect((await browser.visit(opened.approvalUrl)).html).not.toContain("bob@");
    const other = new Browser();
    expect((await other.returnFromSignIn(address)).status).toBe(403);
    expect((await other.visit(opened.approvalUrl)).response.status).toBe(403);
  });

  it("does not take a sign-in for one request as a sign-in for another", async () => {
    const { body: one } = await ask();
    const { body: two } = await ask();
    const browser = new Browser();
    await browser.signIn(one.approvalUrl, ADA);
    expect((await browser.visit(two.approvalUrl)).html).not.toContain('value="keep"');
    await browser.press(two.approvalUrl, "keep");
    expect(transfers).toBe(0);
  });

  it("rejects a changed cookie", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    const name = "__Host-claim-approval";
    const value = browser.cookies.get(name)!;
    browser.cookies.set(name, value.slice(0, -2) + (value.endsWith("AA") ? "BB" : "AA"));
    await browser.press(opened.approvalUrl, "keep");
    expect(transfers).toBe(0);
  });

  it("gives the status only for the poll token", async () => {
    const { body: opened } = await ask();
    expect((await agentSees(opened, "0".repeat(64))).code).toBe(404);
    expect((await agentSees(opened, "short")).code).toBe(404);
    expect((await agentSees({ ...opened, requestId: "f".repeat(32) })).code).toBe(404);
  });
});

describe("counting", () => {
  const count = async (event: string) => {
    for (let i = 0; i < 20; i++) await settled();
    return events.filter((e) => e.event === event).length;
  };

  it("counts a decision once for a double click", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await Promise.all([
      browser.press(opened.approvalUrl, "cancel"),
      browser.press(opened.approvalUrl, "cancel"),
    ]);
    expect(await count("create_db:claim_approval_finished")).toBe(1);
  });

  it("counts a database the person already claimed with the link as owned, not claimed again", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    const { html } = await browser.visit(opened.approvalUrl);
    browser.confirmation = /name="confirmation" value="([^"]+)"/.exec(html)![1];
    place = ADA.workspace;
    store.outcome = "claimed";
    await browser.press(opened.approvalUrl, "keep", { origin: ORIGIN }, false);
    expect(await status(opened)).toBe("kept");
    expect(await count("create_db:claim_successful")).toBe(0);
    expect(await count("create_db:claim_already_owned")).toBe(1);
  });
});

describe("secrets", () => {
  it("keeps the access token out of every address, page and event", async () => {
    const { body: opened } = await ask({ client: "https://example.com/?secret" });
    const browser = new Browser();
    const seen: string[] = [];
    const back = await browser.signIn(opened.approvalUrl, ADA);
    seen.push(JSON.stringify([...back.headers]));
    const page = await browser.visit(opened.approvalUrl);
    seen.push(page.html, JSON.stringify([...page.response.headers]));
    const kept = await browser.press(opened.approvalUrl, "keep");
    seen.push(JSON.stringify([...kept.headers]));
    for (let i = 0; i < 20; i++) await settled();
    expect(events.map((e) => e.event)).toEqual(
      expect.arrayContaining([
        "create_db:claim_approval_started",
        "create_db:claim_sign_in_started",
        "create_db:claim_successful",
        "create_db:claim_approval_finished",
      ])
    );
    const counted = JSON.stringify(events);
    expect(seen.join()).not.toContain("token-of-");
    expect(counted).not.toMatch(/token-of-|ada@|example\.com|keep\//);
    expect(counted).not.toContain(opened.requestId);
    expect(counted).not.toContain(opened.pollToken);
    for (const { event, properties } of events) {
      expect(properties, event).toMatchObject({
        "claim-route": "approval",
        "approval-client": "other",
      });
    }
  });

  it("sends the cookie only over HTTPS and hides it from scripts", async () => {
    const { body: opened } = await ask();
    const browser = new Browser();
    const { response } = await browser.visit(opened.approvalUrl);
    const started = await browser.press(opened.approvalUrl, "sign-in");
    const cookies = [response, started].map((r) => r.headers.get("set-cookie")!);
    expect(cookies[0]).toMatch(/^__Host-claim-browser=/);
    expect(cookies[1]).toMatch(/^__Host-claim-approval=/);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/; Path=\/; .*HttpOnly; SameSite=Lax; Secure$/);
    }
  });

  it.each([
    ["deleted", "deleted"],
    ["already_claimed", "claimed"],
    ["gone", null],
    ["expired", undefined],
  ])("removes the sign-in from the browser when the request ended as %s", async (ended, outcome) => {
    const { body: opened } = await ask();
    const { body: another } = await ask();
    const browser = new Browser();
    await browser.signIn(opened.approvalUrl, ADA);
    expect(browser.holdsSession).toBe(true);
    if (outcome === undefined) {
      requests.get(opened.requestId)!.expiresAt = Date.now() - 1;
      requests.get(another.requestId)!.expiresAt = Date.now() - 1;
    } else {
      place = "elsewhere";
      store.outcome = outcome;
    }
    // The page of another request leaves it alone.
    await browser.visit(another.approvalUrl);
    expect(browser.holdsSession).toBe(true);
    await browser.visit(opened.approvalUrl);
    expect(await status(opened)).toBe(ended);
    expect(browser.holdsSession).toBe(false);
  });

  it("allows no script and no frame on the page", async () => {
    const { body: opened } = await ask();
    const { response, html } = await new Browser().visit(opened.approvalUrl);
    const policy = response.headers.get("content-security-policy")!;
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain("script-src");
    expect(html).not.toContain("<script");
    expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  });
});

describe("when something is missing", () => {
  it("asks for a real project id", async () => {
    expect((await ask({ projectID: "../regions" })).response.status).toBe(400);
  });

  it("answers 503 without the create-db worker, never a guess", async () => {
    const { body: opened } = await ask();
    store.bound = false;
    expect((await ask()).response.status).toBe(503);
    expect((await agentSees(opened)).code).toBe(503);
    expect((await new Browser().visit(opened.approvalUrl)).response.status).toBe(503);
  });
});
