import { describe, it, expect, vi } from "vitest";
import { buildClaimUrl, setClaimUrlParam } from "../src/core/claim-url.js";
import { createDatabaseCore } from "../src/core/database.js";

const ORIGIN = "https://create-db.prisma.io";

describe("buildClaimUrl", () => {
  it("round-trips a user agent with a space, & and #", () => {
    const claimUrl = buildClaimUrl(ORIGIN, {
      projectId: "proj_123",
      utmSource: "a b&c#d",
    });
    const url = new URL(claimUrl);
    expect(url.origin + url.pathname).toBe(`${ORIGIN}/claim`);
    expect(url.hash).toBe("");
    expect(url.searchParams.get("utm_source")).toBe("a b&c#d");
    expect(url.searchParams.get("projectID")).toBe("proj_123");
    expect(url.searchParams.get("utm_medium")).toBe("cli");
    expect([...url.searchParams.keys()]).toEqual([
      "projectID",
      "utm_source",
      "utm_medium",
    ]);
  });

  it("keeps a plain claim URL readable", () => {
    expect(
      buildClaimUrl(ORIGIN, { projectId: "proj_123", utmSource: "create-db" })
    ).toBe(`${ORIGIN}/claim?projectID=proj_123&utm_source=create-db&utm_medium=cli`);
  });

  it("accepts a worker URL with a trailing slash or a path", () => {
    expect(
      buildClaimUrl(`${ORIGIN}/`, { projectId: "p", utmSource: "create-db" })
        .startsWith(`${ORIGIN}/claim?`)
    ).toBe(true);
    expect(
      buildClaimUrl("http://127.0.0.1:9999/prefix", { projectId: "p", utmSource: "x" })
        .startsWith("http://127.0.0.1:9999/prefix/claim?")
    ).toBe(true);
  });

  it("adds utm_content when given", () => {
    const url = new URL(
      buildClaimUrl(ORIGIN, { projectId: "p", utmSource: "x", utmContent: "json" })
    );
    expect(url.searchParams.get("utm_content")).toBe("json");
  });
});

describe("setClaimUrlParam", () => {
  it("adds a param without breaking an encoded user agent", () => {
    const claimUrl = buildClaimUrl(ORIGIN, { projectId: "proj_123", utmSource: "a b&c#d" });
    const url = new URL(setClaimUrlParam(claimUrl, "utm_content", "env"));
    expect(url.searchParams.get("utm_source")).toBe("a b&c#d");
    expect(url.searchParams.get("projectID")).toBe("proj_123");
    expect(url.searchParams.get("utm_content")).toBe("env");
  });

  it("replaces an earlier value", () => {
    const tagged = setClaimUrlParam(
      setClaimUrlParam(`${ORIGIN}/claim?projectID=p`, "utm_content", "json"),
      "utm_content",
      "env"
    );
    expect(new URL(tagged).searchParams.getAll("utm_content")).toEqual(["env"]);
  });
});

describe("claim worker configuration", () => {
  it.each([
    "localhost",
    "http://",
    "file:///tmp/test",
    "https://user:secret@example.com",
    "https://example.com/?token=secret",
    "https://example.com/#fragment",
  ])("rejects %s before creating a database", async (claimWorkerUrl) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ data: { id: "proj_a" } })
    );
    try {
      const result = await createDatabaseCore(
        "us-east-1",
        "https://create.example.com",
        claimWorkerUrl
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: false,
        error: "invalid_claim_url",
        message: expect.stringContaining("CLAIM_DB_WORKER_URL"),
      });
      expect(JSON.stringify(result)).not.toContain("secret");
    } finally {
      fetch.mockRestore();
    }
  });
});
