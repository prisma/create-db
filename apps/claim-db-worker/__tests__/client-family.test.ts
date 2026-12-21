import { describe, expect, it } from "vitest";
import { clientFamily } from "@/lib/client-family";
import { USER_AGENTS } from "./user-agents";

describe("clientFamily", () => {
  it.each(USER_AGENTS)("names %s for %s", (family, userAgent) => {
    expect(clientFamily(userAgent)).toBe(family);
  });

  it("ignores letter case", () => {
    expect(clientFamily("GPTBOT/1.3")).toBe("gptbot");
    expect(clientFamily("CURL/8.5.0")).toBe("curl");
  });

  it.each([null, undefined, "", "   "])("names none for %j", (userAgent) => {
    expect(clientFamily(userAgent)).toBe("none");
  });

  it("only looks at the start of a very long header", () => {
    expect(clientFamily(`${"x".repeat(600)} GPTBot/1.3`)).toBe("other");
  });

  it("never returns text from the header", () => {
    const families = new Set<string>(USER_AGENTS.map(([family]) => family));
    families.add("none");
    for (const userAgent of [
      "some-private-tool/9.9 (owner@example.test)",
      "Mozilla/5.0 (compatible; SecretBot/1.0; token=abc123)",
      "curl/8.5.0 internal-host-name",
    ]) {
      expect(families.has(clientFamily(userAgent))).toBe(true);
    }
  });
});
