import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { ClaimContent } from "../app/claim/ClaimContent";

// The page itself is a server component that adds the PostHog settings; its
// client part is what runs in the browser.
function ClaimPage(props: React.ComponentProps<typeof ClaimContent>) {
  return <ClaimContent {...props} />;
}

// This test does not check the actual claim flow, but rather the claim page functionality and claim flow logic.
// It mocks the fetch API and window.location to simulate the claim flow,
// so long as the Management API is functioning properly, this should be as well.

// The page's own question for a late deletion time is answered apart from the
// claim flow's requests; claim-late-deletion-time.test.tsx covers it.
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

const posthogMock = vi.hoisted(() => ({ init: vi.fn(), capture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: posthogMock }));

vi.mock("next/navigation", () => ({
  useSearchParams: vi.fn(),
  useRouter: vi.fn(),
  usePathname: vi.fn(),
}));

describe("claim page", () => {
  const mockSearchParams = new URLSearchParams();
  const mockPush = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(useSearchParams).mockReturnValue(
      mockSearchParams as unknown as ReturnType<typeof useSearchParams>
    );
    vi.mocked(useRouter).mockReturnValue({
      push: mockPush,
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(usePathname).mockReturnValue("/claim");

    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        authUrl: "https://auth.example.com/callback?code=test",
      }),
    });
  });

  describe("rendering", () => {
    it.each(["test-project-123", "proj_cmh0lvb3j00ab2vfz7y6q1k2e"])("renders the claim page for %s", (id) => {
      mockSearchParams.set("projectID", id);
      render(<ClaimPage />);
      expect(screen.getByText("Claim your database")).toBeInTheDocument();
      expect(screen.getByRole("button")).toHaveTextContent(/^Claim database$/);
    });

    it("shows the claim button for an unclaimed database and for an unknown state", () => {
      mockSearchParams.set("projectID", "test-project-123");
      const { unmount } = render(<ClaimPage state="unclaimed" />);
      expect(screen.getByText("Claim your database")).toBeInTheDocument();
      unmount();
      render(<ClaimPage state="unknown" />);
      expect(screen.getByText("Claim your database")).toBeInTheDocument();
    });

    // DR-9407: the real deletion time instead of a fixed "72 hours".
    describe("deletion time", () => {
      const DELETION_DATE = "2026-10-30T12:48:58Z";
      const DELETE_AT = Date.UTC(2026, 9, 30, 12, 48, 58);
      const HOUR = 60 * 60 * 1000;
      const GENERAL = "*Deleted 72 hours after creation or sooner unless you claim it.";

      const generalNotice = () =>
        screen.getByText("72 hours after creation or sooner").closest("p")?.textContent;

      beforeEach(() => {
        mockSearchParams.set("projectID", "test-project-123");
      });

      it("shows the time in UTC and how long is left, for a database created with --ttl 2h", () => {
        render(
          <ClaimPage
            state="unclaimed"
            deletionDate={DELETION_DATE}
            renderedAt={DELETE_AT - 2 * HOUR + 20 * 1000}
          />
        );

        const time = screen.getByText("2026-10-30 12:48 UTC");
        expect(time.tagName).toBe("TIME");
        expect(time).toHaveAttribute("datetime", "2026-10-30T12:48:58.000Z");
        expect(time.closest("p")?.textContent).toBe(
          "*Deleted on 2026-10-30 12:48 UTC (in 1 h 59 min) unless you claim it."
        );
        expect(document.body.textContent).not.toContain("72 hours");
      });

      it("shows 72 h only when that is what is left", () => {
        render(
          <ClaimPage
            state="unclaimed"
            deletionDate={DELETION_DATE}
            renderedAt={DELETE_AT - 72 * HOUR}
          />
        );
        expect(screen.getByText("2026-10-30 12:48 UTC").closest("p")?.textContent).toBe(
          "*Deleted on 2026-10-30 12:48 UTC (in 72 h) unless you claim it."
        );
      });

      it.each([
        ["no time is known", {}],
        ["the state is unknown", { state: "unknown" as const }],
        ["the server's clock reading is missing", { deletionDate: DELETION_DATE }],
        ["the value is not a time", { deletionDate: "soon", renderedAt: DELETE_AT - HOUR }],
        ["the time has passed", { deletionDate: DELETION_DATE, renderedAt: DELETE_AT + 1 }],
      ])("says only what holds for every database when %s", (_, props) => {
        render(<ClaimPage {...props} />);

        expect(generalNotice()).toBe(GENERAL);
        expect(screen.queryByText(/Deleted on/)).not.toBeInTheDocument();
        expect(document.querySelector("time")).toBeNull();
      });

      it("never says that every database lives 72 hours", () => {
        const { unmount } = render(<ClaimPage />);
        expect(document.body.textContent).toContain("72 hours after creation or sooner");
        expect(document.body.textContent).not.toMatch(/72 hours after creation(?! or sooner)/);
        unmount();
        render(
          <ClaimPage deletionDate={DELETION_DATE} renderedAt={DELETE_AT - HOUR} />
        );
        expect(document.body.textContent).not.toContain("72 hours");
      });

      it("shows no deletion time for a database that may be claimed or expired", () => {
        render(
          <ClaimPage
            state="claimed_or_deleted"
            deletionDate={DELETION_DATE}
            renderedAt={DELETE_AT - HOUR}
          />
        );
        expect(document.body.textContent).not.toContain("Deleted");
        expect(document.querySelector("time")).toBeNull();
      });
    });

    it("offers to check an unavailable link without assuming it was claimed", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage state="claimed_or_deleted" />);

      expect(screen.getByText("This database may already be claimed or expired")).toBeInTheDocument();
      expect(screen.queryByText("Claim your database")).not.toBeInTheDocument();
      expect(screen.getByText("npx create-db@latest")).toBeInTheDocument();

      // Sign-in sorts it out: the callback opens a database that is already
      // the visitor's, and offers a new one for a deleted one.
      fireEvent.click(screen.getByRole("button", { name: "Sign in to check" }));
      await waitFor(() =>
        expect(mockFetch).toHaveBeenCalledWith(
          "/api/auth/url",
          expect.objectContaining({ method: "POST" })
        )
      );
      expect(mockAssign).toHaveBeenCalled();
    });

    it("sends the visitor of a claimed database to the Console, without a sign-in here", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage state="claimed_or_deleted" outcome="claimed" />);

      expect(screen.getByRole("heading")).toHaveTextContent("Already claimed");
      expect(
        screen.getByText("Open it in the Console").closest("a")
      ).toHaveAttribute("href", "https://console.prisma.io/");
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(document.body.textContent).not.toContain("may already be claimed");
    });

    it("offers a new database in place of a deleted one", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      mockSearchParams.set("region", "eu-central-1");
      render(<ClaimPage state="claimed_or_deleted" outcome="deleted" />);

      expect(screen.getByRole("heading")).toHaveTextContent("This database was deleted");
      expect(screen.getByText("npx create-db@latest")).toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("button", { name: "Create and claim a new database" })
      );
      await waitFor(() => expect(mockAssign).toHaveBeenCalled());
      const { redirectUri } = JSON.parse(
        (mockFetch.mock.calls[0]![1] as { body: string }).body
      ) as { redirectUri: string };
      expect(redirectUri).toBe(
        "http://localhost:3000/api/auth/callback?projectID=test-project-123&region=eu-central-1&recover=1"
      );
      mockSearchParams.delete("region");
    });

    it("ignores an outcome while the database is still unclaimed", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage state="unclaimed" outcome="deleted" />);
      expect(screen.getByText("Claim your database")).toBeInTheDocument();
    });

    it("adds a known outcome to the view event", async () => {
      mockSearchParams.set("projectID", "proj_y");
      render(
        <ClaimPage
          state="claimed_or_deleted"
          outcome="claimed"
          analytics={{ key: "phc_outcome_test", host: "https://proxyhog.example.com" }}
        />
      );
      await waitFor(() =>
        expect(posthogMock.capture).toHaveBeenCalledWith(
          "create_db:claim_page_viewed_client",
          {
            "project-id": "proj_y",
            "claim-message-variant": "final",
            "claim-state": "claimed_or_deleted",
            "claim-outcome": "claimed",
          }
        )
      );
    });

    it("tags the view event with the state, so these views stay out of page → claimed", async () => {
      mockSearchParams.set("projectID", "proj_x");
      render(
        <ClaimPage
          state="claimed_or_deleted"
          analytics={{ key: "phc_status_test", host: "https://proxyhog.example.com" }}
        />
      );
      await waitFor(() =>
        expect(posthogMock.capture).toHaveBeenCalledWith(
          "create_db:claim_page_viewed_client",
          { "project-id": "proj_x", "claim-message-variant": "final", "claim-state": "claimed_or_deleted" }
        )
      );
    });
  });

  describe("functionality", () => {
    it("sends the browser to sign in and keeps the button disabled", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage />);

      const claimButton = screen.getByRole("button", { name: "Claim database" });
      expect(claimButton).not.toBeDisabled();

      fireEvent.click(claimButton);

      expect(claimButton).toBeDisabled();

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalledWith(
          "/api/auth/url",
          expect.objectContaining({
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: expect.stringContaining("test-project-123"),
          })
        );
      });

      await waitFor(() => {
        expect(mockAssign).toHaveBeenCalledWith(
          "https://auth.example.com/callback?code=test"
        );
      });

      expect(claimButton).toBeDisabled();
    });

    it("sends the CLI's tags on this page to the auth URL route", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      mockSearchParams.set("utm_source", "create-pg");
      mockSearchParams.set("utm_medium", "cli");
      mockSearchParams.set("utm_content", "json");
      render(<ClaimPage />);

      fireEvent.click(screen.getByRole("button", { name: "Claim database" }));

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalledWith(
          "/api/auth/url",
          expect.objectContaining({ method: "POST" })
        );
      });
      const body = JSON.parse(
        (mockFetch.mock.calls[0]![1] as { body: string }).body
      );
      expect(body.utm).toEqual({
        utm_source: "create-pg",
        utm_medium: "cli",
        utm_content: "json",
      });
      mockSearchParams.delete("utm_source");
      mockSearchParams.delete("utm_medium");
      mockSearchParams.delete("utm_content");
    });

    it("starts one claim however often the button is clicked", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage />);

      const claimButton = screen.getByRole("button", { name: "Claim database" });
      fireEvent.click(claimButton);
      await waitFor(() => expect(mockAssign).toHaveBeenCalledTimes(1));
      fireEvent.click(claimButton);
      fireEvent.click(claimButton);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockAssign).toHaveBeenCalledTimes(1);
    });

    it("enables the button again when the browser comes back from sign-in", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage />);

      const claimButton = screen.getByRole("button", { name: "Claim database" });
      fireEvent.click(claimButton);
      await waitFor(() => expect(claimButton).toBeDisabled());

      fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));

      await waitFor(() => expect(claimButton).not.toBeDisabled());
    });

    it("handles auth endpoint errors gracefully", async () => {
      const consoleSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
      });

      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage />);

      const claimButton = screen.getByRole("button", { name: "Claim database" });
      fireEvent.click(claimButton);

      await waitFor(() => {
        expect(consoleSpy).toHaveBeenCalledWith("Error:", expect.any(Error));
      });

      expect(mockAssign).not.toHaveBeenCalled();

      await waitFor(() => {
        expect(claimButton).not.toBeDisabled();
      });

      consoleSpy.mockRestore();
    });
  });

  describe("sign-in callback URL", () => {
    function sentRedirectUri(): string {
      const body = JSON.parse(
        (mockFetch.mock.calls[0]![1] as { body: string }).body
      );
      return body.redirectUri;
    }

    it("is unchanged for a claim URL without a region", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage />);

      fireEvent.click(screen.getByRole("button", { name: "Claim database" }));

      await waitFor(() => expect(mockFetch).toHaveBeenCalled());
      expect(sentRedirectUri()).toBe(
        "http://localhost:3000/api/auth/callback?projectID=test-project-123"
      );
    });

    it("carries the claim URL's region, for a database that expires meanwhile", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      mockSearchParams.set("region", "eu-central-1");
      render(<ClaimPage />);

      fireEvent.click(screen.getByRole("button", { name: "Claim database" }));

      await waitFor(() => expect(mockFetch).toHaveBeenCalled());
      expect(sentRedirectUri()).toBe(
        "http://localhost:3000/api/auth/callback?projectID=test-project-123&region=eu-central-1"
      );
      mockSearchParams.delete("region");
    });

    it("drops a region that is not a region id", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      mockSearchParams.set("region", "<script>");
      render(<ClaimPage />);

      fireEvent.click(screen.getByRole("button", { name: "Claim database" }));

      await waitFor(() => expect(mockFetch).toHaveBeenCalled());
      expect(sentRedirectUri()).not.toContain("region");
      mockSearchParams.delete("region");
    });
  });

  describe("browser-side view event", () => {
    it("sends create_db:claim_page_viewed_client with posthog-js, without cookies", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(
        <React.StrictMode>
          <ClaimPage
            analytics={{ key: "phc_test", host: "https://proxyhog.example.com/" }}
          />
        </React.StrictMode>
      );

      await waitFor(() =>
        expect(posthogMock.capture).toHaveBeenCalledWith(
          "create_db:claim_page_viewed_client",
          { "project-id": "proj_test-project-123", "claim-message-variant": "final" }
        )
      );
      expect(posthogMock.capture).toHaveBeenCalledTimes(1);
      expect(posthogMock.init).toHaveBeenCalledWith(
        "phc_test",
        expect.objectContaining({
          api_host: "https://proxyhog.example.com",
          persistence: "memory",
          person_profiles: "never",
          autocapture: false,
          capture_pageview: false,
          disable_session_recording: true,
          advanced_disable_flags: true,
        })
      );
      // No request of the page's own for it: the server-side events are separate.
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("sends nothing when the worker has no PostHog settings", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<ClaimPage analytics={{}} />);

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(posthogMock.init).not.toHaveBeenCalled();
      expect(posthogMock.capture).not.toHaveBeenCalled();
    });
  });

  describe("browser-side click event", () => {
    it("sends create_db:claim_button_clicked once, as a beacon, when the button is clicked", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(
        <ClaimPage
          analytics={{ key: "phc_test", host: "https://proxyhog.example.com" }}
        />
      );

      const button = screen.getByRole("button", { name: "Claim database" });
      fireEvent.click(button);
      // The button is disabled after the first click: one event per claim.
      fireEvent.click(button);

      await waitFor(() =>
        expect(posthogMock.capture).toHaveBeenCalledWith(
          "create_db:claim_button_clicked",
          { "project-id": "proj_test-project-123", "claim-message-variant": "final" },
          { send_instantly: true, transport: "sendBeacon" }
        )
      );
      expect(
        posthogMock.capture.mock.calls.filter(
          ([event]) => event === "create_db:claim_button_clicked"
        )
      ).toHaveLength(1);
    });

    it("is not sent again on a re-render", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      const props = {
        analytics: { key: "phc_test", host: "https://proxyhog.example.com" },
      };
      const { rerender } = render(<ClaimPage {...props} />);

      fireEvent.click(screen.getByRole("button", { name: "Claim database" }));
      await waitFor(() => expect(mockAssign).toHaveBeenCalledTimes(1));
      rerender(<ClaimPage {...props} />);
      rerender(<ClaimPage {...props} />);

      expect(
        posthogMock.capture.mock.calls.filter(
          ([event]) => event === "create_db:claim_button_clicked"
        )
      ).toHaveLength(1);
    });

    it("is sent even when the sign-in URL cannot be fetched, and the button works again", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      mockSearchParams.set("projectID", "test-project-123");
      render(
        <ClaimPage
          analytics={{ key: "phc_test", host: "https://proxyhog.example.com" }}
        />
      );

      const button = screen.getByRole("button", { name: "Claim database" });
      fireEvent.click(button);

      // The click is its own step: it is recorded although the hand-off to
      // sign-in (sent by /api/auth/url) never happens.
      await waitFor(() => expect(button).not.toBeDisabled());
      expect(
        posthogMock.capture.mock.calls.filter(
          ([event]) => event === "create_db:claim_button_clicked"
        )
      ).toHaveLength(1);
      expect(mockAssign).not.toHaveBeenCalled();
    });
  });

  describe("integration", () => {
    it("simulates complete successful claim flow", async () => {
      mockSearchParams.set("projectID", "test-project-123");

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            authUrl:
              "https://auth.prisma.io/oauth?code=test&state=test&projectID=test-project-123",
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ success: true }),
        });

      render(<ClaimPage />);

      const claimButton = screen.getByRole("button", { name: "Claim database" });

      fireEvent.click(claimButton);

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalledWith(
          "/api/auth/url",
          expect.objectContaining({
            method: "POST",
            body: expect.stringContaining("test-project-123"),
          })
        );
      });

      await waitFor(() => {
        expect(mockAssign).toHaveBeenCalledWith(
          expect.stringContaining("test-project-123")
        );
      });

      expect(claimButton).toBeDisabled();
    });
  });
});
