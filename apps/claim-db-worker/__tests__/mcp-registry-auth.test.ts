import { afterEach, expect, it, vi } from "vitest";
import { GET } from "../app/.well-known/mcp-registry-auth/route";

afterEach(() => vi.useRealTimers());

it("serves one MCP registry proof record, only until it expires", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-12-30T14:59:59Z") });
  const response = GET();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
  expect(await response.text()).toMatch(/^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/]{43}=\n$/);

  vi.setSystemTime(Date.parse("2026-12-30T15:00:00Z"));
  expect(GET().status).toBe(404);
});
