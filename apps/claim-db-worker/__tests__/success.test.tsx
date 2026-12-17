// __tests__/success.test.tsx
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { useSearchParams } from "next/navigation";
import { SuccessContent as SuccessPage } from "../app/success/SuccessContent";

const posthogMock = vi.hoisted(() => ({ init: vi.fn(), capture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: posthogMock }));

vi.mock("next/navigation", () => ({
  useSearchParams: vi.fn(),
}));

describe("success page", () => {
  const mockSearchParams = new URLSearchParams();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSearchParams).mockReturnValue(
      mockSearchParams as unknown as ReturnType<typeof useSearchParams>
    );
  });

  describe("rendering", () => {
    it("renders success page with congratulations message", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessPage />);

      expect(screen.getByText("Congratulations!")).toBeInTheDocument();
      expect(
        screen.getByText("You have successfully claimed your database")
      ).toBeInTheDocument();
    });

    it("renders console link to use database", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessPage />);

      const consoleLink = screen.getByText("Go use your database");
      expect(consoleLink).toBeInTheDocument();
      expect(consoleLink.closest("a")).toHaveAttribute(
        "href",
        "https://console.prisma.io/"
      );
      expect(consoleLink.closest("a")).toHaveAttribute("target", "_blank");
    });

    it("displays success visual elements", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessPage />);

      expect(
        screen.getByAltText("Prismo, the Prisma mascot, smiling")
      ).toBeInTheDocument();
    });
  });

  describe("browser-side event", () => {
    it("sends create_db:claim_success_page_viewed with the proj_ id", async () => {
      mockSearchParams.set("projectID", "abc123");
      render(
        <SuccessPage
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
      const { rerender } = render(<SuccessPage {...props} />, {
        reactStrictMode: true,
      });
      await waitFor(() => expect(posthogMock.capture).toHaveBeenCalledTimes(1));
      rerender(<SuccessPage {...props} />);
      rerender(<SuccessPage {...props} />);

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
      rerender(<SuccessPage {...props} />);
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
