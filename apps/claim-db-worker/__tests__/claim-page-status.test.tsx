// The claim page's server part (DR-9408): the state lookup before sign-in
// shares the rate limit and never blocks a valid claim.
import { describe, it, expect, vi, beforeEach } from "vitest";

const limit = vi.hoisted(() => vi.fn());
const readProjectStatus = vi.hoisted(() => vi.fn());
const context = vi.hoisted(() => vi.fn());
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: context }));
vi.mock("@/lib/env", () => ({
  getEnv: vi.fn(() => ({
    POSTHOG_API_KEY: "k",
    POSTHOG_PROXY_HOST: "https://proxyhog.example.com",
  })),
}));
vi.mock("@/lib/project-status", () => ({ readProjectStatus }));
vi.mock("@/lib/freebuff", () => ({ freebuffClaimTarget: vi.fn() }));
vi.mock("next/server", () => ({ connection: vi.fn(async () => undefined) }));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "cf-connecting-ip": "203.0.113.9" })),
}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));

const { default: ClaimPage } = await import("../app/claim/page");

type ContentProps = {
  state?: string;
  outcome?: string;
  deletionDate?: string;
  claimLinkEndsAt?: string;
  claimLinkEnded?: boolean;
  renderedAt?: number;
};

/** What the page hands to ClaimContent. */
async function renderedProps(query: Record<string, string>) {
  const element = await ClaimPage({ searchParams: Promise.resolve(query) });
  // <Suspense><ClaimContent state=… /></Suspense>
  return (element.props.children as { props: ContentProps }).props;
}

/** The `state` the page hands to ClaimContent. */
async function renderedState(query: Record<string, string>) {
  return (await renderedProps(query)).state;
}

beforeEach(() => {
  vi.clearAllMocks();
  context.mockReturnValue({ env: { CLAIM_DB_RATE_LIMITER: { limit } } });
  limit.mockResolvedValue({ success: true });
  readProjectStatus.mockResolvedValue({ state: "claimed_or_deleted" });
});

describe("claim page state lookup", () => {
  it("looks the database up once, under the worker's rate limit", async () => {
    await expect(renderedState({ projectID: "proj_a" })).resolves.toBe(
      "claimed_or_deleted"
    );
    expect(limit).toHaveBeenCalledWith({
      key: "GET:203.0.113.9:/claim:status",
    });
    expect(readProjectStatus).toHaveBeenCalledTimes(1);
  });

  it("hands over whether the database was claimed or deleted, when known", async () => {
    readProjectStatus.mockResolvedValue({
      state: "claimed_or_deleted",
      outcome: "deleted",
    });
    await expect(renderedProps({ projectID: "proj_a" })).resolves.toMatchObject({
      state: "claimed_or_deleted",
      outcome: "deleted",
    });
  });

  it("hands over when the claim link ends, and that it has ended", async () => {
    const status = {
      state: "unclaimed",
      deletionDate: "2027-01-28T09:00:00Z",
      claimLinkEndsAt: "2026-12-30T08:15:30Z",
      claimLinkEnded: true,
    };
    readProjectStatus.mockResolvedValue(status);
    await expect(renderedProps({ projectID: "proj_a" })).resolves.toMatchObject(status);
  });

  it("stops waiting for a slow lookup and cancels the request", async () => {
    vi.useFakeTimers();
    try {
      readProjectStatus.mockReturnValueOnce(new Promise(() => {}));
      const result = renderedState({ projectID: "proj_a" });
      await vi.advanceTimersByTimeAsync(350);
      await expect(result).resolves.toBeUndefined();
      expect(readProjectStatus.mock.calls[0][1].aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does no late lookup when the limiter outlasts the deadline", async () => {
    vi.useFakeTimers();
    try {
      limit.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 500))
      );
      const result = renderedState({ projectID: "proj_a" });
      await vi.advanceTimersByTimeAsync(350);
      await expect(result).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(150);
      expect(readProjectStatus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("over the limit, skips the lookup and shows today's page", async () => {
    limit.mockResolvedValue({ success: false });
    await expect(renderedState({ projectID: "proj_a" })).resolves.toBeUndefined();
    expect(readProjectStatus).not.toHaveBeenCalled();
  });

  it("when the limiter itself fails, shows today's page", async () => {
    limit.mockRejectedValue(new Error("binding down"));
    await expect(renderedState({ projectID: "proj_a" })).resolves.toBeUndefined();
    expect(readProjectStatus).not.toHaveBeenCalled();
  });

  it("does no lookup without a project id", async () => {
    await expect(renderedState({})).resolves.toBeUndefined();
    expect(limit).not.toHaveBeenCalled();
    expect(readProjectStatus).not.toHaveBeenCalled();
  });
});

// DR-9407
describe("claim page deletion time", () => {
  it("hands over the deletion time with this worker's clock, read once", async () => {
    readProjectStatus.mockResolvedValue({
      state: "unclaimed",
      deletionDate: "2026-10-30T12:48:58Z",
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1793357338000);
    try {
      await expect(renderedProps({ projectID: "proj_a" })).resolves.toMatchObject({
        state: "unclaimed",
        deletionDate: "2026-10-30T12:48:58Z",
        renderedAt: 1793357338000,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("gives the deletion time lookup the time left before the deadline, less a margin", async () => {
    vi.useFakeTimers();
    try {
      await renderedProps({ projectID: "proj_a" });
      expect(readProjectStatus.mock.calls[0][2]).toBe(300);

      // A limiter that took 120 ms of the page's 350 ms.
      readProjectStatus.mockClear();
      limit.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 120))
      );
      const props = renderedProps({ projectID: "proj_a" });
      await vi.advanceTimersByTimeAsync(120);
      await props;
      expect(readProjectStatus.mock.calls[0][2]).toBe(180);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands over no time when the worker has none for the database", async () => {
    readProjectStatus.mockResolvedValue({ state: "unclaimed" });
    const props = await renderedProps({ projectID: "proj_a" });
    expect(props.state).toBe("unclaimed");
    expect(props.deletionDate).toBeUndefined();
  });

  it("hands over no time when the lookup is skipped or too slow", async () => {
    limit.mockResolvedValue({ success: false });
    await expect(renderedProps({ projectID: "proj_a" })).resolves.toMatchObject({
      state: undefined,
      deletionDate: undefined,
      renderedAt: undefined,
    });

    await expect(renderedProps({})).resolves.toMatchObject({
      deletionDate: undefined,
      renderedAt: undefined,
    });
  });
});
