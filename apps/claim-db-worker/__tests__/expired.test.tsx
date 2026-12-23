import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { useSearchParams } from "next/navigation";
import ExpiredPage from "../app/expired/page";

const mockFetch = vi.fn();
global.fetch = mockFetch;

const mockAssign = vi.fn();
Object.defineProperty(window, "location", {
  writable: true,
  value: {
    ...window.location,
    origin: "http://localhost:3000",
    assign: mockAssign,
  },
});

vi.mock("next/navigation", () => ({
  useSearchParams: vi.fn(),
}));

function withParams(query: string) {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as unknown as ReturnType<typeof useSearchParams>
  );
}

function sentRedirectUri(): string {
  const body = JSON.parse(
    (mockFetch.mock.calls[0]![1] as { body: string }).body
  );
  return body.redirectUri;
}

describe("expired database page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ authUrl: "https://auth.prisma.io/authorize?x=1" }),
    });
  });

  it("says the database expired and names the region of the new one", () => {
    withParams("projectID=proj_old&region=eu-central-1");
    render(<ExpiredPage />);

    expect(screen.getByText("This database has expired")).toBeInTheDocument();
    expect(screen.getByText("eu-central-1")).toBeInTheDocument();
    // A database created with a shorter --ttl is deleted before 72 hours.
    expect(document.body.textContent).toContain("wasn't claimed in time");
    expect(document.body.textContent).not.toContain("72 hours");
  });

  it("signs in to create and claim a new database in the same region, once", async () => {
    withParams("projectID=proj_old&region=eu-central-1");
    render(<ExpiredPage />);

    const button = screen.getByRole("button", {
      name: "Create and claim a new database",
    });
    fireEvent.click(button);
    expect(button).toBeDisabled();

    await waitFor(() =>
      expect(mockAssign).toHaveBeenCalledWith(
        "https://auth.prisma.io/authorize?x=1"
      )
    );
    expect(sentRedirectUri()).toBe(
      "http://localhost:3000/api/auth/callback?projectID=proj_old&region=eu-central-1&recover=1"
    );

    fireEvent.click(button);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("uses the default region when none is known", async () => {
    withParams("projectID=proj_old");
    render(<ExpiredPage />);

    expect(screen.getByText("us-east-1")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Create and claim a new database" })
    );

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(sentRedirectUri()).toBe(
      "http://localhost:3000/api/auth/callback?projectID=proj_old&region=us-east-1&recover=1"
    );
  });

  it("shows no button without a project ID", () => {
    withParams("");
    render(<ExpiredPage />);

    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
