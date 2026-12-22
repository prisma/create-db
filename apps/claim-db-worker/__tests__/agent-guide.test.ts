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
});

// Recorded from the routes before guide fetches were counted. Counting happens
// in the middleware, so the status, headers and body must stay as they were.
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
