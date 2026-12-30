// __tests__/callback-api.test.ts
import { drainWorkerTasks } from "./worker-tasks";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GET } from "../app/api/auth/callback/route";
import { NextRequest } from "next/server";

afterEach(async () => {
  await drainWorkerTasks();
});

vi.mock("@/lib/env", () => ({
  getEnv: vi.fn(() => ({
    CLAIM_DB_RATE_LIMITER: {
      limit: vi.fn(() => Promise.resolve({ success: true })),
    },
    POSTHOG_API_KEY: "test-key",
    POSTHOG_PROXY_HOST: "https://proxyhog.prisma-data.net",
  })),
}));

vi.mock("@/lib/auth-utils", () => ({
  exchangeCodeForToken: vi.fn(),
  validateProject: vi.fn(),
}));

vi.mock("@/lib/response-utils", () => ({
  redirectToError: vi.fn(),
  redirectToSuccess: vi.fn(),
  getBaseUrl: vi.fn(() => "http://localhost:3000"),
}));

vi.mock("@/lib/project-transfer", () => ({
  transferProject: vi.fn(),
}));

vi.mock("@/lib/freebuff", () => ({
  reportFreebuffClaim: vi.fn(),
  linkFreebuffWorkspace: vi.fn(),
}));

const mockFetch = vi.fn();
global.fetch = mockFetch;

