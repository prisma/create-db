// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const context = vi.hoisted(() => vi.fn());
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: context }));

import { DELETE, GET, POST } from "@/app/mcp/route";
import { POST as createDatabase } from "@/app/v1/databases/route";
import { GET as listRegions } from "@/app/v1/regions/route";

const agentApi = vi.fn();

function request(path: string, init: RequestInit = {}) {
  return new Request(`https://create-db.prisma.io${path}`, init);
}

beforeEach(() => {
  agentApi.mockReset().mockImplementation(async () =>
    Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } })
  );
  context.mockReturnValue({
    env: { CREATE_DB_WORKER: { agentApi } },
    cf: { latitude: "48.85", longitude: "2.35", city: "Paris" },
  });
});

describe("the agent API on create-db.prisma.io", () => {
  it("passes a call on with the caller's address and place", async () => {
    const response = await POST(
      request("/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2025-11-25",
          "User-Agent": "claude-code/2.1",
          "cf-connecting-ip": "203.0.113.7",
          "x-forwarded-for": "198.51.100.1",
          Cookie: "session=secret",
          Authorization: "Bearer secret",
        },
        body: '{"id":"é"}',
      })
    );

    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(agentApi.mock.calls).toEqual([
      [
        {
          method: "POST",
          path: "/mcp",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": "2025-11-25",
            "user-agent": "claude-code/2.1",
          },
          body: '{"id":"é"}',
        },
        { ip: "203.0.113.7", latitude: "48.85", longitude: "2.35" },
      ],
    ]);
  });

  it("does not take the address from a header the caller can set", async () => {
    await createDatabase(
      request("/v1/databases", {
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.1", "x-real-ip": "198.51.100.1" },
      })
    );
    expect(agentApi.mock.calls[0]?.[0]).toMatchObject({
      path: "/v1/databases",
      body: null,
    });
    expect(agentApi.mock.calls[0]?.[1].ip).toBeNull();
  });

  it("leaves the wrong method to the create-db worker", async () => {
    agentApi.mockImplementation(async () => new Response(null, { status: 405 }));
    expect((await GET(request("/mcp"))).status).toBe(405);
    expect((await DELETE(request("/mcp", { method: "DELETE" }))).status).toBe(405);
  });

  it("answers 404 while the agent API is closed", async () => {
    agentApi.mockResolvedValue(null);
    for (const response of [
      await POST(request("/mcp", { method: "POST", body: "{}" })),
      await createDatabase(request("/v1/databases", { method: "POST" })),
      await listRegions(request("/v1/regions")),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not Found");
    }
  });

  it("refuses a body over 64 KB without passing it on", async () => {
    const response = await POST(
      request("/mcp", { method: "POST", body: "x".repeat(64 * 1024 + 1) })
    );
    expect(response.status).toBe(413);
    expect(agentApi).not.toHaveBeenCalled();
  });

  it("answers 503 and logs no details when the worker does not answer", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    agentApi.mockRejectedValue(new Error("postgresql://user:secret@host"));
    for (const env of [{ CREATE_DB_WORKER: { agentApi } }, {}]) {
      context.mockReturnValue({ env });
      const response = await listRegions(request("/v1/regions"));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: "service_unreachable",
        retryable: true,
      });
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
    log.mockRestore();
  });
});
