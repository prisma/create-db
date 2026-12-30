// The claim page of a database that somebody asked to keep by email: until when
// its claim link works, and what the page says after that.
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useSearchParams } from "next/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaimContent } from "../app/claim/ClaimContent";

const posthogMock = vi.hoisted(() => ({ init: vi.fn(), capture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: posthogMock }));
vi.mock("next/navigation", () => {
  const router = { push: vi.fn() };
  return {
    useRouter: () => router,
    usePathname: () => "/claim",
    useSearchParams: vi.fn(),
  };
});

type Props = React.ComponentProps<typeof ClaimContent>;

const SERVER_TIME = Date.UTC(2026, 11, 29, 12, 0, 0);
const DELETION_DATE = "2027-01-28T09:00:00Z";
const LINK_END = "2026-12-30T08:15:30Z";
const BEFORE: Props = {
  state: "unclaimed",
  deletionDate: DELETION_DATE,
  claimLinkEndsAt: LINK_END,
  renderedAt: SERVER_TIME,
};
const AFTER: Props = { ...BEFORE, claimLinkEndsAt: "2026-12-29T08:15:30Z", claimLinkEnded: true };

const VARIANTS = [
  ["button", "Claim your database*", ["Claim database"]],
  [
    "sign-up-options",
    "Sign up to keep your database",
    ["Continue with Google", "Continue with GitHub", "Sign up with email", "Log in"],
  ],
] as const;

const fetchMock = vi.fn();
const answer = (body: unknown) =>
  fetchMock.mockImplementation(async () =>
    Response.json(body, { headers: { Date: new Date(SERVER_TIME).toUTCString() } })
  );

const visit = (query: string) =>
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as unknown as ReturnType<typeof useSearchParams>
  );

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const heading = () => screen.getByRole("heading").textContent;
const buttons = () => screen.queryAllByRole("button").map((button) => button.textContent);
const texts = () => [...document.querySelectorAll("h1 ~ p")].map((p) => p.textContent);
/** A star can link the title to the notice below it. */
const withoutStar = (text?: string | null) => text?.replaceAll("*", "");

function expectEndedPage() {
  expect(heading()).toBe("This link has ended");
  expect(texts()).toEqual([
    "This database can now only be kept with the button in our email. Look for the newest email from Prisma, or ask your coding agent to send a new one. If none comes, use another address.",
  ]);
  expect(buttons()).toEqual([]);
  expect(screen.queryByRole("link")).toBeNull();
}

