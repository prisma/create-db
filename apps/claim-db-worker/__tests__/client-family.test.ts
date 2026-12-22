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

  it("still finds the client in a header with other scripts and symbols", () => {
    expect(
      clientFamily("Mozilla/5.0 (Linux; Ünïcode 日本語 🤖) GPTBot/1.3")
    ).toBe("gptbot");
    expect(clientFamily("\u00a0curl/8.5.0\u00a0")).toBe("curl");
  });

  it.each([
    ["non-ASCII text only", "日本語クローラー/1.0 🤖"],
    ["control characters", "\u0000\u0001\t\r\n\u007f"],
    ["a lone surrogate", "\ud83d"],
    ["regex syntax", "(((((.*+?^${}[]|\\"],
    ["one megabyte of one letter", "a".repeat(1_000_000)],
    ["one megabyte of spaces", " ".repeat(1_000_000)],
    ["a long run that almost matches", "bo".repeat(500_000)],
    ["a number passed by mistake", 42 as unknown as string],
    ["an object passed by mistake", {} as unknown as string],
  ])("names a family from the list for %s", (_name, userAgent) => {
    const families = new Set<string>(USER_AGENTS.map(([family]) => family));
    families.add("none");
    const started = performance.now();

    expect(families.has(clientFamily(userAgent))).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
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
