import { describe, expect, it } from "vitest";
import { GET as getSkill } from "../app/SKILL.md/route";
import { GET as getIndex } from "../app/llms.txt/route";

describe.each([
  ["llms.txt", getIndex],
  ["SKILL.md", getSkill],
] as const)("%s", (file, get) => {
  it("serves the creation and recovery instructions as plain text", async () => {
    const response = get();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
    const text = await response.text();
    if (file === "SKILL.md") {
      expect(text).toMatch(/^---\nname: create-db\ndescription: .+\n---\n/);
    }
    expect(text).toContain("npx create-db@latest --json");
    expect(text).toContain("claimUrl");
    expect(text).toContain("deletionDate");
    expect(text).toContain("no_connection_string");
    expect(text).toContain("rate_limited");
    expect(text).toContain("claim <projectId> --json");
  });

  it("says which connection string goes where", async () => {
    const text = await get().text();
    expect(text).toContain("Use pooledConnectionString in the app at runtime");
    expect(text).toContain(
      "connectionString, the direct one, for migrations and Prisma Studio"
    );
    expect(text).toContain("If pooledConnectionString is absent");
    expect(text).toContain(
      "DATABASE_URL (direct), DATABASE_URL_POOLED, CLAIM_URL and DATABASE_EXPIRES_AT"
    );
    expect(text).not.toContain("connectionString as DATABASE_URL");
  });

  it("names the Node.js version and the apps that need the direct connection", async () => {
    const text = await get().text();
    expect(text).toContain("It needs Node.js 20.12 or newer.");
    expect(text).toContain(
      "LISTEN/NOTIFY, session-level SET, or queries that can run longer than 10 minutes needs connectionString at runtime too"
    );
    expect(text).toContain(
      "If the connectionString host is pooled.db.prisma.io, no direct connection was returned"
    );
  });

  it("says how to re-check the claim link, with and without a project ID", async () => {
    const text = await get().text();
    expect(text).toContain("npx create-db@latest status --json");
    expect(text).toContain("reads CLAIM_URL from .env");
    expect(text).toContain("If --env .env was written (the create command exited with code 0)");
    expect(text).toContain("remainingSeconds");
    expect(text).toContain("npx create-db@latest status <projectId> --json");
  });
});

// The full response of each route. Guide fetches are counted in the middleware,
// which must not change the status, headers or body. Update the snapshot only
// when the guide text changes.
describe.each([
  ["llms.txt", getIndex],
  ["SKILL.md", getSkill],
] as const)("%s response", (_file, get) => {
  it("is unchanged", async () => {
    const response = get();
    expect({
      status: response.status,
      headers: [...response.headers],
      body: await response.text(),
    }).toMatchSnapshot();
  });
});
