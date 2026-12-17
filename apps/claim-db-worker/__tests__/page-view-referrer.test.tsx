import { describe, it, expect, beforeEach, vi } from "vitest";
import { render } from "@testing-library/react";

const nav = vi.hoisted(() => ({ pathname: "/", search: "" }));
const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("@/lib/analytics-client", () => ({
  sendAnalyticsEvent: (_event: string, properties: Record<string, unknown>) => {
    sent.push(properties);
    return Promise.resolve();
  },
}));

describe("PageViewTracker", () => {
  beforeEach(() => {
    window.localStorage.clear();
    sent.length = 0;
    vi.resetModules();
  });

  it("reads the referrer on the first page view only", async () => {
    Object.defineProperty(document, "referrer", {
      value: "https://www.google.com/",
      configurable: true,
    });
    const { PageViewTracker } = await import("../components/PageViewTracker");
    const { rerender } = render(<PageViewTracker />);
    expect(sent.at(-1)?.["acq-source"]).toBe("google");

    // A newer touch arrives in another tab; a client-side navigation here
    // must not pull the last touch back to the landing's referrer.
    window.localStorage.setItem(
      "create_db:acq_source",
      JSON.stringify({ first: "google", last: "chatgpt" })
    );
    nav.pathname = "/web/connect";
    rerender(<PageViewTracker />);
    expect(sent.at(-1)?.["acq-source"]).toBe("chatgpt");
    expect(sent.at(-1)?.["first-acq-source"]).toBe("google");
  });
});
