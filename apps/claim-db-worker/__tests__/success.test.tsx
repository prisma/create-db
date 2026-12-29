// __tests__/success.test.tsx
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { useSearchParams } from "next/navigation";
import { SuccessContent } from "../app/success/SuccessContent";
import SuccessPage from "../app/success/page";

const posthogMock = vi.hoisted(() => ({ init: vi.fn(), capture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: posthogMock }));

vi.mock("next/navigation", () => ({
  useSearchParams: vi.fn(),
}));

const cookieJar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      cookieJar.has(name) ? { name, value: cookieJar.get(name) } : undefined,
  }),
}));
vi.mock("@/lib/env", () => ({ getEnv: () => ({}) }));

describe("success page", () => {
  const mockSearchParams = new URLSearchParams();

  beforeEach(() => {
    vi.clearAllMocks();
    cookieJar.clear();
    for (const key of [...mockSearchParams.keys()]) mockSearchParams.delete(key);
    vi.mocked(useSearchParams).mockReturnValue(
      mockSearchParams as unknown as ReturnType<typeof useSearchParams>
    );
  });

  describe("rendering", () => {
    it("does not confirm a direct visit or a changed recovery flag", () => {
      mockSearchParams.set("projectID", "proj_a");
      mockSearchParams.set("recovered", "1");
      const view = render(<SuccessContent />);
      expect(screen.getByText("Check your database in Console")).toBeInTheDocument();
      view.rerender(<SuccessContent confirmation="projectID=proj_a" />);
      expect(screen.getByText("Check your database in Console")).toBeInTheDocument();
      expect(screen.queryByText(/connection string/i)).toBeNull();
    });

    it("says the database is saved, and makes no connection-string promise", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessContent confirmation={mockSearchParams.toString()} />);

      expect(
        screen.getByRole("heading", { level: 1, name: "Your database is saved" })
      ).toBeInTheDocument();
      expect(screen.queryByText(/won't be deleted/)).toBeNull();
      expect(screen.queryByText(/connection string/i)).toBeNull();
    });

    it("after a recovery, says the new database has its own connection string", () => {
      mockSearchParams.set("projectID", "new123");
      mockSearchParams.set("recovered", "1");
      render(<SuccessContent confirmation={mockSearchParams.toString()} />);

      expect(
        screen.getByRole("heading", { level: 1, name: "Your new database is ready" })
      ).toBeInTheDocument();
      expect(screen.getByText("Update your app with the new connection string from Console.")).toBeInTheDocument();
      mockSearchParams.delete("recovered");
    });

    it("names the workspace the database is in, as plain text", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(
        <SuccessContent
          confirmation={mockSearchParams.toString()}
          workspaceName={"<b>Acme</b> & Söhne"}
        />
      );

      expect(screen.getByText("<b>Acme</b> & Söhne")).toBeInTheDocument();
      expect(screen.getByText(/^It's in your workspace/)).toBeInTheDocument();
    });

    it("names no workspace when it is unknown, or when the URL is not the confirmed claim", () => {
      mockSearchParams.set("projectID", "test-project-123");
      const view = render(
        <SuccessContent confirmation={mockSearchParams.toString()} workspaceName="" />
      );
      expect(screen.queryByText(/workspace/)).toBeNull();

      view.rerender(
        <SuccessContent confirmation="projectID=another" workspaceName="Acme" />
      );
      expect(screen.queryByText(/workspace|Acme/)).toBeNull();
    });

    it("reads the claim and its workspace from the callback's cookies", async () => {
      mockSearchParams.set("projectID", "test-project-123");
      cookieJar.set("claim-result", mockSearchParams.toString());
      cookieJar.set("claim-workspace", "Acme");
      render(await SuccessPage());

      expect(screen.getByText("Your database is saved")).toBeInTheDocument();
      expect(screen.getByText("Acme")).toBeInTheDocument();
    });

    it("offers the Console as one optional link, no setup step", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessContent confirmation={mockSearchParams.toString()} />);

      expect(screen.getAllByRole("link")).toHaveLength(1);
      expect(screen.queryByText(/create (a|another) (new )?database/i)).toBeNull();
    });

    it("deep-links the Console to the claimed database", () => {
      mockSearchParams.set("projectID", "proj123");
      mockSearchParams.set("workspaceId", "ws123");
      mockSearchParams.set("databaseId", "db123");
      render(<SuccessContent confirmation={mockSearchParams.toString()} />);

      expect(
        screen.getByText("Open in Console").closest("a")
      ).toHaveAttribute("href", "https://console.prisma.io/ws123/proj123/db123");
      mockSearchParams.delete("workspaceId");
      mockSearchParams.delete("databaseId");
    });

    it("never puts a value that isn't an id into the Console link", () => {
      mockSearchParams.set("projectID", "proj123");
      mockSearchParams.set("workspaceId", "//evil.example");
      mockSearchParams.set("databaseId", "db123");
      render(<SuccessContent confirmation={mockSearchParams.toString()} />);

      expect(
        screen.getByText("Open in Console").closest("a")
      ).toHaveAttribute("href", "https://console.prisma.io/");
      mockSearchParams.delete("workspaceId");
      mockSearchParams.delete("databaseId");
    });

    it("links to the Console's start page when the ids are missing", () => {
      mockSearchParams.set("projectID", "proj123");
      mockSearchParams.set("workspaceId", "");
      mockSearchParams.set("databaseId", "");
      render(<SuccessContent confirmation={mockSearchParams.toString()} />);

      expect(screen.getByText("Your database is saved")).toBeInTheDocument();
      expect(
        screen.getByText("Open in Console").closest("a")
      ).toHaveAttribute("href", "https://console.prisma.io/");
      mockSearchParams.delete("workspaceId");
      mockSearchParams.delete("databaseId");
    });

    it("renders console link to use database", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessContent confirmation={mockSearchParams.toString()} />);

      const consoleLink = screen.getByText("Open in Console");
      expect(consoleLink).toBeInTheDocument();
      expect(consoleLink.closest("a")).toHaveAttribute(
        "href",
        "https://console.prisma.io/"
      );
      expect(consoleLink.closest("a")).toHaveAttribute("target", "_blank");
    });

    it("displays success visual elements", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessContent confirmation={mockSearchParams.toString()} />);

      expect(
        screen.getByAltText("Prismo, the Prisma mascot, smiling")
      ).toBeInTheDocument();
    });
  });
  describe("browser-side event", () => {
    it("sends create_db:claim_success_page_viewed with the proj_ id", async () => {
      mockSearchParams.set("projectID", "abc123");
      render(
        <SuccessContent confirmation={mockSearchParams.toString()}
          analytics={{ key: "phc_test", host: "https://proxyhog.example.com" }}
        />
      );

      await waitFor(() =>
        expect(posthogMock.capture).toHaveBeenCalledWith(
          "create_db:claim_success_page_viewed",
          {
            "project-id": "proj_abc123",
            "claim-message-variant": "final",
          }
        )
      );
      expect(posthogMock.capture).toHaveBeenCalledTimes(1);
    });

    it("deduplicates StrictMode replay and re-renders while tracking a changed project", async () => {
      mockSearchParams.set("projectID", "proj_abc123");
      const props = {
        analytics: { key: "phc_test", host: "https://proxyhog.example.com" },
      };
      const { rerender } = render(<SuccessContent confirmation={mockSearchParams.toString()} {...props} />, {
        reactStrictMode: true,
      });
      await waitFor(() => expect(posthogMock.capture).toHaveBeenCalledTimes(1));
      rerender(<SuccessContent confirmation={mockSearchParams.toString()} {...props} />);
      rerender(<SuccessContent confirmation={mockSearchParams.toString()} {...props} />);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(posthogMock.capture).toHaveBeenCalledTimes(1);
      // An id that already has the prefix keeps it, once.
      expect(posthogMock.capture).toHaveBeenCalledWith(
        "create_db:claim_success_page_viewed",
        {
          "project-id": "proj_abc123",
          "claim-message-variant": "final",
        }
      );
      mockSearchParams.set("projectID", "another");
      rerender(<SuccessContent confirmation={mockSearchParams.toString()} {...props} />);
      await waitFor(() => expect(posthogMock.capture).toHaveBeenCalledTimes(2));
      expect(posthogMock.capture).toHaveBeenLastCalledWith(
        "create_db:claim_success_page_viewed",
        {
          "project-id": "proj_another",
          "claim-message-variant": "final",
        }
      );
    });
  });
});
