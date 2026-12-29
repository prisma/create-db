// The claim page's sign-up options test (DR-9991): who sees it, where each
// option goes, and what the events say about it.
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import ClaimPage from "../app/claim/page";
import { ClaimContent } from "../app/claim/ClaimContent";
import { buildAuthUrl } from "../lib/auth-url";
import { claimAnalyticsProperties } from "../lib/claim-analytics";
import { claimPageVariant } from "../lib/claim-page-variant";

const posthogMock = vi.hoisted(() => ({ init: vi.fn(), capture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: posthogMock }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: vi.fn(async () => undefined),
}));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({}) }));
vi.mock("@/lib/project-status", () => ({ readProjectStatus: vi.fn(async () => undefined) }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
  useSearchParams: vi.fn(),
  useRouter: vi.fn(),
  usePathname: vi.fn(),
}));

const mockFetch = vi.fn();
global.fetch = ((url: string, init?: RequestInit) =>
  url.startsWith("/api/status")
    ? Promise.reject(new Error("no late deletion time"))
    : mockFetch(url, init)) as typeof fetch;
const mockAssign = vi.fn();
Object.defineProperty(window, "location", {
  writable: true,
  value: { ...window.location, origin: "http://localhost:3000", assign: mockAssign },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams("projectID=proj_abc&utm_source=create-db&utm_medium=cli") as unknown as ReturnType<typeof useSearchParams>
  );
  vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/claim");
  mockFetch.mockResolvedValue({ ok: true, json: async () => ({ authUrl: "https://auth.prisma.io/x" }) });
});

describe("claimPageVariant", () => {
  it("gives a project the same page every time, with or without the prefix", () => {
    for (const id of ["cmh0lvb3j00ab2vfz7y6q1k2e", "abc", "x1"]) {
      expect(claimPageVariant(id)).toBe(claimPageVariant(`proj_${id}`));
    }
  });

  it("splits ids that differ in a few characters about evenly", () => {
    const ids = Array.from({ length: 10_000 }, (_, i) => `proj_cmh0lvb3j00ab2v${i.toString(36)}`);
    const options = ids.filter((id) => claimPageVariant(id) === "sign-up-options").length;
    expect(options).toBeGreaterThan(4_800);
    expect(options).toBeLessThan(5_200);
  });
});

describe("the sign-up options page", () => {
  it("says why to sign up, and shows every option and the terms", () => {
    render(<ClaimContent variant="sign-up-options" state="unclaimed" />);
    expect(screen.getByRole("heading")).toHaveTextContent("Sign up to keep your database");
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Continue with Google",
      "Continue with GitHub",
      "Sign up with email",
      "Log in",
    ]);
    expect(screen.getByText("72 hours after creation or sooner").closest("p")).toHaveTextContent(
      "Deleted 72 hours after creation or sooner unless you sign up or log in here."
    );
    expect(screen.getByRole("link", { name: "Terms of Service" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Privacy Policy" })).toBeInTheDocument();
  });

  it("says that it is free before the options, and when the database is deleted after them", () => {
    render(<ClaimContent variant="sign-up-options" state="unclaimed" />);
    const free = screen.getByText("It's free, and you don't need a card.");
    const [google] = screen.getAllByRole("button");
    const logIn = screen.getByRole("button", { name: "Log in" });
    const deletion = screen.getByText("72 hours after creation or sooner");
    const { DOCUMENT_POSITION_FOLLOWING: FOLLOWING } = Node;
    expect(free.compareDocumentPosition(google) & FOLLOWING).toBeTruthy();
    expect(logIn.compareDocumentPosition(deletion) & FOLLOWING).toBeTruthy();
  });

  it("shows the exact deletion time when it is known", () => {
    render(
      <ClaimContent
        variant="sign-up-options"
        state="unclaimed"
        deletionDate="2026-10-30T12:48:58Z"
        renderedAt={Date.UTC(2026, 9, 30, 10, 49, 18)}
      />
    );
    expect(screen.getByText("2026-10-30 12:48 UTC").closest("p")).toHaveTextContent(
      "Deleted on 2026-10-30 12:48 UTC (in 1 h 59 min) unless you sign up or log in here."
    );
  });

  it.each([
    ["Continue with Google", "google"],
    ["Continue with GitHub", "github"],
    ["Sign up with email", "email"],
    ["Log in", "login"],
  ])("%s starts one sign-in with that method", async (name, method) => {
    render(<ClaimContent variant="sign-up-options" />);
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(mockAssign).toHaveBeenCalledWith("https://auth.prisma.io/x"));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject({
      method,
      variant: "sign-up-options",
      redirectUri: "http://localhost:3000/api/auth/callback?projectID=proj_abc",
      utm: { utm_source: "create-db", utm_medium: "cli" },
    });
    // Two sign-ins for one database would run two transfers at once.
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
  });

  it("does not replace the page of a claimed or deleted database", () => {
    render(<ClaimContent variant="sign-up-options" state="claimed_or_deleted" />);
    expect(screen.queryByText("Continue with Google")).not.toBeInTheDocument();
  });

  it.each(["button", "sign-up-options"] as const)("says that the claim is not finished on the %s page, only after such a sign-in", (variant) => {
    const { unmount } = render(<ClaimContent variant={variant} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    unmount();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("projectID=proj_abc&unfinished=1") as unknown as ReturnType<typeof useSearchParams>
    );
    render(<ClaimContent variant={variant} />);
    expect(screen.getByRole("status")).toHaveTextContent("Sign in once more here to finish.");
  });

  it("leaves the other half with the one button", () => {
    render(<ClaimContent variant="button" />);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button")).toHaveTextContent("Claim database");
  });
});

