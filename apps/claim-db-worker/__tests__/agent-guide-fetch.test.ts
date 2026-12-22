// One analytics event per GET of /llms.txt or /SKILL.md, sent by the
// middleware. It names a client family and nothing about the visitor, and it
// can't change or hold back the response.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { NextFetchEvent } from "next/server";
import { config, middleware } from "../middleware";
import {
  AGENT_GUIDE_FETCHED_EVENT,
  AGENT_GUIDE_PATHS,
} from "@/lib/agent-guide-fetch";
import { USER_AGENTS } from "./user-agents";

const env = vi.hoisted(() => ({
  CLAIM_DB_RATE_LIMITER: { limit: async () => ({ success: true }) },
  POSTHOG_API_KEY: "test-key" as string | undefined,
  POSTHOG_PROXY_HOST: "https://analytics.example.test" as string | undefined,
}));
vi.mock("@/lib/env", () => ({ getEnv: () => env }));

const fetchMock = vi.fn();

/** Stands in for Next's fetch event: collects what the Worker would keep
 * running after the response. */
function fetchEvent(refuse = false) {
  const tasks: Promise<unknown>[] = [];
  const waitUntil = vi.fn((task: Promise<unknown>) => {
    if (refuse) throw new Error("waitUntil is not available");
    tasks.push(task);
  });
  return {
    tasks,
    waitUntil,
    asNext: { waitUntil } as unknown as NextFetchEvent,
  };
}

function guideRequest(
  path: string,
  init: { method?: string; headers?: Record<string, string> } = {}
) {
  return new NextRequest(`https://create-db.prisma.io${path}`, init);
}

async function fetchGuide(
  path: string,
  init: { method?: string; headers?: Record<string, string> } = {}
) {
  const event = fetchEvent();
  const response = await middleware(guideRequest(path, init), event.asNext);
  await Promise.all(event.tasks);
  return { response, event };
}

/** What the client receives from the middleware. */
async function seen(response: Response) {
  return {
    status: response.status,
    headers: [...response.headers],
    body: await response.text(),
  };
}

/** The middleware's answer on a path it does nothing for. */
const PASS_THROUGH = {
  status: 200,
  headers: [["x-middleware-next", "1"]],
  body: "",
};

function sentPayloads() {
  return fetchMock.mock.calls.map(([, init]) =>
    JSON.parse((init as RequestInit).body as string)
  );
}

