// @vitest-environment node
// The page behind the button in the email "Keep this database?". Its route runs
// for real against stand-ins for the create-db worker and the limiter.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import robots from "../app/robots";
import { GET, HEAD, POST } from "../app/keep/[token]/route";

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: vi.fn() }));

const ORIGIN = "https://create-db.prisma.io";
const TOKEN = "Zk3n_9-aB".padEnd(43, "Q7x");
const PATH = `/keep/${TOKEN}`;
const CALLER = "203.0.113.7";

const OPEN = {
  state: "open",
  agent: "codex",
  emailHint: "a***@example.com",
  databaseCreatedAt: "2026-12-29T08:15:30Z",
  deletionDate: "2027-01-28T09:00:00Z",
};

const worker = {
  readKeepLink: vi.fn(),
  confirmKeepLink: vi.fn(),
  declineKeepLink: vi.fn(),
};
const limit = vi.fn();
let consoleError: ReturnType<typeof vi.spyOn>;

const contextWith = (env: unknown) =>
  vi.mocked(getCloudflareContext).mockReturnValue({
    env,
  } as unknown as ReturnType<typeof getCloudflareContext>);

beforeEach(() => {
  vi.resetAllMocks();
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  worker.readKeepLink.mockResolvedValue(OPEN);
  worker.confirmKeepLink.mockResolvedValue("kept");
  worker.declineKeepLink.mockResolvedValue("declined");
  limit.mockResolvedValue({ success: true });
  contextWith({ CREATE_DB_WORKER: worker, KEEP_PAGE_RATE_LIMITER: { limit } });
});

const context = () => ({ params: Promise.resolve({ token: TOKEN }) });

function open(query = "", headers: Record<string, string> = {}) {
  const request = new NextRequest(`${ORIGIN}${PATH}${query}`, {
    headers: { "cf-connecting-ip": CALLER, ...headers },
  });
  return GET(request, context());
}

/** The request of a browser that sends the page's form. */
function press(
  action: string,
  {
    query = "",
    headers = {},
    body = new URLSearchParams({ action }),
  }: {
    query?: string;
    headers?: Record<string, string | null>;
    body?: BodyInit;
  } = {}
) {
  const all = new Headers({
    "cf-connecting-ip": CALLER,
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
  });
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) all.delete(name);
    else all.set(name, value);
  }
  const request = new NextRequest(`${ORIGIN}${PATH}${query}`, {
    method: "POST",
    headers: all,
    body,
  });
  return POST(request, context());
}

const withoutTags = (html: string) =>
  html.split(/<[^>]+>/).join("").replaceAll("&#39;", "'").replace(/\s+/g, " ").trim();

/** What a person sees, and what the buttons send. */
async function read(response: Response) {
  const html = await response.text();
  const all = (pattern: RegExp) => [...html.matchAll(pattern)];
  return {
    html,
    status: response.status,
    tab: withoutTags(/<title>(.*?)<\/title>/.exec(html)![1]!),
    title: withoutTags(/<h1>(.*?)<\/h1>/.exec(html)![1]!),
    notice: all(/<p class="notice" role="status">(.*?)<\/p>/g).map((m) => withoutTags(m[1]!))[0],
    texts: all(/<p>(.*?)<\/p>/g).map((m) => withoutTags(m[1]!)),
    buttons: all(/<button name="action" value="(\w+)"[^>]*>(.*?)<\/button>/g).map(
      (m) => `${m[1]}: ${m[2]}`
    ),
    links: all(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g).map((m) => `${m[2]}: ${m[1]}`),
  };
}

const BOTH_BUTTONS = ["keep: Keep it", "decline: This wasn't me"];
const SUPPORT = "support@prisma.io: mailto:support@prisma.io";
const NEWER_EMAIL = "This link doesn't work any more";
const TRY_AGAIN = "Please try again in a minute";
const DECLINE_AGAIN = `That didn't work yet. Wait a minute, then press "This wasn't me" again.`;
const ALREADY_KEPT =
  "You already said yes to this. Wasn't that you? Write to support@prisma.io.";
/** What a click can leave behind in the address. */
const NOTICES = [
  "try_again",
  "workspace_limit",
  "account_unavailable",
  "closed",
  "ended",
  "decline_again",
  "already_kept",
];

