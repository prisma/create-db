import { describe, expect, it } from "vitest";
import * as contract from "../../../apps/create-db-worker/src/agent-api/contract.js";
import { databaseErrorToJson, HINTS, noConnectionStringError } from "../src/cli/errors.js";
import { formatJsonResult } from "../src/cli/output.js";
import { agentQuestionVariant } from "../src/utils/agent-question-variant.js";
import { RegionSchema, type DatabaseResult } from "../src/types.js";
import { parseTtlToMilliseconds, TTL_ALLOWED_VALUES_TEXT } from "../src/utils/ttl.js";

// The create worker's MCP tool and HTTP API return the CLI's `--json`, but the
// worker does not bundle the CLI. When a text or a rule changes here, change
// apps/create-db-worker/src/agent-api/contract.ts too.
describe("the create worker's agent API and create-db --json", () => {
  const result: DatabaseResult & { connectionString: string } = {
    success: true,
    connectionString: "postgresql://direct",
    claimUrl: "https://create-db.prisma.io/claim?projectID=proj_123",
    deletionDate: "2026-10-30T12:48:58Z",
    region: "us-east-1",
    name: "my-db",
    projectId: "proj_123",
  };

  // Only the CLI tests the other finalStep, which needs a terminal.
  it("are compared on a project that gets the link", () => {
    expect(agentQuestionVariant(result.projectId)).toBe("link");
  });

  it.each([72 * 60, 24 * 60, 60, 30])("give the same result for %i minutes", (minutes) => {
    const ttlMs = minutes * 60_000;
    for (const pooled of [{}, { pooledConnectionString: "postgresql://pooled" }]) {
      const created = { ...result, ...pooled };
      expect(contract.withGuidance(created, ttlMs)).toEqual(formatJsonResult(created, [], ttlMs));
    }
  });

  it("offer the same regions", () => {
    expect(contract.REGION_IDS).toEqual(RegionSchema.options);
  });

  it("accept the same lifetimes", () => {
    expect(contract.TTL_VALUES_TEXT).toBe(TTL_ALLOWED_VALUES_TEXT);
    const values = ["", "30m", " 30M ", "31m", "0h", "1.5h", "2d", "24", "h"];
    for (let hours = 1; hours <= 80; hours++) values.push(`${hours}h`, `0${hours}h`);
    for (const value of values) {
      expect(contract.parseTtl(value) ?? null, value).toBe(parseTtlToMilliseconds(value));
    }
  });

  it("report the same service errors", () => {
    for (const status of [400, 422, 500, 503]) {
      const { hint, ...mine } = contract.apiError("Message", status);
      const { hint: cliHint, ...cli } = databaseErrorToJson({
        success: false,
        error: "api_error",
        message: "Message",
        status,
      });
      expect(mine).toEqual(cli);
      // Only the advice for a refused request names what was sent.
      if (status >= 500) expect(hint).toBe(cliHint);
    }
    expect(contract.rateLimited(60)).toMatchObject({
      error: "rate_limited",
      retryable: true,
      hint: HINTS.rate_limited,
      status: 429,
      retryAfterSeconds: 60,
    });
    expect(
      contract.noConnectionString({ claimUrl: "", deletionDate: "", projectId: "" }).message
    ).toBe(noConnectionStringError().message);
  });
});