describe("auth callback API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("successful claim flow", () => {
    it("completes full OAuth callback and project transfer", async () => {
      const { exchangeCodeForToken, validateProject } = await import(
        "@/lib/auth-utils"
      );
      const { redirectToSuccess } = await import(
        "@/lib/response-utils"
      );
      const { transferProject } = await import("@/lib/project-transfer");

      vi.mocked(exchangeCodeForToken).mockResolvedValue({
        access_token: "test-token",
      });

      vi.mocked(validateProject).mockResolvedValue(undefined);

      vi.mocked(transferProject).mockResolvedValue({
        success: true,
        status: 200,
        transferResponse: {},
      });

      vi.mocked(redirectToSuccess).mockReturnValue(
        new Response(null, {
          status: 302,
          headers: { Location: "/success?projectID=test-project-123" },
        })
      );

      mockFetch
        // create_db:claim_callback_received
        .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: { workspace: { id: "wksp_test-workspace-123", name: "Acme" } },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: "db_test-database-123" }],
          }),
        })
        .mockResolvedValue({
          ok: true,
          json: async () => ({}),
        });

      const request = new NextRequest(
        "http://localhost:3000/api/auth/callback?code=test-code&state=0123456789abcdef0123456789abcdef&projectID=test-project-123",
        { headers: { cookie: "claim-state=0123456789abcdef0123456789abcdef" } }
      );

      await GET(request);

      expect(exchangeCodeForToken).toHaveBeenCalledWith(
        "test-code",
        expect.stringContaining("test-project-123")
      );
      expect(validateProject).toHaveBeenCalledWith("test-project-123");
      expect(transferProject).toHaveBeenCalledWith(
        "test-project-123",
        "test-token"
      );
      expect(redirectToSuccess).toHaveBeenCalledWith(
        request,
        "test-project-123",
        "test-workspace-123", // workspaceId
        "test-database-123", // databaseId
        { workspaceName: "Acme" }
      );

      await drainWorkerTasks();
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("proxyhog.prisma-data.net"),
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining("create_db:claim_successful"),
        })
      );

      const { linkFreebuffWorkspace, reportFreebuffClaim } = await import(
        "@/lib/freebuff"
      );
      expect(reportFreebuffClaim).toHaveBeenCalledWith("test-project-123");
      expect(linkFreebuffWorkspace).toHaveBeenCalledWith(
        "test-project-123",
        "test-workspace-123"
      );
    });

    it.each([
      { lookup: "project", failingPath: /test-project-123$/, workspaceId: "", workspaceName: "" },
      {
        lookup: "database",
        failingPath: /\/databases$/,
        workspaceId: "test-workspace-123",
        workspaceName: "Acme",
      },
    ])(
      "still completes the claim when the $lookup lookup after it fails",
      async ({ failingPath, workspaceId, workspaceName }) => {
        const { exchangeCodeForToken, validateProject } = await import(
          "@/lib/auth-utils"
        );
        const { redirectToError, redirectToSuccess } = await import(
          "@/lib/response-utils"
        );
        const { transferProject } = await import("@/lib/project-transfer");
        const { linkFreebuffWorkspace, reportFreebuffClaim } = await import(
          "@/lib/freebuff"
        );

        vi.mocked(exchangeCodeForToken).mockResolvedValue({
          access_token: "test-token",
        });
        vi.mocked(validateProject).mockResolvedValue(undefined);
        vi.mocked(transferProject).mockResolvedValue({
          success: true,
          status: 200,
          transferResponse: {},
        });
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (url: string) => {
          if (failingPath.test(String(url))) {
            throw new Error("network down");
          }
          return {
            ok: true,
            json: async () => ({
              data: { workspace: { id: "wksp_test-workspace-123", name: "Acme" } },
            }),
          };
        });

        const request = new NextRequest(
          "http://localhost:3000/api/auth/callback?code=test-code&state=0123456789abcdef0123456789abcdef&projectID=test-project-123",
        { headers: { cookie: "claim-state=0123456789abcdef0123456789abcdef" } }
        );
        await GET(request);

        expect(redirectToError).not.toHaveBeenCalled();
        expect(redirectToSuccess).toHaveBeenCalledWith(
          request,
          "test-project-123",
          workspaceId,
          "",
          { workspaceName }
        );
        expect(reportFreebuffClaim).toHaveBeenCalledWith("test-project-123");
        // Reported before the lookups, so a slow one cannot lose the report.
        const projectLookup = mockFetch.mock.calls.findIndex(([url]) =>
          String(url).endsWith("/test-project-123")
        );
        expect(
          vi.mocked(reportFreebuffClaim).mock.invocationCallOrder[0]
        ).toBeLessThan(mockFetch.mock.invocationCallOrder[projectLookup]!);
        // The create-db worker ignores an empty workspace id.
        expect(linkFreebuffWorkspace).toHaveBeenCalledWith(
          "test-project-123",
          workspaceId
        );

        await drainWorkerTasks();
        const claimed = mockFetch.mock.calls
          .filter(([url]) => String(url).includes("proxyhog"))
          .map(([, init]) => JSON.parse((init as { body: string }).body))
          .filter(({ event }) => event === "create_db:claim_successful");
        expect(claimed).toHaveLength(1);
        expect(JSON.stringify(mockFetch.mock.calls)).not.toContain("Acme");
        // An id that is not known is left out, not sent as an empty string.
        expect(claimed[0].properties["workspace-id"]).toBe(
          workspaceId || undefined
        );
        expect(claimed[0].properties).not.toHaveProperty("database-id");
      }
    );
  });

  describe("error handling", () => {
    it("handles missing parameters", async () => {
      const { redirectToError } = await import("@/lib/response-utils");

      vi.mocked(redirectToError).mockReturnValue(
        new Response(null, {
          status: 302,
          headers: { Location: "/error" },
        })
      );

      const request = new NextRequest(
        "http://localhost:3000/api/auth/callback?code=test-code"
      );

      await GET(request);

      expect(redirectToError).toHaveBeenCalledWith(
        request,
        "Missing State Parameter",
        "Please try again."
      );
    });

    it("handles auth token exchange failure", async () => {
      const { exchangeCodeForToken } = await import("@/lib/auth-utils");
      const { redirectToError } = await import("@/lib/response-utils");

      vi.mocked(exchangeCodeForToken).mockRejectedValue(
        new Error("Invalid authorization code")
      );

      vi.mocked(redirectToError).mockReturnValue(
        new Response(null, {
          status: 302,
          headers: { Location: "/error" },
        })
      );

      const request = new NextRequest(
        "http://localhost:3000/api/auth/callback?code=invalid-code&state=0123456789abcdef0123456789abcdef&projectID=test-project-123",
        { headers: { cookie: "claim-state=0123456789abcdef0123456789abcdef" } }
      );

      await GET(request);

      expect(redirectToError).toHaveBeenCalledWith(
        request,
        "Authentication Failed",
        "Failed to authenticate with Prisma. Please try again.",
        "Invalid authorization code"
      );
    });

    it("handles project transfer failure", async () => {
      const { exchangeCodeForToken, validateProject } = await import(
        "@/lib/auth-utils"
      );
      const { redirectToError } = await import("@/lib/response-utils");
      const { transferProject } = await import("@/lib/project-transfer");

      vi.mocked(exchangeCodeForToken).mockResolvedValue({
        access_token: "test-token",
      });

      vi.mocked(validateProject).mockResolvedValue(undefined);

      vi.mocked(transferProject).mockResolvedValue({
        success: false,
        status: 403,
        error: "Insufficient permissions",
        transferResponse: {},
      });

      vi.mocked(redirectToError).mockReturnValue(
        new Response(null, {
          status: 302,
          headers: { Location: "/error" },
        })
      );

      const request = new NextRequest(
        "http://localhost:3000/api/auth/callback?code=test-code&state=0123456789abcdef0123456789abcdef&projectID=test-project-123",
        { headers: { cookie: "claim-state=0123456789abcdef0123456789abcdef" } }
      );

      await GET(request);

      expect(redirectToError).toHaveBeenCalledWith(
        request,
        "Transfer Failed",
        "Failed to transfer the project. Please try again.",
        expect.stringContaining("Insufficient permissions")
      );

      const { reportFreebuffClaim } = await import("@/lib/freebuff");
      expect(reportFreebuffClaim).not.toHaveBeenCalled();
    });
  });
});
