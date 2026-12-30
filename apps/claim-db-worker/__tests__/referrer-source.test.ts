import { describe, it, expect, beforeEach } from "vitest";
import {
  classifyClickIds,
  classifyUtm,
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
    // GitHub sends only its origin, also when returning from a sign-in.
    expect(classifyReferrer("https://github.com/")).toBeUndefined();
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

describe("classifyUtm", () => {
  it("names outside sources and skips this product's own tags", () => {
    expect(classifyUtm(new URLSearchParams("utm_source=chatgpt.com"))).toBe("chatgpt");
    expect(classifyUtm(new URLSearchParams("utm_source=Perplexity-app"))).toBe("perplexity");
    expect(classifyUtm(new URLSearchParams("utm_source=create-db-frontend&utm_medium=claim_button"))).toBeUndefined();
    expect(classifyUtm(new URLSearchParams("utm_source=chatgpt.com&utm_medium=connect_copy"))).toBeUndefined();
    expect(classifyUtm(new URLSearchParams("utm_source=create-db&utm_medium=cli"))).toBeUndefined();
    expect(classifyUtm(new URLSearchParams("utm_source=create_db_web"))).toBeUndefined();
    expect(classifyUtm(new URLSearchParams("utm_source=freebuff"))).toBeUndefined();
    expect(classifyUtm(new URLSearchParams("utm_source=__proto__"))).toBeUndefined();
  });

  it("wins over the referrer, like on prisma.io", () => {
    expect(
      landingSource(new URLSearchParams("utm_source=chatgpt.com"), "https://www.google.com/")
    ).toBe("chatgpt");
    expect(landingSource(new URLSearchParams("utm_source=chatgpt.com"), "")).toBe("chatgpt");
  });
});

describe("mergeAcqSource on a CLI claim link", () => {
  it("moves the last touch to dev_tool and keeps the first", () => {
    expect(
      mergeAcqSource(
        { first: "google", last: "google" },
        new URLSearchParams("projectID=p&utm_source=create-db&utm_medium=cli"),
        ""
      )
    ).toEqual({ first: "google", last: "dev_tool" });
    expect(
      mergeAcqSource({}, new URLSearchParams("utm_source=create-db&utm_medium=cli"), "")
    ).toEqual({ first: "dev_tool", last: "dev_tool" });
  });

  it.each(["mcp", "api"])("treats a claim link from create-db's %s like one of the CLI", (medium) => {
    const params = new URLSearchParams(`projectID=p&utm_source=create-db&utm_medium=${medium}`);
    expect(classifyUtm(params)).toBeUndefined();
    expect(
      mergeAcqSource({ first: "google", last: "google" }, params, "https://chatgpt.com/")
    ).toEqual({ first: "google", last: "dev_tool" });
  });

  it("lets a prisma.io parameter still win", () => {
    expect(
      mergeAcqSource({}, new URLSearchParams("acq_source=claude&utm_medium=cli"), "")
    ).toEqual({ first: "claude", last: "claude" });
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