beforeEach(() => {
  vi.useFakeTimers({ now: SERVER_TIME });
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset().mockRejectedValue(new Error("no answer"));
  posthogMock.capture.mockClear();
  visit("projectID=proj_a");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(VARIANTS)("the claim page %s", (variant, title, options) => {
  const deleted = `Deleted on 2027-01-28 09:00 UTC (in 29 days) unless you ${variant === "button" ? "claim it" : "sign up or log in here"}.`;

  it("says below the deletion time when the link ends", () => {
    render(<ClaimContent {...BEFORE} variant={variant} />);

    const line = screen.getByText("2026-12-30 08:15 UTC").closest("p")!;
    expect(line.textContent).toBe(
      "This link ends on 2026-12-30 08:15 UTC. Then use the button in our email."
    );
    expect(line.querySelector("time")).toHaveAttribute("datetime", "2026-12-30T08:15:30.000Z");
    expect(withoutStar(line.previousElementSibling?.textContent)).toBe(deleted);
    expect(heading()).toBe(title);
    expect(buttons()).toEqual(options);
  });

  it("says nothing about the link of a database that lives no longer than it", () => {
    render(<ClaimContent {...BEFORE} claimLinkEndsAt={undefined} variant={variant} />);
    expect(texts().map(withoutStar)).toContain(deleted);
    expect(document.body.textContent).not.toMatch(/this link/i);
  });

  it("gives way to the page of an ended link", async () => {
    render(<ClaimContent {...AFTER} variant={variant} />);
    expectEndedPage();
    await wait(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("changes only its notice when it hears late that the link has ended", async () => {
    answer({ state: "unclaimed", deletionDate: DELETION_DATE, claimLinkEndsAt: LINK_END, claimLinkEnded: true });
    render(<ClaimContent variant={variant} />);
    const before = screen.getAllByRole("button");
    const others = texts().filter((text) => !text?.includes("72 hours after creation"));
    await wait(0);

    const ended = screen.getByText("This link has ended.");
    expect(ended.tagName).toBe("STRONG");
    expect(withoutStar(ended.closest("p")!.textContent)).toBe(
      "This link has ended. Use the button in our newest email."
    );
    expect(texts()).toEqual(expect.arrayContaining(others));
    expect(texts()).toHaveLength(others.length + 1);
    expect(heading()).toBe(title);
    expect(screen.getAllByRole("button")).toEqual(before);
    expect(buttons()).toEqual(options);
    expect(before[0]).toBeEnabled();
  });

  const LINK_ENDS =
    "This link ends on 2026-12-30 08:15 UTC. Then use the button in our email.";
  const notices = () => texts().map(withoutStar);

  it("says late when the link ends, in place of the notice, so nothing moves", async () => {
    answer({ state: "unclaimed", deletionDate: DELETION_DATE, claimLinkEndsAt: LINK_END });
    render(<ClaimContent variant={variant} />);
    const before = notices();
    const place = before.findIndex((text) => text?.includes("72 hours after creation"));
    expect(place).toBeGreaterThan(-1);
    await wait(0);

    expect(notices()).toEqual(before.with(place, LINK_ENDS));
    expect(screen.getByText("2026-12-30 08:15 UTC")).toHaveAttribute(
      "datetime",
      "2026-12-30T08:15:30.000Z"
    );
    expect(document.body.textContent).not.toContain("Deleted");
  });

  it.each<[string, Record<string, unknown>]>([
    ["comes too", { deletionDate: DELETION_DATE, claimLinkEndsAt: LINK_END }],
    ["comes without the end of the link", { deletionDate: DELETION_DATE }],
    ["is still missing", {}],
  ])("says it once when the server had only the end of the link, and the deletion time %s", async (_, late) => {
    answer({ state: "unclaimed", ...late });
    render(<ClaimContent {...BEFORE} deletionDate={undefined} variant={variant} />);
    const before = notices();
    expect(before.filter((text) => text === LINK_ENDS)).toHaveLength(1);
    expect(document.body.textContent).not.toContain("Deleted");
    await wait(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(notices()).toEqual(before);
  });

  it("still shows a late deletion time alone for a database that lives no longer than its link", async () => {
    answer({ state: "unclaimed", deletionDate: "2026-12-30T08:15:30Z" });
    render(<ClaimContent variant={variant} />);
    await wait(0);
    expect(document.body.textContent).toContain("Deleted on 2026-12-30 08:15 UTC (in 20 h 15 min)");
    expect(document.body.textContent).not.toMatch(/this link/i);
  });

  it("no longer says when the link ends once it hears that it has ended", async () => {
    answer({ state: "unclaimed", claimLinkEndsAt: LINK_END, claimLinkEnded: true });
    render(<ClaimContent {...BEFORE} deletionDate={undefined} variant={variant} />);
    expect(document.body.textContent).toContain("This link ends on");
    await wait(0);
    expect(document.body.textContent).toContain("This link has ended.");
    expect(document.body.textContent).not.toContain("This link ends on");
  });
});

describe("the page of an ended link", () => {
  it.each<[string, Props]>([
    ["the server could not look the database up", {}],
    ["its state is unknown", { state: "unknown", renderedAt: SERVER_TIME }],
    ["the server has no end of the link", { state: "unclaimed", renderedAt: SERVER_TIME }],
    ["the server knows it too", AFTER],
  ])("comes after a claim that was too late, also when %s", async (_, props) => {
    visit("projectID=proj_a&ended=1&region=eu-central-1");
    render(<ClaimContent {...props} variant="button" />);
    expectEndedPage();
    await wait(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["ended=0", "ended=true", "ended=", "unfinished=1"])(
    "does not come with %s in the address",
    (marker) => {
      visit(`projectID=proj_a&${marker}`);
      render(<ClaimContent state="unclaimed" variant="button" />);
      expect(heading()).toBe("Claim your database*");
    }
  );

  it.each<[string, Props, string]>([
    ["claimed", { outcome: "claimed" }, "Already claimed"],
    ["deleted", { outcome: "deleted" }, "This database was deleted"],
    ["one of the two", {}, "This database may already be claimed or expired"],
  ])("does not hide that the database is %s", (_, props, title) => {
    visit("projectID=proj_a&ended=1");
    render(<ClaimContent state="claimed_or_deleted" {...props} variant="button" />);
    expect(heading()).toBe(title);
  });

  it("still finds out late which of claimed and deleted it was", async () => {
    visit("projectID=proj_a&ended=1");
    answer({ state: "claimed_or_deleted", outcome: "claimed", claimLinkEnded: true });
    render(<ClaimContent state="claimed_or_deleted" />);
    await wait(0);
    expect(document.body.textContent).toContain("This database is already claimed.");
  });

  it.each<[string, string, Props]>([
    ["the server's answer", "projectID=proj_a", AFTER],
    ["the address", "projectID=proj_a&ended=1", {}],
  ])("is not part of the comparison of the two pages, by %s", async (_, query, props) => {
    visit(query);
    // A key of its own, because the browser sends a view only once per key.
    const analytics = { key: `phc_${query.length}`, host: "https://proxyhog.example.com" };
    render(<ClaimContent {...props} variant="button" analytics={analytics} />);
    await vi.waitFor(() => expect(posthogMock.capture).toHaveBeenCalledTimes(1));
    const [event, properties] = posthogMock.capture.mock.calls[0]!;
    expect(event).toBe("create_db:claim_page_viewed_client");
    expect(properties).not.toHaveProperty("claim-page-variant");
  });
});
