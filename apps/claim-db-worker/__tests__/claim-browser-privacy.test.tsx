import React from "react";
import { gunzipSync } from "node:zlib";
import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PageViewTracker } from "@/components/PageViewTracker";
import {
  CLAIM_BUTTON_CLICKED_EVENT,
  CLAIM_PAGE_VIEWED_CLIENT_EVENT,
  CLAIM_SUCCESS_PAGE_VIEWED_EVENT,
  captureClientEvent,
} from "@/lib/analytics-browser";

vi.mock("next/navigation", () => ({
  usePathname: () => location.pathname,
  useSearchParams: () => new URLSearchParams(location.search),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState({}, "", "/");
  Reflect.deleteProperty(navigator, "sendBeacon");
});

async function decodeBeacon(body: Blob) {
  const bytes = Buffer.from(await body.arrayBuffer());
  if (bytes[0] === 0x1f) return JSON.parse(gunzipSync(bytes).toString());
  const data = new URLSearchParams(bytes.toString()).get("data");
  return JSON.parse(
    data ? Buffer.from(data, "base64").toString() : bytes.toString()
  );
}

it("sends only approved fields through the installed PostHog SDK, including on unload", async () => {
  // Install every transport stub before importing the SDK. It caches fetch.
  const fetchMock = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
  const xhr = vi
    .spyOn(XMLHttpRequest.prototype, "send")
    .mockImplementation(() => {});
  const beacon = vi.fn<(url: string, data: Blob) => boolean>(() => true);
  Object.defineProperty(navigator, "sendBeacon", {
    configurable: true,
    value: beacon,
  });
  vi.spyOn(document, "referrer", "get").mockReturnValue(
    "https://site.invalid/api/auth/callback?code=private-code&state=private-state"
  );
  localStorage.setItem("create_db:distinct_id", "private@example.invalid");
  history.replaceState(
    {},
    "",
    "/claim?projectID=abc&utm_source=private%40example.invalid"
  );
  const config = { key: "phc_local", host: "https://analytics.invalid" };
  const fields = {
    "project-id": "abc",
    extra: "private",
    $set: { token: "private" },
  };
  await captureClientEvent(config, CLAIM_PAGE_VIEWED_CLIENT_EVENT, fields);
  await captureClientEvent(config, CLAIM_BUTTON_CLICKED_EVENT, fields, {
    beacon: true,
  });
  history.replaceState(
    {},
    "",
    "/success?projectID=abc&workspaceId=private&databaseId=private"
  );
  await captureClientEvent(config, CLAIM_SUCCESS_PAGE_VIEWED_EVENT, fields);
  await captureClientEvent(config, CLAIM_SUCCESS_PAGE_VIEWED_EVENT, {
    "project-id": "private@example.invalid",
  });
  window.dispatchEvent(new PageTransitionEvent("pagehide"));

  expect(xhr).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(beacon).toHaveBeenCalledTimes(2);
  const events = (
    await Promise.all(
      beacon.mock.calls.map(async ([url, body]) => {
        expect(url).toMatch(/^https:\/\/analytics\.invalid\//);
        expect(url).not.toMatch(/private|callback|utm_source/);
        const payload = await decodeBeacon(body);
        expect(payload).toEqual({
          api_key: config.key,
          batch: expect.any(Array),
          sent_at: expect.any(String),
        });
        return payload.batch;
      })
    )
  ).flat();
  expect(events.map(({ event }) => event)).toEqual([
    CLAIM_BUTTON_CLICKED_EVENT,
    CLAIM_PAGE_VIEWED_CLIENT_EVENT,
    CLAIM_SUCCESS_PAGE_VIEWED_EVENT,
  ]);
  for (const data of events) {
    expect(Object.keys(data)).toEqual(
      expect.arrayContaining(["uuid", "event", "properties"])
    );
    expect(
      Object.keys(data).filter(
        (key) =>
          !["uuid", "timestamp", "offset", "event", "properties"].includes(key)
      )
    ).toEqual([]);
    expect(data.properties).toEqual({
      token: config.key,
      distinct_id: "claim-db-worker",
      $process_person_profile: false,
      "project-id": "proj_abc",
      "claim-message-variant": "final",
    });
  }
});

it("keeps query strings and callback referrers out of the separate page tracker", () => {
  const fetchMock = vi.fn<
    (url: string, init: RequestInit) => Promise<Response>
  >(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(document, "referrer", "get").mockReturnValue(
    "https://site.invalid/api/auth/callback?code=private-code&state=private-state"
  );
  localStorage.setItem("create_db:distinct_id", "private@example.invalid");
  history.replaceState({}, "", "/error?details=private&acq_source=google");
  render(
    <React.StrictMode>
      <PageViewTracker />
    </React.StrictMode>
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe("/api/analytics");
  expect(init.referrerPolicy).toBe("no-referrer");
  expect(JSON.parse(String(init.body))).toEqual({
    event: "create_db:claim_page_viewed",
    properties: {
      path: "/error",
      distinct_id: "claim-db-worker",
      "acq-source": "google",
      "first-acq-source": "google",
    },
  });
});
