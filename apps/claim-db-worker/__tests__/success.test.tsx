// __tests__/success.test.tsx
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { useSearchParams } from "next/navigation";
import SuccessPage from "../app/success/page";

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
    it("says the database is saved, and makes no connection-string promise", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessPage />);

      expect(
        screen.getByRole("heading", { level: 1, name: "Your database is saved" })
      ).toBeInTheDocument();
      expect(
        screen.getByText("It's in your Prisma account now and won't be deleted.")
      ).toBeInTheDocument();
      expect(screen.queryByText(/connection string/i)).toBeNull();
    });

    it("after a recovery, says the new database has its own connection string", () => {
      mockSearchParams.set("projectID", "new123");
      mockSearchParams.set("recovered", "1");
      render(<SuccessPage />);

      expect(
        screen.getByRole("heading", { level: 1, name: "Your new database is saved" })
      ).toBeInTheDocument();
      expect(screen.getByText(/has its own connection string/)).toBeInTheDocument();
      mockSearchParams.delete("recovered");
    });

    it("offers the Console as one optional link, no setup step", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessPage />);

      expect(screen.getAllByRole("link")).toHaveLength(1);
      expect(screen.queryByText(/create (a|another) (new )?database/i)).toBeNull();
    });

    it("deep-links the Console to the claimed database", () => {
      mockSearchParams.set("projectID", "proj123");
      mockSearchParams.set("workspaceId", "ws123");
      mockSearchParams.set("databaseId", "db123");
      render(<SuccessPage />);

      expect(
        screen.getByText("Open it in the Console").closest("a")
      ).toHaveAttribute("href", "https://console.prisma.io/ws123/proj123/db123");
      mockSearchParams.delete("workspaceId");
      mockSearchParams.delete("databaseId");
    });

    it("never puts a value that isn't an id into the Console link", () => {
      mockSearchParams.set("projectID", "proj123");
      mockSearchParams.set("workspaceId", "//evil.example");
      mockSearchParams.set("databaseId", "db123");
      render(<SuccessPage />);

      expect(
        screen.getByText("Open it in the Console").closest("a")
      ).toHaveAttribute("href", "https://console.prisma.io/");
      mockSearchParams.delete("workspaceId");
      mockSearchParams.delete("databaseId");
    });

    it("renders console link to use database", () => {
      mockSearchParams.set("projectID", "test-project-123");
      render(<SuccessPage />);

      const consoleLink = screen.getByText("Open it in the Console");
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
});
