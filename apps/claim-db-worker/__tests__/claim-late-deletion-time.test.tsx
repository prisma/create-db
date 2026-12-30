// A claim page that the server rendered without a deletion time asks
// /api/status for it once, and shows it if there is one, or that the database
// was claimed or deleted already.
import React, { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { usePathname, useSearchParams } from "next/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaimContent } from "../app/claim/ClaimContent";

const posthogMock = vi.hoisted(() => ({ init: vi.fn(), capture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: posthogMock }));
vi.mock("next/navigation", () => {
  const router = { push: vi.fn() };
  return {
    useRouter: () => router,
    usePathname: vi.fn(),
    useSearchParams: vi.fn(),
  };
});

const HOUR = 60 * 60 * 1000;
const SERVER_TIME = Date.UTC(2026, 9, 30, 10, 48, 58);
const DELETION_DATE = "2026-10-30T12:48:58Z";
const FALLBACK = "*Deleted 72 hours after creation or sooner unless you claim it.";
const EXACT = "*Deleted on 2026-10-30 12:48 UTC (in 2 h) unless you claim it.";

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function answer(
  body: unknown = { state: "unclaimed", deletionDate: DELETION_DATE },
  {
    status = 200,
    date = new Date(SERVER_TIME).toUTCString(),
  }: { status?: number; date?: string | null } = {}
) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: date === null ? {} : { Date: date },
  });
}

/** A request without an answer, which fails when it is aborted, as fetch does. */
const pending = (_: string, { signal }: RequestInit) =>
  new Promise<Response>((_, reject) =>
    signal!.addEventListener("abort", () => reject(signal!.reason))
  );

function visit(query: string, pathname = "/claim") {
  vi.mocked(usePathname).mockReturnValue(pathname);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as unknown as ReturnType<typeof useSearchParams>
  );
}

const notice = () => document.querySelector("section p:last-child")?.textContent;
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

let consoleError: ReturnType<typeof vi.spyOn>;
const unhandled = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ now: SERVER_TIME });
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset().mockImplementation(async () => answer());
  posthogMock.capture.mockClear();
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  process.on("unhandledRejection", unhandled);
  visit("projectID=proj_a");
});

afterEach(() => {
  cleanup();
  process.off("unhandledRejection", unhandled);
  expect(unhandled).not.toHaveBeenCalled();
  expect(consoleError).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  consoleError.mockRestore();
});

