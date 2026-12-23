// The claim page with the real status lookup behind it: a create-db worker
// that is slow to say when the database is deleted costs the page that time,
// never the database's state.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const limit = vi.hoisted(() => vi.fn());
const getDeletionDate = vi.hoisted(() => vi.fn());
const context = vi.hoisted(() => vi.fn());
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: context }));
vi.mock("@/lib/env", () => ({
  getEnv: vi.fn(() => ({
    INTEGRATION_TOKEN: "integration-token",
    POSTHOG_API_KEY: "k",
    POSTHOG_PROXY_HOST: "https://proxyhog.example.com",
  })),
}));
vi.mock("@/lib/freebuff", () => ({ freebuffClaimTarget: vi.fn() }));
vi.mock("next/server", () => ({ connection: vi.fn(async () => undefined) }));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "cf-connecting-ip": "203.0.113.9" })),
}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const { default: ClaimPage } = await import("../app/claim/page");

type ContentProps = { state?: string; deletionDate?: string };

/** What the page hands to ClaimContent, and whether it has done so yet. */
function render() {
  const page = { props: undefined as ContentProps | undefined };
  const done = ClaimPage({
    searchParams: Promise.resolve({ projectID: "proj_a" }),
  }).then((element) => {
    page.props = (element.props.children as { props: ContentProps }).props;
  });
  return { page, done };
}

const after = <T,>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  context.mockReturnValue({
    env: {
      CLAIM_DB_RATE_LIMITER: { limit },
      CREATE_DB_WORKER: { getDeletionDate },
    },
  });
  // The limiter takes 120 ms and the state lookup another 80 ms.
  limit.mockImplementation(() => after(120, { success: true }));
  mockFetch.mockImplementation(() => after(80, { ok: true, status: 200 }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("claim page with a slow deletion time", () => {
  it("keeps the state when the deletion time never comes", async () => {
    getDeletionDate.mockReturnValue(new Promise(() => {}));
    const { page, done } = render();

    await vi.advanceTimersByTimeAsync(299);
    expect(page.props).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(page.props).toMatchObject({
      state: "unclaimed",
      deletionDate: undefined,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows a deletion time that comes before the margin", async () => {
    getDeletionDate.mockImplementation(() => after(170, "2026-10-30T12:48:58Z"));
    const { page, done } = render();

    await vi.advanceTimersByTimeAsync(290);
    await done;
    expect(page.props).toMatchObject({
      state: "unclaimed",
      deletionDate: "2026-10-30T12:48:58Z",
    });
  });

  it("has neither when the state itself is too slow", async () => {
    mockFetch.mockImplementation(() => new Promise(() => {}));
    getDeletionDate.mockResolvedValue("2026-10-30T12:48:58Z");
    const { page, done } = render();

    await vi.advanceTimersByTimeAsync(350);
    await done;
    expect(page.props).toMatchObject({
      state: undefined,
      deletionDate: undefined,
    });
  });
});