describe("the page of an open link", () => {
  it("asks whether to keep the database, with two buttons", async () => {
    const page = await read(await open());

    expect(worker.readKeepLink).toHaveBeenCalledWith(TOKEN);
    expect(page).toMatchObject({
      status: 200,
      tab: "Keep this database? | Prisma Postgres",
      title: "Keep this database?",
      notice: undefined,
      texts: [
        "Codex asked us to keep a Prisma Postgres database from 29 December 2026 for a***@example.com.",
        `If you keep it, it moves to your Prisma account. If you don't have one, we create it for free, no card needed. By pressing "Keep it", you agree to our Terms of Service and Privacy Policy.`,
        "Only keep it if you asked for this. Whoever made the database can still open it until you replace its connection string.",
        "If you do nothing, we delete it on 28 January 2027.",
      ],
      buttons: BOTH_BUTTONS,
      links: [
        "Terms of Service: https://www.pris.ly/terms",
        "Privacy Policy: https://www.pris.ly/privacy",
      ],
    });
    // No `action`: the form goes to the page's own address.
    expect(page.html).toContain('<form method="post">');
  });

  it.each([
    ["codex", "Codex"],
    ["claude", "Claude"],
    ["antigravity", "Antigravity"],
    ["zed", "Zed"],
    ["t3code", "T3 Code"],
    ["opencode", "OpenCode"],
    ["cursor", "Cursor"],
    ["gemini", "Gemini"],
    ["windsurf", "Windsurf"],
    ["githubcopilot", "GitHub Copilot"],
    ["openai", "ChatGPT"],
    ["other", "A coding agent"],
    ["constructor", "A coding agent"],
    ["<script>alert(1)</script>", "A coding agent"],
  ])("calls the agent %s %s", async (agent, name) => {
    worker.readKeepLink.mockResolvedValue({ ...OPEN, agent });
    const { texts } = await read(await open());
    expect(texts[0]).toMatch(new RegExp(`^${name} asked us to keep `));
  });

  it("prints a name or an address with HTML in it as text", async () => {
    worker.readKeepLink.mockResolvedValue({
      ...OPEN,
      agent: `"><script>alert("agent")</script>`,
      emailHint: `<script>alert("hint")</script>&'@example.com`,
    });
    const { html } = await read(await open());
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain(
      "for &lt;script&gt;alert(&quot;hint&quot;)&lt;/script&gt;&amp;&#39;@example.com."
    );
  });

  it.each(["America/Los_Angeles", "Pacific/Auckland"])(
    "shows the day in UTC right before and after midnight, on a machine in %s",
    async (zone) => {
      vi.stubEnv("TZ", zone);
      try {
        expect(new Date(OPEN.deletionDate).getTimezoneOffset()).not.toBe(0);
        worker.readKeepLink.mockResolvedValue({
          ...OPEN,
          databaseCreatedAt: "2026-12-31T23:59:59Z",
          deletionDate: "2027-02-01T00:00:00Z",
        });
        const { texts } = await read(await open());
        expect(texts[0]).toContain("from 31 December 2026 for");
        expect(texts[3]).toBe("If you do nothing, we delete it on 1 February 2027.");
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );
});

describe("the page of a link with nothing to decide", () => {
  const pages = [
    {
      state: "kept",
      status: 200,
      title: "It's yours",
      texts: [
        "The database is in your Prisma account and no longer has a deletion date.",
        `Sign in with the address that got our email. With GitHub, it must be your main address there. No password yet? Choose "Forgot password".`,
        "We've sent you one more email, with a link to the database.",
      ],
      links: ["Open Prisma Console: https://console.prisma.io/"],
    },
    {
      state: "declined",
      status: 200,
      title: "Thanks, we've stopped it",
      texts: [
        "We removed your address from this request, and we won't email you about this for 12 months. To remember that, we keep a scrambled copy of the address.",
        "If nobody keeps the database, we delete it.",
        "Pressed it by mistake? Write to support@prisma.io.",
      ],
      links: [SUPPORT],
    },
    {
      state: "ended",
      status: 200,
      title: NEWER_EMAIL,
      texts: [
        "The database was deleted, it's already in an account, or a newer email from us has replaced this one.",
        "If you asked for this, look for our newest email, or ask your coding agent to send one.",
        "If you didn't, tell us:",
      ],
      buttons: ["decline: This wasn't me"],
    },
    {
      state: "link_not_valid",
      status: 404,
      title: NEWER_EMAIL,
      texts: [
        "If you asked for this, look for a newer email from us, or ask your coding agent to send one. If you didn't, you don't need to do anything.",
      ],
    },
    {
      state: "try_again",
      status: 503,
      title: TRY_AGAIN,
      texts: ["We couldn't load this page. Nothing is lost."],
    },
    {
      state: "closed",
      status: 503,
      title: "This is paused at the moment",
      texts: ["Nothing is lost. Please open the link in our email again in a few days."],
    },
    {
      state: "account_unavailable",
      status: 200,
      title: "We can't use this address",
      texts: ["We can't use this email address for an account. Please write to support@prisma.io."],
      links: [SUPPORT],
    },
    {
      state: "workspace_limit",
      status: 200,
      title: "Please try again tomorrow",
      texts: [
        "You can keep up to 5 databases in 24 hours this way. Nothing is lost. Press the button again tomorrow.",
      ],
    },
    {
      state: "a_state_from_the_future",
      status: 503,
      title: TRY_AGAIN,
      texts: ["We couldn't load this page. Nothing is lost."],
    },
  ];

  it.each(pages)("says so: $state", async ({ state, status, title, texts, buttons = [], links = [] }) => {
    worker.readKeepLink.mockResolvedValue({ state });
    const page = await read(await open());
    expect(page).toMatchObject({ status, title, texts, buttons, links });
    expect(page.tab).toBe(`${title} | Prisma Postgres`);
    expect(page.notice).toBeUndefined();
  });

  // These three are in the tests of "This wasn't me" below.
  const SAID_LATER = ["kept already_kept", "ended decline_again", "declined decline_again"];

  it.each(pages)("ignores what became of an earlier click: $state", async ({ state }) => {
    worker.readKeepLink.mockResolvedValue({ state });
    const { texts, title, status, buttons } = await read(await open());
    for (const notice of NOTICES) {
      if (SAID_LATER.includes(`${state} ${notice}`)) continue;
      const page = await read(await open(`?notice=${notice}`));
      expect(page).toMatchObject({ texts, title, status, buttons, notice: undefined });
    }
  });
});

describe("a notice about the last click", () => {
  it.each([
    [
      "try_again",
      "That didn't work yet. Nothing is lost. Wait a minute, then press the button again.",
    ],
    [
      "workspace_limit",
      "You can keep up to 5 databases in 24 hours this way. Nothing is lost. Press the button again tomorrow.",
    ],
    [
      "account_unavailable",
      "We can't use this email address for an account. Please write to support@prisma.io.",
    ],
    [
      "closed",
      "We've paused this. Your database stays until 28 January 2027. Please press the button again in a few days.",
    ],
    ["decline_again", DECLINE_AGAIN],
    ["already_kept", ALREADY_KEPT],
  ])("stands above the question, which stays: %s", async (notice, text) => {
    const question = await read(await open());
    const page = await read(await open(`?notice=${notice}`));

    expect(page.notice).toBe(text);
    expect(page.html.indexOf('class="notice"')).toBeLessThan(page.html.indexOf("<h1>"));
    expect(page).toMatchObject({
      status: 200,
      title: "Keep this database?",
      texts: question.texts,
      buttons: BOTH_BUTTONS,
    });
  });

  it("shows the ended page when the click came too late", async () => {
    const page = await read(await open("?notice=ended"));
    expect(page).toMatchObject({
      status: 200,
      title: NEWER_EMAIL,
      notice: undefined,
      buttons: ["decline: This wasn't me"],
    });
  });

  it.each(["", "kept", "declined", "link_not_valid", "Closed", "constructor", "<b>hi</b>"])(
    "is only one of the known ones, so nothing is said about %j",
    async (notice) => {
      const { html: plain } = await read(await open());
      const { html } = await read(await open(`?notice=${encodeURIComponent(notice)}`));
      const withoutNonce = (page: string) => page.replace(/nonce="[^"]+"/, "");
      expect(withoutNonce(html)).toBe(withoutNonce(plain));
    }
  );
});

describe(`the page after "This wasn't me"`, () => {
  /** Presses the button, then opens the page it leads to. */
  async function decline(answer: string, view: unknown) {
    worker.declineKeepLink.mockResolvedValue(answer);
    worker.readKeepLink.mockResolvedValue(view);
    const { headers } = await press("decline");
    return read(await open(new URL(headers.get("location")!).search));
  }

  it.each([
    ["open", OPEN, "Keep this database?", BOTH_BUTTONS],
    ["ended", { state: "ended" }, NEWER_EMAIL, ["decline: This wasn't me"]],
  ])("says that it didn't work, and can be pressed again: %s", async (_, view, title, buttons) => {
    expect(await decline("try_again", view)).toMatchObject({
      status: 200,
      title,
      notice: DECLINE_AGAIN,
      buttons,
    });
  });

  it("asks for one more click when it only worked for the address", async () => {
    expect(await decline("try_again", { state: "declined" })).toMatchObject({
      status: 200,
      title: TRY_AGAIN,
      notice: undefined,
      texts: [
        "We removed your address from this request, but we couldn't finish yet. Please press the button once more.",
      ],
      buttons: ["decline: This wasn't me"],
      links: [],
    });
    expect(await decline("declined", { state: "declined" })).toMatchObject({
      title: "Thanks, we've stopped it",
      buttons: [],
    });
  });

  it.each([
    ["open", OPEN, "Keep this database?"],
    ["kept", { state: "kept" }, "It's yours"],
  ])("says who to write to when somebody has kept the database: %s", async (_, view, title) => {
    const page = await decline("kept", view);
    expect(page).toMatchObject({ status: 200, title, notice: ALREADY_KEPT });
    expect(page.links).toContain(SUPPORT);
  });

  it("says nothing about a click on Keep it that worked", async () => {
    worker.readKeepLink.mockResolvedValue({ state: "kept" });
    const { headers } = await press("keep");
    const page = await read(await open(new URL(headers.get("location")!).search));
    expect(page).toMatchObject({ title: "It's yours", notice: undefined });
  });
});

describe("opening the page", () => {
  it("decides nothing", async () => {
    const queries = ["", "?action=keep", "?action=decline", ...NOTICES.map((name) => `?notice=${name}`)];
    for (const query of queries) {
      await open(query);
    }
    expect(worker.readKeepLink).toHaveBeenCalledTimes(queries.length);
    expect(worker.confirmKeepLink).not.toHaveBeenCalled();
    expect(worker.declineKeepLink).not.toHaveBeenCalled();
  });

  it("answers HEAD with the headers of the page alone, and asks nobody", async () => {
    const head = HEAD();
    expect(getCloudflareContext).not.toHaveBeenCalled();
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const withoutNonce = (headers: Headers) =>
      [...headers].map(([name, value]) => [name, value.replace(/nonce-[\w-]+/, "nonce")]);
    expect(withoutNonce(head.headers)).toEqual(withoutNonce((await open()).headers));
  });

  it("sends headers that keep the page out of caches, frames and search engines", async () => {
    const response = await open();
    const nonce = /<style nonce="([\w-]{36})">/.exec(await response.text())![1]!;
    expect(Object.fromEntries(response.headers)).toEqual({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "cross-origin-opener-policy": "same-origin",
      "referrer-policy": "strict-origin",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "x-robots-tag": "noindex",
    });
    expect((await open()).headers.get("content-security-policy")).not.toContain(nonce);
  });

  it("is not for search engines", () => {
    expect(robots().rules).toMatchObject({ disallow: ["/web/", "/api/", "/keep/"] });
  });
});

describe("a click", () => {
  const NOTICED = ["try_again", "workspace_limit", "account_unavailable", "closed", "ended"];
  const answers = (others: Record<string, string> = {}) =>
    [...NOTICED, "kept", "declined", "link_not_valid", "a_state_from_the_future"].map((state) => {
      const notice = others[state] ?? (NOTICED.includes(state) ? state : undefined);
      return [state, notice ? `${PATH}?notice=${notice}` : PATH] as const;
    });

  it.each(answers())("on Keep it that ends with %s goes to %s", async (state, location) => {
    worker.confirmKeepLink.mockResolvedValue(state);
    const response = await press("keep", { query: "?notice=closed" });

    expect(worker.confirmKeepLink).toHaveBeenCalledExactlyOnceWith(TOKEN);
    expect(worker.declineKeepLink).not.toHaveBeenCalled();
    expect(worker.readKeepLink).not.toHaveBeenCalled();
    expect(response.status).toBe(303);
    expect(await response.text()).toBe("");
    expect(Object.fromEntries(response.headers)).toEqual({
      location: `${ORIGIN}${location}`,
      "cache-control": "no-store",
      "referrer-policy": "strict-origin",
    });
  });

  it.each(
    answers({ try_again: "decline_again", kept: "already_kept" })
  )("on This wasn't me that ends with %s goes to %s", async (state, location) => {
    worker.declineKeepLink.mockResolvedValue(state);
    const response = await press("decline");

    expect(worker.declineKeepLink).toHaveBeenCalledExactlyOnceWith(TOKEN);
    expect(worker.confirmKeepLink).not.toHaveBeenCalled();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}${location}`);
  });

  it("waits for an account and a move that take 50 seconds", async () => {
    vi.useFakeTimers();
    try {
      worker.confirmKeepLink.mockReturnValue(
        new Promise((resolve) => setTimeout(() => resolve("kept"), 50_000))
      );
      const response = press("keep");
      await vi.advanceTimersByTimeAsync(50_000);
      expect((await response).headers.get("location")).toBe(`${ORIGIN}${PATH}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["another action", { body: new URLSearchParams({ action: "delete" }) }],
    ["no action", { body: new URLSearchParams({ keep: "1" }) }],
    ["a body that is not a form", { body: '{"action":"keep"}' }],
    ["an empty body", { body: "" }],
  ])("with %s goes back to the page and asks nothing", async (_, options) => {
    const response = await press("keep", options);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}${PATH}`);
    expect(worker.confirmKeepLink).not.toHaveBeenCalled();
    expect(worker.declineKeepLink).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string | null>]>([
    ["another site", { origin: "https://example.com", "sec-fetch-site": "cross-site" }],
    ["another site in an old browser", { origin: "https://example.com", "sec-fetch-site": null }],
    ["the same host without TLS", { origin: "http://create-db.prisma.io" }],
    ["a page without an origin", { origin: "null" }],
    ["a client that sends no origin", { origin: null }],
    ["a cross-site request with our origin", { "sec-fetch-site": "cross-site" }],
    ["another prisma.io site", { "sec-fetch-site": "same-site" }],
  ])("from %s is refused, and nothing is asked", async (_, headers) => {
    for (const action of ["keep", "decline"]) {
      const response = await press(action, { headers });
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("Forbidden");
    }
    expect(getCloudflareContext).not.toHaveBeenCalled();
  });

  it("from a browser that does not send Sec-Fetch-Site works", async () => {
    await press("keep", { headers: { "sec-fetch-site": null } });
    expect(worker.confirmKeepLink).toHaveBeenCalledTimes(1);
  });
});

describe("without an answer from the create-db worker", () => {
  const down = async () => {
    throw new Error(`No answer about ${TOKEN}`);
  };

  it.each([
    ["a failed call", { readKeepLink: down, confirmKeepLink: down, declineKeepLink: down }],
    ["an older one without the methods", {}],
    ["no binding", undefined],
  ])("asks to try again: %s", async (_, createDbWorker) => {
    contextWith({ CREATE_DB_WORKER: createDbWorker, KEEP_PAGE_RATE_LIMITER: { limit } });

    expect(await read(await open())).toMatchObject({ status: 503, title: TRY_AGAIN, buttons: [] });
    for (const [action, notice] of [["keep", "try_again"], ["decline", "decline_again"]] as const) {
      const response = await press(action);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(`${ORIGIN}${PATH}?notice=${notice}`);
    }
    // The same words each time, without the link.
    expect(consoleError.mock.calls).toEqual(
      Array(3).fill(["The create-db worker did not answer the keep page"])
    );
  });
});

describe("the limit per caller", () => {
  const keyOf = async (address: string) => {
    limit.mockClear();
    await open("", { "cf-connecting-ip": address });
    return limit.mock.calls[0]![0].key as string;
  };

  it.each([
    ["an IPv4 address", "203.0.113.7", "keep:203.0.113.7"],
    ["the same address written as IPv6", "::ffff:203.0.113.7", "keep:203.0.113.7"],
    ["the same in capitals", "::FFFF:203.0.113.7", "keep:203.0.113.7"],
    ["the network of an IPv6 address", "2001:db8:85a3:12:0:8a2e:370:7334", "keep:2001:db8:85a3:12::/64"],
    ["another address in that network", "2001:db8:85a3:12::1", "keep:2001:db8:85a3:12::/64"],
    ["the same with zeros and capitals", "2001:0DB8:85A3:0012::", "keep:2001:db8:85a3:12::/64"],
    ["a network with zeros in it", "2001:db8::1", "keep:2001:db8:0:0::/64"],
    ["zeros left out in the middle", "2001::12:8a2e:370:7334:1:2", "keep:2001:0:12:8a2e::/64"],
  ])("counts %s", async (_, address, key) => {
    expect(await keyOf(address)).toBe(key);
  });

  it("counts opening the page and a click alike, and never by the link", async () => {
    await open();
    await press("keep");
    await press("something else");
    expect(limit.mock.calls).toEqual(Array(3).fill([{ key: `keep:${CALLER}` }]));
  });

  it.each([
    ["too many calls", () => limit.mockResolvedValue({ success: false }), 429, "60"],
    ["a limiter that fails", () => limit.mockRejectedValue(new Error("down")), 503, null],
    ["no limiter", () => contextWith({ CREATE_DB_WORKER: worker }), 503, null],
  ])("asks nothing with %s", async (_, arrange, status, retryAfter) => {
    arrange();
    for (const response of [await open(), await press("keep"), await press("decline")]) {
      expect(response.headers.get("retry-after")).toBe(retryAfter);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await read(response)).toMatchObject({ status, title: TRY_AGAIN, buttons: [] });
    }
    for (const method of Object.values(worker)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it("is set in wrangler.jsonc, without which the page never opens", () => {
    const file = new URL("../wrangler.jsonc", import.meta.url);
    const config = readFileSync(file, "utf8").replace(/\s/g, "");
    expect(config).toContain(
      '{"name":"KEEP_PAGE_RATE_LIMITER","type":"ratelimit","namespace_id":"1010","simple":{"limit":20,"period":60,},}'
    );
  });
});

describe("what leaves this worker", () => {
  it("never names the link, the project or the connection string, but for the way back to the page", async () => {
    const PROJECT = "proj_cmsecret0123456789";
    const CONNECTION_STRING = "postgresql://user:secret@db.prisma.io:5432/postgres";
    // Far more than the real one says.
    const details = { projectId: PROJECT, connectionString: CONNECTION_STRING };
    const failure = new Error(`${TOKEN} ${PROJECT} ${CONNECTION_STRING}`);
    const consoles = (["debug", "error", "info", "log", "warn"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => {})
    );
    const seen: string[] = [];
    const keep = async (response: Response) => {
      const { location, ...headers } = Object.fromEntries(response.headers);
      if (location) expect(location.replace(/\?notice=\w+$/, "")).toBe(`${ORIGIN}${PATH}`);
      seen.push(JSON.stringify(headers), await response.text());
    };

    worker.readKeepLink.mockResolvedValue({ ...OPEN, ...details });
    await keep(await open());
    await keep(HEAD());
    await keep(await press("keep"));
    worker.readKeepLink.mockResolvedValue({ state: "kept", ...details });
    await keep(await open());
    await keep(await press("decline"));
    await keep(await press("keep", { headers: { origin: null } }));

    worker.readKeepLink.mockRejectedValue(failure);
    worker.confirmKeepLink.mockRejectedValue(failure);
    worker.declineKeepLink.mockRejectedValue(failure);
    await keep(await open());
    await keep(await press("keep"));
    await keep(await press("decline"));
    limit.mockRejectedValue(failure);
    await keep(await open());

    const logged = consoles.flatMap((spy) => spy.mock.calls.flat()).map(String);
    expect(logged).toHaveLength(3);
    const everything = [...seen, ...logged].join("\n");
    expect(everything).toContain("It's yours");
    for (const secret of [TOKEN, PROJECT, CONNECTION_STRING, "secret"]) {
      expect(everything).not.toContain(secret);
    }
  });
});
