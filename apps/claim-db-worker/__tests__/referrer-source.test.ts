import { describe, it, expect, beforeEach } from "vitest";
import {
  classifyClickIds,
  classifyReferrer,
  landingSource,
} from "../lib/referrer-source";
import { mergeAcqSource, readAcqSource, rememberAcqSource } from "../lib/acq-source";

describe("classifyReferrer", () => {
  it("names search engines, assistants and social sites by host", () => {
    expect(classifyReferrer("https://www.google.com/")).toBe("google");
    expect(classifyReferrer("https://www.google.co.uk/search?q=x")).toBe("google");
    expect(classifyReferrer("https://www.bing.com/")).toBe("bing");
    expect(classifyReferrer("https://chatgpt.com/")).toBe("chatgpt");
    expect(classifyReferrer("https://claude.ai/chat/abc")).toBe("claude");
    expect(classifyReferrer("https://www.perplexity.ai/")).toBe("perplexity");
    expect(classifyReferrer("https://old.reddit.com/r/x")).toBe("social");
    expect(classifyReferrer("android-app://com.openai.chatgpt/")).toBe("chatgpt");
    expect(classifyReferrer("https://mail.google.com/")).toBe("other");
    expect(classifyReferrer("https://blog.example.dev/post")).toBe("other");
  });

  it("names nothing for our own domains, sign-in pages and bad input", () => {
    expect(classifyReferrer("https://www.prisma.io/docs")).toBeUndefined();
    expect(classifyReferrer("https://create-db.prisma.io/claim")).toBeUndefined();
    expect(classifyReferrer("https://auth.prisma.io/authorize")).toBeUndefined();
    expect(classifyReferrer("https://console.prisma.io/")).toBeUndefined();
    expect(classifyReferrer("https://accounts.google.com/")).toBeUndefined();
    expect(classifyReferrer("https://github.com/login/oauth")).toBeUndefined();
    expect(classifyReferrer("")).toBeUndefined();
    expect(classifyReferrer(null)).toBeUndefined();
    expect(classifyReferrer("not a url")).toBeUndefined();
    expect(classifyReferrer("javascript:alert(1)")).toBeUndefined();
    expect(classifyReferrer("https://user:pw@google.com/")).toBeUndefined();
  });

  it("ignores inherited object keys", () => {
    expect(classifyReferrer("https://constructor/")).toBe("other");
    expect(classifyReferrer("android-app://__proto__/")).toBe("other");
  });
});

describe("classifyClickIds and landingSource", () => {
  it("lets a click id win over the referrer", () => {
    expect(classifyClickIds(new URLSearchParams("gclid=abc"))).toBe("google");
    expect(classifyClickIds(new URLSearchParams("msclkid=abc"))).toBe("bing");
    expect(classifyClickIds(new URLSearchParams("gclid="))).toBeUndefined();
    expect(
      landingSource(new URLSearchParams("gclid=abc"), "https://chatgpt.com/")
    ).toBe("google");
    expect(landingSource(new URLSearchParams(""), "https://chatgpt.com/")).toBe(
      "chatgpt"
    );
  });

  it("does not read this site's own campaign tags", () => {
    expect(
      landingSource(
        new URLSearchParams("utm_source=create-db-frontend&utm_medium=claim_button"),
        ""
      )
    ).toBeUndefined();
  });
});

describe("mergeAcqSource with a referrer", () => {
  it("uses the referrer when the landing has no acq_source", () => {
    expect(mergeAcqSource({}, new URLSearchParams(""), "https://www.google.com/")).toEqual({
      first: "google",
      last: "google",
    });
  });

  it("lets a prisma.io parameter win over the referrer", () => {
    expect(
      mergeAcqSource(
        {},
        new URLSearchParams("acq_source=chatgpt"),
        "https://www.google.com/"
      )
    ).toEqual({ first: "chatgpt", last: "chatgpt" });
    expect(
      mergeAcqSource(
        {},
        new URLSearchParams("first_acq_source=claude"),
        "https://www.bing.com/"
      )
    ).toEqual({ first: "claude", last: "claude" });
  });

  it("keeps the stored first touch and moves the last touch", () => {
    expect(
      mergeAcqSource(
        { first: "chatgpt", last: "chatgpt" },
        new URLSearchParams(""),
        "https://www.bing.com/"
      )
    ).toEqual({ first: "chatgpt", last: "bing" });
  });

  it("changes nothing for an internal hop or no referrer", () => {
    const stored = { first: "google", last: "google" } as const;
    expect(
      mergeAcqSource(stored, new URLSearchParams(""), "https://auth.prisma.io/x")
    ).toEqual(stored);
    expect(mergeAcqSource(stored, new URLSearchParams(""), "")).toEqual(stored);
    expect(mergeAcqSource({}, new URLSearchParams(""), undefined)).toEqual({
      first: undefined,
      last: undefined,
    });
  });
});

describe("rememberAcqSource with a referrer", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("stores a referrer touch and keeps it across later internal pages", () => {
    rememberAcqSource("", "https://www.google.com/");
    rememberAcqSource("?projectID=p&utm_source=create-db-frontend&utm_medium=claim_button", "");
    rememberAcqSource("", "https://auth.prisma.io/authorize");
    expect(readAcqSource()).toEqual({ first: "google", last: "google" });
  });
});
