import { describe, it, expect } from "vitest";
import {
  claimCallbackUrl,
  parseRegion,
  readClaimCallback,
} from "@/lib/claim-callback";
import {
  ProjectCheckError,
  TokenExchangeError,
  isInvalidGrant,
  isProjectGone,
} from "@/lib/auth-errors";

describe("claim callback URL", () => {
  it("is the plain callback URL for a plain claim", () => {
    expect(
      claimCallbackUrl("https://create-db.prisma.io", {
        projectID: "proj_1",
      }).toString()
    ).toBe("https://create-db.prisma.io/api/auth/callback?projectID=proj_1");
  });

  it("reads back exactly what it wrote, so the token exchange matches sign-in", () => {
    const written = claimCallbackUrl("https://create-db.prisma.io", {
      projectID: "proj_1",
      region: "ap-southeast-1",
      recover: true,
      retry: true,
    });
    // Sign-in appends its own parameters to the callback.
    const received = new URL(written);
    received.searchParams.set("code", "c");
    received.searchParams.set("state", "s");

    const rebuilt = claimCallbackUrl(
      "https://create-db.prisma.io",
      readClaimCallback(received.searchParams, "proj_1")
    );
    expect(rebuilt.toString()).toBe(written.toString());
    expect(rebuilt.toString()).toBe(
      "https://create-db.prisma.io/api/auth/callback?projectID=proj_1&region=ap-southeast-1&recover=1&retry=1"
    );
  });

  it("keeps region ids only", () => {
    expect(parseRegion("us-east-1")).toBe("us-east-1");
    expect(parseRegion(" EU-West-3 ")).toBe("eu-west-3");
    expect(parseRegion("europe")).toBeUndefined();
    expect(parseRegion("us-east-1&recover=1")).toBeUndefined();
    expect(parseRegion(null)).toBeUndefined();
  });
});

describe("auth errors", () => {
  it("recognises invalid_grant in a JSON or text response", () => {
    expect(
      isInvalidGrant(new TokenExchangeError(400, '{"error":"invalid_grant"}'))
    ).toBe(true);
    expect(
      isInvalidGrant(new TokenExchangeError(400, "error=invalid_grant"))
    ).toBe(true);
    expect(
      isInvalidGrant(new TokenExchangeError(401, '{"error":"invalid_client"}'))
    ).toBe(false);
    expect(isInvalidGrant(new Error("invalid_grant"))).toBe(false);
  });

  it("keeps the old error messages", () => {
    expect(new TokenExchangeError(400, "x").message).toBe(
      "Token exchange failed - Status: 400, Response: x"
    );
    expect(new ProjectCheckError(404, "y").message).toBe(
      "Project check failed - Status: 404, Response: y"
    );
  });

  it("treats only a 404 as a deleted project", () => {
    expect(isProjectGone(new ProjectCheckError(404, ""))).toBe(true);
    expect(isProjectGone(new ProjectCheckError(403, ""))).toBe(false);
    expect(isProjectGone(new Error("Status: 404"))).toBe(false);
  });
});
