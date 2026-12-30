import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { useSearchParams } from "next/navigation";
import { NextRequest } from "next/server";
import ErrorPage from "../app/error/page";
import { POST as checkDatabaseStatus } from "../app/api/check-db-status/route";
import { POST as createDatabase } from "../app/api/create-db/route";
import { createTemporaryDatabase } from "@/lib/create-database";
import { ERROR_MESSAGES } from "@/lib/error-messages";
import { redirectToError } from "@/lib/response-utils";

vi.mock("next/navigation", () => ({ useSearchParams: vi.fn() }));
vi.mock("@/lib/create-database", () => ({ createTemporaryDatabase: vi.fn() }));

const CAUSE = 'Status: 500\nResponse: {"error":"upstream-text"}';
const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function errorUrl(headers: Record<string, string>, cause?: string) {
  const request = new NextRequest("https://create-db.prisma.io/api/auth/callback", { headers });
  const response = redirectToError(request, "transfer-failed", cause);
  return new URL(response.headers.get("location")!);
}

describe("redirectToError", () => {
  it("logs the cause and puts only a request id into the URL", () => {
    const url = errorUrl({ "cf-ray": "8f2b1c3d4e5f6a7b-NRT" }, CAUSE);

    expect(url.pathname).toBe("/error");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      code: "transfer-failed",
      requestId: "8f2b1c3d4e5f6a7b-NRT",
    });
    expect(logged.mock.calls).toEqual([
      [`Transfer Failed (request 8f2b1c3d4e5f6a7b-NRT): ${CAUSE}`],
    ]);
  });

  it.each([[{}], [{ "cf-ray": "<b>not a ray</b>" }]])(
    "makes an id when Cloudflare sent none (%j)",
    (headers) => {
      const requestId = errorUrl(headers, CAUSE).searchParams.get("requestId");
      expect(requestId).toMatch(UUID);
      expect(logged.mock.calls[0]![0]).toContain(requestId);
    }
  );

  it("cuts a long cause in the log", () => {
    errorUrl({}, "x".repeat(5000));
    expect(logged.mock.calls[0]![0].length).toBeLessThan(1200);
  });

  it("logs nothing and shows no id without a cause", () => {
    expect(errorUrl({}).searchParams.has("requestId")).toBe(false);
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("error page", () => {
  function show(query: Record<string, string>) {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(query) as unknown as ReturnType<typeof useSearchParams>
    );
    render(<ErrorPage />);
  }

  it.each(Object.entries(ERROR_MESSAGES))("has the text for %s", (code, text) => {
    show({ code });
    expect(screen.getByRole("heading").textContent).toBe(text.title);
    expect(screen.getByText(text.message)).toBeTruthy();
  });

  it.each([[{}], [{ code: "nope" }], [{ code: "constructor" }], [{ title: "Made-up title", message: "Made-up text" }]])(
    "has the general text for anything else (%j)",
    (query) => {
      show(query);
      expect(screen.getByRole("heading").textContent).toBe("Unexpected Error");
      expect(document.body.textContent).not.toContain("Made-up");
    }
  );

  it("shows the request id", () => {
    show({ code: "transfer-failed", requestId: "8f2b1c3d4e5f6a7b-NRT" });
    expect(screen.getByRole("heading").textContent).toBe("Transfer Failed");
    expect(screen.getByText("8f2b1c3d4e5f6a7b-NRT")).toBeTruthy();
  });

  it("shows neither details nor an id that does not look like one", () => {
    show({ code: "transfer-failed", details: "upstream-text", requestId: "call us at example.test" });
    expect(document.body.textContent).not.toContain("upstream-text");
    expect(document.body.textContent).not.toContain("example.test");
    expect(document.body.textContent).not.toContain("request ID");
  });
});

describe("API routes", () => {
  it("answers a failed create without the upstream's text", async () => {
    vi.mocked(createTemporaryDatabase).mockRejectedValue(new Error("Prisma API error: 500 upstream-text"));

    const response = await createDatabase();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to create database" });
  });

  it.each([["../workspaces"], ["proj_1?x=1"], [""], [undefined], [{ id: "proj_1" }]])(
    "looks up nothing but a project id (%j)",
    async (projectId) => {
      const fetchMock = vi.spyOn(globalThis, "fetch");

      const response = await checkDatabaseStatus(
        new NextRequest("https://create-db.prisma.io/api/check-db-status", {
          method: "POST",
          body: JSON.stringify({ projectId }),
        })
      );

      expect(await response.json()).toEqual({ error: true });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );
});
