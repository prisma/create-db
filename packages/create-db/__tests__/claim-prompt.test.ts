import { describe, it, expect, vi } from "vitest";
import {
  isCI,
  shouldOfferToOpenClaimUrl,
  offerToOpenClaimUrl,
  OPEN_CLAIM_URL_PROMPT,
} from "../src/cli/claim-prompt.js";

const CLAIM_URL =
  "https://create-db.prisma.io/claim?projectID=proj_test&utm_content=default";

const noFlags = { json: false, quiet: false, open: false };
const terminal = { stdin: { isTTY: true }, stdout: { isTTY: true } };

describe("isCI", () => {
  it("is false without CI variables", () => {
    expect(isCI({})).toBe(false);
    expect(isCI({ HOME: "/home/me", TERM: "xterm-256color" })).toBe(false);
  });

  it.each([
    ["CI", "true"],
    ["CI", "1"],
    ["CONTINUOUS_INTEGRATION", "true"],
    ["GITHUB_ACTIONS", "true"],
    ["GITLAB_CI", "true"],
    ["CIRCLECI", "true"],
    ["BUILDKITE", "true"],
    ["JENKINS_URL", "https://jenkins.example.com/"],
    ["TF_BUILD", "True"],
    ["CODEBUILD_BUILD_ID", "build:1"],
    ["VERCEL", "1"],
  ])("is true when %s=%s", (name, value) => {
    expect(isCI({ [name]: value })).toBe(true);
  });

  it("ignores CI variables set to an empty string, false or 0", () => {
    expect(isCI({ CI: "" })).toBe(false);
    expect(isCI({ CI: "false" })).toBe(false);
    expect(isCI({ CI: "FALSE" })).toBe(false);
    expect(isCI({ CI: "0" })).toBe(false);
  });

  it("still detects a CI service when the job sets CI=false", () => {
    expect(isCI({ CI: "false", GITHUB_ACTIONS: "true" })).toBe(true);
  });
});

describe("shouldOfferToOpenClaimUrl", () => {
  it("asks a person at a terminal, outside CI, without --json", () => {
    expect(shouldOfferToOpenClaimUrl(noFlags, {}, terminal)).toBe(true);
  });

  it("never asks in CI", () => {
    expect(shouldOfferToOpenClaimUrl(noFlags, { CI: "true" }, terminal)).toBe(
      false
    );
    expect(
      shouldOfferToOpenClaimUrl(noFlags, { GITHUB_ACTIONS: "true" }, terminal)
    ).toBe(false);
  });

  it("never asks with --json", () => {
    expect(
      shouldOfferToOpenClaimUrl({ ...noFlags, json: true }, {}, terminal)
    ).toBe(false);
  });

  it("never asks when stdin isn't a terminal", () => {
    expect(
      shouldOfferToOpenClaimUrl(
        noFlags,
        {},
        { stdin: { isTTY: false }, stdout: { isTTY: true } }
      )
    ).toBe(false);
    expect(
      shouldOfferToOpenClaimUrl(
        noFlags,
        {},
        { stdin: {}, stdout: { isTTY: true } }
      )
    ).toBe(false);
  });

  it("never asks when stdout isn't a terminal", () => {
    expect(
      shouldOfferToOpenClaimUrl(
        noFlags,
        {},
        { stdin: { isTTY: true }, stdout: { isTTY: false } }
      )
    ).toBe(false);
    expect(
      shouldOfferToOpenClaimUrl(
        noFlags,
        {},
        { stdin: { isTTY: true }, stdout: {} }
      )
    ).toBe(false);
  });

  it("never asks with --quiet or --open", () => {
    expect(
      shouldOfferToOpenClaimUrl({ ...noFlags, quiet: true }, {}, terminal)
    ).toBe(false);
    expect(
      shouldOfferToOpenClaimUrl({ ...noFlags, open: true }, {}, terminal)
    ).toBe(false);
  });
});

describe("offerToOpenClaimUrl", () => {
  const setup = (answer: boolean | symbol, openSucceeds = true) => {
    const deps = {
      confirm: vi.fn(async () => answer),
      open: vi.fn(() =>
        openSucceeds
          ? ({ success: true } as const)
          : ({ success: false, error: "xdg-open not found" } as const)
      ),
      warn: vi.fn(),
    };
    return deps;
  };

  it("asks with Yes as the default, so Enter opens the page", async () => {
    const deps = setup(true);
    await offerToOpenClaimUrl(CLAIM_URL, deps);
    expect(deps.confirm).toHaveBeenCalledWith({
      message: OPEN_CLAIM_URL_PROMPT,
      initialValue: true,
    });
    expect(OPEN_CLAIM_URL_PROMPT).toBe(
      "Open the claim page in your browser? (Y/n)"
    );
  });

  it("opens the claim URL on yes", async () => {
    const deps = setup(true);
    await expect(offerToOpenClaimUrl(CLAIM_URL, deps)).resolves.toBe("opened");
    expect(deps.open).toHaveBeenCalledWith(CLAIM_URL);
    expect(deps.warn).not.toHaveBeenCalled();
  });

  it("does nothing on no", async () => {
    const deps = setup(false);
    await expect(offerToOpenClaimUrl(CLAIM_URL, deps)).resolves.toBe(
      "declined"
    );
    expect(deps.open).not.toHaveBeenCalled();
  });

  it("does nothing when the prompt is cancelled", async () => {
    const deps = setup(Symbol("clack:cancel"));
    await expect(offerToOpenClaimUrl(CLAIM_URL, deps)).resolves.toBe(
      "declined"
    );
    expect(deps.open).not.toHaveBeenCalled();
  });

  it("warns, without failing, when the browser can't be opened", async () => {
    const deps = setup(true, false);
    await expect(offerToOpenClaimUrl(CLAIM_URL, deps)).resolves.toBe("failed");
    expect(deps.warn).toHaveBeenCalledTimes(1);
    expect(deps.warn.mock.calls[0][0]).toContain("xdg-open not found");
  });
});
