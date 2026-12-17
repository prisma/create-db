import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "../middleware";

const cookie = `temp_db_info=${encodeURIComponent(
  JSON.stringify({ projectId: "proj_1" })
)}`;

function webRequest(path = "/web/connect") {
  return new NextRequest(`http://localhost:3000${path}`, {
    headers: { cookie },
  });
}

describe("web middleware database check", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: true })));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it("skips the check on a dev server without INTEGRATION_TOKEN", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("INTEGRATION_TOKEN", "");

    const response = await middleware(webRequest());

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.headers.get("location")).toBeNull();
  });

  it("still checks on a dev server that has INTEGRATION_TOKEN", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("INTEGRATION_TOKEN", "token");

    const response = await middleware(webRequest());

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/db-unavailable"
    );
  });

  it("still checks in production, even without INTEGRATION_TOKEN", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("INTEGRATION_TOKEN", "");

    const response = await middleware(webRequest());

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/db-unavailable"
    );
  });

  it("lets a database the API still knows through", async () => {
    vi.stubEnv("NODE_ENV", "production");
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: false })));

    const response = await middleware(webRequest());

    expect(response.headers.get("location")).toBeNull();
  });
});