beforeEach(() => {
  env.POSTHOG_API_KEY = "test-key";
  env.POSTHOG_PROXY_HOST = "https://analytics.example.test";
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe.each(AGENT_GUIDE_PATHS)("GET %s", (path) => {
  it.each(USER_AGENTS)(
    "sends one event with the family %s",
    async (family, userAgent) => {
      const { response, event } = await fetchGuide(path, {
        headers: { "user-agent": userAgent },
      });

      expect(await seen(response)).toEqual(PASS_THROUGH);
      expect(event.waitUntil).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][0]).toBe(
        "https://analytics.example.test/e"
      );
      const [payload] = sentPayloads();
      expect(payload).toEqual({
        api_key: "test-key",
        event: AGENT_GUIDE_FETCHED_EVENT,
        distinct_id: "agent-guide",
        properties: {
          path,
          "client-family": family,
          $geoip_disable: true,
          $process_person_profile: false,
        },
        timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      });
    }
  );

  it("sends the family none when there is no User-Agent", async () => {
    await fetchGuide(path);

    expect(sentPayloads().map((p) => p.properties["client-family"])).toEqual([
      "none",
    ]);
  });

  it("keeps everything that could identify the visitor out of the request to PostHog", async () => {
    const privateValues = {
      "user-agent": "private-agent/1.2.3 (private-owner@example.test)",
      "cf-connecting-ip": "203.0.113.77",
      "x-forwarded-for": "203.0.113.78, 198.51.100.9",
      "x-real-ip": "203.0.113.79",
      cookie: "temp_db_info=private-cookie; session=private-session",
      referer: "https://private-referrer.example.test/page",
      authorization: "Bearer private-token",
    };
    await fetchGuide(`${path}?token=private-query&utm_source=private-source`, {
      headers: privateValues,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const sent = JSON.stringify(fetchMock.mock.calls[0]);
    expect(sent).not.toContain("private");
    expect(sent).not.toContain("203.0.113.");
    expect(sent).not.toContain("198.51.100.");
    expect(sentPayloads()[0].properties).toEqual({
      path,
      "client-family": "other",
      $geoip_disable: true,
      $process_person_profile: false,
    });
  });

  it("answers the same when PostHog can't be reached", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    const { response, event } = await fetchGuide(path, {
      headers: { "user-agent": "curl/8.5.0" },
    });

    expect(await seen(response)).toEqual(PASS_THROUGH);
    expect(fetchMock).toHaveBeenCalledOnce();
    await expect(event.tasks[0]).resolves.toBeUndefined();
  });

  it("answers the same when PostHog returns an error", async () => {
    fetchMock.mockResolvedValue(new Response("nope", { status: 500 }));

    const { response, event } = await fetchGuide(path);

    expect(await seen(response)).toEqual(PASS_THROUGH);
    await expect(event.tasks[0]).resolves.toBeUndefined();
  });

  it("answers before PostHog does, and gives up on it after 2 seconds", async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValue(new Promise(() => {}));
    const event = fetchEvent();

    const response = await middleware(guideRequest(path), event.asNext);

    expect(await seen(response)).toEqual(PASS_THROUGH);
    expect(event.waitUntil).toHaveBeenCalledOnce();
    let settled = false;
    void event.tasks[0].then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });

  it("answers the same when the Worker refuses the background task", async () => {
    const event = fetchEvent(true);

    const response = await middleware(guideRequest(path), event.asNext);

    expect(await seen(response)).toEqual(PASS_THROUGH);
    expect(event.waitUntil).toHaveBeenCalledOnce();
  });

  it("answers the same when the request has no fetch event", async () => {
    const response = await middleware(guideRequest(path));

    expect(await seen(response)).toEqual(PASS_THROUGH);
  });

  it("answers the same, and sends nothing, when PostHog is not configured", async () => {
    env.POSTHOG_API_KEY = undefined;
    env.POSTHOG_PROXY_HOST = undefined;

    const { response } = await fetchGuide(path);

    expect(await seen(response)).toEqual(PASS_THROUGH);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["HEAD", "POST", "OPTIONS"])("does not count %s", async (method) => {
    const { response, event } = await fetchGuide(path, { method });

    expect(await seen(response)).toEqual(PASS_THROUGH);
    expect(event.waitUntil).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("other paths", () => {
  it.each([
    "/",
    "/claim",
    "/robots.txt",
    "/llms.txt/",
    "/llms.txt.json",
    "/LLMS.TXT",
    "/skill.md",
    "/docs/llms.txt",
    "/web/create-new",
  ])("does not count GET %s", async (path) => {
    const { response, event } = await fetchGuide(path, {
      headers: { "user-agent": "GPTBot/1.3" },
    });

    expect(await seen(response)).toEqual(PASS_THROUGH);
    expect(event.waitUntil).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it("runs the middleware for both guides", () => {
  expect(config.matcher).toEqual(
    expect.arrayContaining([...AGENT_GUIDE_PATHS])
  );
});

it("refuses the event on the public analytics route", async () => {
  const { POST } = await import("../app/api/analytics/route");

  const response = await POST(
    new NextRequest("https://create-db.prisma.io/api/analytics", {
      method: "POST",
      body: JSON.stringify({
        event: AGENT_GUIDE_FETCHED_EVENT,
        properties: { path: "/llms.txt", "client-family": "gptbot" },
      }),
    })
  );

  expect(response.status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("still accepts other events on the public analytics route", async () => {
  const { POST } = await import("../app/api/analytics/route");

  const response = await POST(
    new NextRequest("https://create-db.prisma.io/api/analytics", {
      method: "POST",
      body: JSON.stringify({ event: "create_db:command_copied" }),
    })
  );

  expect(response.status).toBe(200);
  expect(sentPayloads().map((p) => p.event)).toEqual([
    "create_db:command_copied",
  ]);
});