describe("claim page rendered without a deletion time", () => {
  it.each([
    ["timed out", {}],
    ["found no time", { state: "unclaimed" as const, renderedAt: SERVER_TIME }],
    ["failed", { state: "unknown" as const, renderedAt: SERVER_TIME }],
  ])("shows the exact time when the server's lookup %s", async (_, props) => {
    render(<ClaimContent {...props} />);
    expect(notice()).toBe(FALLBACK);

    await wait(0);
    expect(notice()).toBe(EXACT);
    expect(document.querySelector("time")).toHaveAttribute(
      "datetime",
      "2026-10-30T12:48:58.000Z"
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/status?projectID=proj_a");
  });

  it("asks once, in strict mode and after re-renders too", async () => {
    const page = () => (
      <StrictMode>
        <ClaimContent />
      </StrictMode>
    );
    const { rerender } = render(page());
    await wait(0);
    rerender(page());
    await wait(60_000);

    expect(notice()).toBe(EXACT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("encodes the project id", async () => {
    visit("projectID=a%26b%3D%2Fc%20d");
    render(<ClaimContent />);
    await wait(0);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "/api/status?projectID=a%26b%3D%2Fc%20d"
    );
  });

  it("does not show one database's time for another", async () => {
    const { rerender } = render(<ClaimContent />);
    await wait(0);
    expect(notice()).toBe(EXACT);

    fetchMock.mockImplementation(pending);
    visit("projectID=proj_b");
    rerender(<ClaimContent />);
    expect(notice()).toBe(FALLBACK);
  });

  it("keeps the button usable while it waits, and in place when the time comes", async () => {
    let resolve!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<ClaimContent />);
    await wait(0);
    const button = screen.getByRole("button", { name: "Claim database" });
    expect(button).toBeEnabled();

    await act(async () => resolve(answer()));
    expect(notice()).toBe(EXACT);
    expect(screen.getByRole("button", { name: "Claim database" })).toBe(button);
    expect(button).toBeEnabled();
  });

  it("starts sign-in on a click while the request is still open", async () => {
    fetchMock.mockImplementation((url, init) =>
      url === "/api/auth/url" ? new Promise(() => {}) : pending(url, init)
    );
    render(<ClaimContent />);
    await wait(0);
    fireEvent.click(screen.getByRole("button", { name: "Claim database" }));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/status?projectID=proj_a",
      "/api/auth/url",
    ]);
  });

  it("leaves the button disabled when the time comes after a click", async () => {
    let resolve!: (response: Response) => void;
    fetchMock.mockImplementation((url) =>
      url === "/api/auth/url"
        ? new Promise(() => {})
        : new Promise((r) => (resolve = r))
    );
    render(<ClaimContent />);
    await wait(0);
    const button = screen.getByRole("button", { name: "Claim database" });
    fireEvent.click(button);

    await act(async () => resolve(answer()));
    expect(notice()).toBe(EXACT);
    expect(button).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not ask again when the back button restores the page", async () => {
    render(<ClaimContent />);
    await wait(0);
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    await wait(10_000);
    expect(notice()).toBe(EXACT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not announce the change", async () => {
    render(<ClaimContent />);
    await wait(0);
    expect(notice()).toBe(EXACT);
    expect(
      document.querySelector("[aria-live], [role=status], [role=alert]")
    ).toBeNull();
  });

  it("sends the same view event as before, once", async () => {
    render(
      <ClaimContent
        analytics={{ key: "phc_late", host: "https://proxyhog.example.com" }}
      />
    );
    await wait(0);
    await vi.waitFor(() => expect(posthogMock.capture).toHaveBeenCalled());
    await wait(1000);
    expect(notice()).toBe(EXACT);
    expect(posthogMock.capture.mock.calls).toEqual([
      [
        "create_db:claim_page_viewed_client",
        { "project-id": "proj_a", "claim-message-variant": "final" },
      ],
    ]);
  });
});

describe("the clock behind the time left", () => {
  it.each([
    ["five hours ahead", 5],
    ["a day behind", -24],
  ])("is the response's, not a browser clock %s", async (_, hours) => {
    vi.setSystemTime(SERVER_TIME + hours * HOUR);
    render(<ClaimContent />);
    await wait(0);
    expect(notice()).toBe(EXACT);
  });

  it("is the response's, not the time the page was rendered", async () => {
    render(<ClaimContent state="unclaimed" renderedAt={SERVER_TIME - HOUR} />);
    await wait(0);
    expect(notice()).toBe(EXACT);
  });

  it.each([
    ["no Date header", null],
    ["a Date header that is not a time", "soon"],
  ])("is missing for a response with %s, which changes nothing", async (_, date) => {
    fetchMock.mockResolvedValue(answer(undefined, { date }));
    render(<ClaimContent />);
    await wait(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(notice()).toBe(FALLBACK);
  });
});

describe("sends no request", () => {
  const known = { state: "unclaimed" as const, deletionDate: DELETION_DATE };

  it.each<
    [string, string, string, React.ComponentProps<typeof ClaimContent>]
  >([
    [
      "when the server gave a deletion time",
      "projectID=proj_a",
      "/claim",
      { ...known, renderedAt: SERVER_TIME },
    ],
    [
      "when the server gave a deletion time that has passed",
      "projectID=proj_a",
      "/claim",
      { ...known, renderedAt: SERVER_TIME + 3 * HOUR },
    ],
    [
      "when the server said that the database was claimed",
      "projectID=proj_a",
      "/claim",
      { state: "claimed_or_deleted", outcome: "claimed" },
    ],
    [
      "when the server said that the database was deleted",
      "projectID=proj_a",
      "/claim",
      { state: "claimed_or_deleted", outcome: "deleted" },
    ],
    ["without a project id", "", "/claim", {}],
    ["with an empty project id", "projectID=", "/claim", {}],
    ["on a test page", "projectID=proj_a", "/test/claim", {}],
    ["on a test page without a project id", "", "/test/claim", {}],
  ])("%s", async (_, query, pathname, props) => {
    visit(query, pathname);
    render(<ClaimContent {...props} />);
    await wait(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("without a usable answer", () => {
  it.each<[string, () => Promise<Response>]>([
    ["429", async () => answer({ error: "rate_limited" }, { status: 429 })],
    ["503", async () => answer({ state: "unknown" }, { status: 503 })],
    ["an error status with a time in it", async () => answer(undefined, { status: 500 })],
    ["bad JSON", async () => answer("<!DOCTYPE html>")],
    ["JSON that is not an object", async () => answer("null")],
    ["no time", async () => answer({ state: "unclaimed" })],
    ["a time that is not one", async () => answer({ state: "unclaimed", deletionDate: 5 })],
    [
      "a time that has passed",
      async () => answer({ state: "unclaimed", deletionDate: "2026-10-30T10:48:57Z" }),
    ],
    ["a network error", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("keeps the general text and does not retry after %s", async (_, respond) => {
    fetchMock.mockImplementation(respond);
    render(<ClaimContent />);
    await wait(60_000);
    expect(notice()).toBe(FALLBACK);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after three seconds", async () => {
    fetchMock.mockImplementation(pending);
    render(<ClaimContent />);
    await wait(2999);
    const signal = fetchMock.mock.calls[0]![1].signal!;
    expect(signal.aborted).toBe(false);
    await wait(1);
    expect(signal.aborted).toBe(true);
    await wait(60_000);
    expect(notice()).toBe(FALLBACK);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("a database that turns out to be claimed or deleted", () => {
  const CLAIMED = "This database is already claimed. Open the Console";
  const DELETED = "This database was deleted. Sign in to create a new one.";
  const UNKNOWN = "This database may already be claimed or expired. Sign in to check.";
  const MAY_BE = "This database may already be claimed or expired";

  it.each([
    ["claimed", { outcome: "claimed" }, CLAIMED],
    ["deleted", { outcome: "deleted" }, DELETED],
    ["one of the two", {}, UNKNOWN],
    ["something this page does not know", { outcome: "moved" }, UNKNOWN],
    ["claimed, with a time by mistake", { outcome: "claimed", deletionDate: DELETION_DATE }, CLAIMED],
  ])("says so in the notice, and keeps the button: %s", async (_, body, text) => {
    // Needs no clock, so a missing Date header does not matter.
    fetchMock.mockResolvedValue(
      answer({ state: "claimed_or_deleted", ...body }, { date: null })
    );
    render(<ClaimContent />);
    const button = screen.getByRole("button", { name: "Claim database" });
    expect(notice()).toBe(FALLBACK);

    await wait(10_000);
    expect(notice()).toBe(`*${text}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Claim database" })).toBe(button);
    expect(button).toBeEnabled();
    expect(document.querySelector("time")).toBeNull();
  });

  it.each([
    ["claimed", { outcome: "claimed" }, CLAIMED, "Already claimed"],
    ["deleted", { outcome: "deleted" }, DELETED, "This database was deleted"],
    ["still not known", {}, "Or create a new database with npx create-db@latest", MAY_BE],
  ])("says which of the two when the server could not: %s", async (_, body, text, heading) => {
    fetchMock.mockResolvedValue(answer({ state: "claimed_or_deleted", ...body }));
    render(<ClaimContent state="claimed_or_deleted" />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName(MAY_BE);
    const button = screen.getByRole("button", { name: "Sign in to check" });
    expect(notice()).toBe("Or create a new database with npx create-db@latest");

    await wait(10_000);
    expect(notice()).toBe(text);
    expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName(heading);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Sign in to check" })).toBe(button);
    expect(button).toBeEnabled();
  });

  it("links a claimed one to the Console", async () => {
    fetchMock.mockResolvedValue(answer({ state: "claimed_or_deleted", outcome: "claimed" }));
    render(<ClaimContent />);
    await wait(0);
    expect(screen.getByRole("link", { name: "Open the Console" })).toHaveAttribute(
      "href",
      "https://console.prisma.io/"
    );
  });

  it("says so on the page with every sign-up option too", async () => {
    fetchMock.mockResolvedValue(answer({ state: "claimed_or_deleted", outcome: "deleted" }));
    render(<ClaimContent variant="sign-up-options" />);
    await wait(0);
    expect(screen.getByText("This database was deleted.").parentElement).toHaveTextContent(DELETED);
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBeEnabled();
    expect(screen.queryByText(/72 hours/)).toBeNull();
  });

  it("does not show one database's state for another", async () => {
    fetchMock.mockResolvedValueOnce(answer({ state: "claimed_or_deleted", outcome: "claimed" }));
    const { rerender } = render(<ClaimContent />);
    await wait(0);
    expect(notice()).toBe(`*${CLAIMED}`);

    fetchMock.mockImplementation(pending);
    visit("projectID=proj_b");
    rerender(<ClaimContent />);
    expect(notice()).toBe(FALLBACK);
  });

  it("sends the same view event as before, once", async () => {
    fetchMock.mockResolvedValue(answer({ state: "claimed_or_deleted", outcome: "claimed" }));
    render(
      <ClaimContent
        analytics={{ key: "phc_gone", host: "https://proxyhog.example.com" }}
      />
    );
    await wait(0);
    await vi.waitFor(() => expect(posthogMock.capture).toHaveBeenCalled());
    await wait(1000);
    expect(posthogMock.capture.mock.calls).toEqual([
      [
        "create_db:claim_page_viewed_client",
        { "project-id": "proj_a", "claim-message-variant": "final" },
      ],
    ]);
  });
});

describe("a page that goes away", () => {
  it("aborts the request", async () => {
    fetchMock.mockImplementation(pending);
    const { unmount } = render(<ClaimContent />);
    await wait(0);
    const signal = fetchMock.mock.calls[0]![1].signal!;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
  });

  it("sends nothing when it goes before the request starts", async () => {
    render(<ClaimContent />).unmount();
    await wait(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
