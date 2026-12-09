import { describe, it, expect, beforeEach } from "vitest";
import {
  ACQ_SOURCE_STORAGE_KEY,
  acqSourceProperties,
  mergeAcqSource,
  parseAcqSource,
  readAcqSource,
  rememberAcqSource,
} from "../lib/acq-source";
import { POST } from "../app/api/auth/url/route";
import { NextRequest } from "next/server";

describe("parseAcqSource", () => {
  it("keeps listed values only, never direct or unknown", () => {
    expect(parseAcqSource("chatgpt")).toBe("chatgpt");
    expect(parseAcqSource(" Claude ")).toBe("claude");
    expect(parseAcqSource("direct")).toBeUndefined();
    expect(parseAcqSource("unknown")).toBeUndefined();
    expect(parseAcqSource("evil.example")).toBeUndefined();
    expect(parseAcqSource(42)).toBeUndefined();
  });
});

describe("mergeAcqSource", () => {
  it("keeps the stored first touch and takes the newest last touch", () => {
    const next = mergeAcqSource(
      { first: "chatgpt", last: "chatgpt" },
      new URLSearchParams("acq_source=google&first_acq_source=bing")
    );
    expect(next).toEqual({ first: "chatgpt", last: "google" });
  });

  it("fills the first touch from the last when only acq_source is there", () => {
    expect(mergeAcqSource({}, new URLSearchParams("acq_source=claude"))).toEqual({
      first: "claude",
      last: "claude",
    });
  });

  it("leaves the stored touches alone on a page without params", () => {
    expect(
      mergeAcqSource({ first: "gemini", last: "google" }, new URLSearchParams(""))
    ).toEqual({ first: "gemini", last: "google" });
  });
});

describe("rememberAcqSource", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("stores the landing's touches and reads them back", () => {
    rememberAcqSource("?acq_source=chatgpt&first_acq_source=chatgpt");
    rememberAcqSource("?projectID=p");
    expect(readAcqSource()).toEqual({ first: "chatgpt", last: "chatgpt" });
    expect(JSON.parse(window.localStorage.getItem(ACQ_SOURCE_STORAGE_KEY)!)).toEqual({
      first: "chatgpt",
      last: "chatgpt",
    });
  });

  it("ignores a tampered stored value", () => {
    window.localStorage.setItem(
      ACQ_SOURCE_STORAGE_KEY,
      JSON.stringify({ first: "<script>", last: "google" })
    );
    expect(readAcqSource()).toEqual({ first: undefined, last: "google" });
  });
});

describe("acqSourceProperties", () => {
  it("adds only the touches that exist", () => {
    expect(acqSourceProperties({})).toEqual({});
    expect(acqSourceProperties({ first: "chatgpt", last: "google" })).toEqual({
      "acq-source": "google",
      "first-acq-source": "chatgpt",
    });
  });
});

describe("auth url API with a source", () => {
  it("passes listed sources to sign-in and drops anything else", async () => {
    process.env.CLIENT_ID = "client-1";
    const authUrlFor = async (source: unknown) => {
      const response = await POST(
        new NextRequest("http://localhost:3000/api/auth/url", {
          method: "POST",
          body: JSON.stringify({
            redirectUri: "http://localhost:3000/api/auth/callback?projectID=p",
            source,
          }),
        })
      );
      return new URL(((await response.json()) as { authUrl: string }).authUrl);
    };

    const tagged = await authUrlFor({ first: "chatgpt", last: "google" });
    expect(tagged.searchParams.get("acq_source")).toBe("google");
    expect(tagged.searchParams.get("first_acq_source")).toBe("chatgpt");

    const junk = await authUrlFor({ first: "direct", last: "https://evil" });
    expect(junk.searchParams.has("acq_source")).toBe(false);
    expect(junk.searchParams.has("first_acq_source")).toBe(false);

    const none = await authUrlFor(undefined);
    expect(none.searchParams.has("acq_source")).toBe(false);
  });
});
