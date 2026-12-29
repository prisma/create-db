import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { claimPageVariant } from "../../../apps/claim-db-worker/lib/claim-page-variant.js";
import { formatFinalStep, formatJsonResult, openUrlInBrowser } from "../src/cli/output.js";
import type { DatabaseResult } from "../src/types.js";
import { agentQuestionVariant } from "../src/utils/agent-question-variant.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: vi.fn(() => ({ status: 0 })),
}));
vi.mock("child_process", async (original) => ({
  ...(await original<typeof import("child_process")>()),
  spawnSync: vi.fn(() => ({ status: 0 })),
}));

const LINK_ID = "proj_LINK";
const QUESTION_ID = "proj_ASK";

const result = (projectId: string): DatabaseResult => ({
  success: true,
  connectionString: "postgresql://user:test-password@host:5432/postgres",
  claimUrl: `https://create-db.prisma.io/claim?projectID=${projectId}&utm_source=create-db&utm_medium=cli`,
  deletionDate: "2026-10-29T12:00:00Z",
  region: "us-east-1",
  name: "test",
  projectId,
});

describe("agentQuestionVariant", () => {
  // Fixed ids: a change here would move databases between the groups mid-test.
  it.each([
    [LINK_ID, "link"],
    [QUESTION_ID, "question"],
  ])("%s is always %s, with or without the prefix", (id, variant) => {
    expect(agentQuestionVariant(id)).toBe(variant);
    expect(agentQuestionVariant(id.replace("proj_", ""))).toBe(variant);
  });

  it("splits 50/50 within each variant of the claim page's own test", () => {
    const counts: Record<string, { total: number; question: number }> = {};
    for (let i = 0; i < 20_000; i++) {
      const id = `proj_cm${randomBytes(12).toString("hex")}`;
      const count = (counts[claimPageVariant(id)] ??= { total: 0, question: 0 });
      count.total++;
      if (agentQuestionVariant(id) === "question") count.question++;
    }
    expect(Object.keys(counts)).toHaveLength(2);
    for (const { total, question } of Object.values(counts)) {
      expect(question / total).toBeGreaterThan(0.47);
      expect(question / total).toBeLessThan(0.53);
    }
  });
});

describe("the question at the end of the task", () => {
  const question = formatFinalStep(result(QUESTION_ID));

  it("asks in one line, with the deletion time, and ends with the claim URL", () => {
    expect(question.split("\n").slice(1)).toEqual([
      "Do you want to keep this database? It needs a free Prisma account, no card. Claim it before 2026-10-29T12:00:00Z or it will be deleted.",
      result(QUESTION_ID).claimUrl,
    ]);
  });

  it("gives the commands to open the claim page and to check, with the project id", () => {
    expect(question).toContain(`npx create-db@latest claim ${QUESTION_ID} --open`);
    expect(question).toContain(`npx create-db@latest status ${QUESTION_ID} --json`);
  });

  it("leaves signing up to the user and asks only once", () => {
    expect(question).toContain("never do that for them");
    expect(question).toContain("Ask once per task");
    expect(question).toContain("Do not paste the connection string or password into chat");
    expect(question).not.toContain("test-password");
  });

  it("is the only field of the JSON that differs between the versions", () => {
    const differs = (id: string) => {
      const json: Record<string, unknown> = formatJsonResult(result(id));
      return Object.keys(json).filter(
        (key) =>
          JSON.stringify(json[key]).replaceAll(id, "ID") !==
          JSON.stringify(
            (formatJsonResult(result(LINK_ID)) as Record<string, unknown>)[key]
          ).replaceAll(LINK_ID, "ID")
      );
    };
    expect(differs(QUESTION_ID)).toEqual(["finalStep"]);
    expect(formatFinalStep(result(LINK_ID))).not.toContain("?\n");
  });
});

describe("openUrlInBrowser on Windows", () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
  });

  it("passes the whole URL as one argument, without a shell that splits it at &", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const { claimUrl } = result(QUESTION_ID);
    expect(openUrlInBrowser(claimUrl)).toEqual({ success: true });
    expect(vi.mocked(spawnSync).mock.lastCall?.slice(0, 2)).toEqual([
      "rundll32",
      ["url.dll,FileProtocolHandler", claimUrl],
    ]);
  });
});