describe("buildAuthUrl with a method", () => {
  const redirectUri = "https://create-db.prisma.io/api/auth/callback?projectID=proj_abc&region=us-east-1";
  const utm = { utm_source: "create-db", utm_medium: "cli" };

  it.each([
    ["google", "/login/google"],
    ["github", "/login/github"],
    ["email", "/sign-up"],
  ] as const)("%s opens %s and returns to the same authorize request", (method, path) => {
    const url = new URL(buildAuthUrl("client-1", redirectUri, "state-1", utm, { last: "chatgpt" }, { method, variant: "sign-up-options" }));
    expect(url.origin + url.pathname).toBe(`https://auth.prisma.io${path}`);
    expect([...url.searchParams.keys()]).toEqual(["returnTo"]);
    const returnTo = url.searchParams.get("returnTo") ?? "";
    // The auth service only follows a path on its own origin.
    expect(returnTo.startsWith("/authorize?")).toBe(true);
    const authorize = new URL(returnTo, url.origin).searchParams;
    expect(authorize.get("client_id")).toBe("client-1");
    expect(authorize.get("redirect_uri")).toBe(redirectUri);
    expect(authorize.get("scope")).toBe("workspace:admin");
    expect(authorize.get("state")).toBeTruthy();
    expect(authorize.get("utm_source")).toBe("create-db");
    expect(authorize.get("acq_source")).toBe("chatgpt");
    expect(authorize.get("exp_claim-page")).toBe("sign-up-options");
  });

  it.each([undefined, "login"] as const)("%s keeps the authorize URL", (method) => {
    const url = new URL(buildAuthUrl("client-1", redirectUri, "state-1", utm, undefined, { method, variant: "button" }));
    expect(url.pathname).toBe("/authorize");
    expect(url.searchParams.get("exp_claim-page")).toBe("button");
    expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
  });
});

describe("who is in the test", () => {
  const viewEvents = () => vi.mocked(posthogMock.capture).mock.calls.filter(([event]) => event === "create_db:claim_page_viewed_client");
  const analytics = { key: "k", host: "https://ph.example" };

  it.each([["unclaimed"], ["unknown"], [undefined]] as const)("a view with the state %s names the page", async (state) => {
    render(<ClaimContent analytics={analytics} variant="button" state={state} />);
    await waitFor(() => expect(viewEvents()).toHaveLength(1));
    expect(viewEvents()[0][1]).toHaveProperty("claim-page-variant", "button");
  });

  it("a claimed or deleted database is left out of the view and the sign-in", async () => {
    render(<ClaimContent analytics={analytics} variant="button" state="claimed_or_deleted" />);
    await waitFor(() => expect(viewEvents()).toHaveLength(1));
    expect(viewEvents()[0][1]).not.toHaveProperty("claim-page-variant");
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).not.toHaveProperty("variant");
  });

  it("the page picks the variant from the project id", async () => {
    for (const id of ["proj_a", "proj_b"]) {
      const page = await ClaimPage({ searchParams: Promise.resolve({ projectID: id }) });
      expect(page.props.children.props.variant).toBe(claimPageVariant(id));
    }
    expect(claimPageVariant("proj_a")).not.toBe(claimPageVariant("proj_b"));
  });
});

describe("events", () => {
  const send = (event: string, input: Record<string, unknown>) =>
    claimAnalyticsProperties(event, { "project-id": "proj_abc", ...input });

  it("names the page and the method, from fixed lists only", () => {
    expect(send("create_db:claim_page_viewed_client", { "claim-page-variant": "sign-up-options" })).toHaveProperty("claim-page-variant", "sign-up-options");
    expect(send("create_db:claim_sign_in_started", { "sign-in-method": "google" })).toHaveProperty("sign-in-method", "google");
    expect(send("create_db:claim_page_viewed_client", { "claim-page-variant": "Jane" })).not.toHaveProperty("claim-page-variant");
    expect(send("create_db:claim_sign_in_started", { "sign-in-method": "Jane" })).not.toHaveProperty("sign-in-method");
  });
});
