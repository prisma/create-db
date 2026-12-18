import { describe, it, expect } from "vitest";
import { execa } from "execa";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.mjs");
const { version: PACKAGE_VERSION } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")
);

const runCli = async (
  args: string[] = [],
  options: { env?: Record<string, string>; timeout?: number } = {}
) => {
  const result = await execa("node", [CLI_PATH, ...args], {
    env: { ...process.env, ...options.env },
    reject: false,
    timeout: options.timeout ?? 20000,
  });
  return {
    ...result,
    all: result.stdout + result.stderr,
  };
};

// ============================================================================
// UNIT TESTS - No database creation, tests CLI structure and help only
// ============================================================================

describe("CLI help and version", () => {
  it("displays help with --help flag", async () => {
    const result = await runCli(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("create-db");
    expect(result.all).toContain("Create a new Prisma Postgres database");
    expect(result.all).toContain("regions");
  });

  it("displays help with -h flag", async () => {
    const result = await runCli(["-h"]);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("create-db");
  });

  it("displays version with --version flag", async () => {
    const result = await runCli(["--version"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(PACKAGE_VERSION);
  });

  it("displays version with -V flag", async () => {
    const result = await runCli(["-V"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(PACKAGE_VERSION);
  });

  it("displays create command help", async () => {
    const result = await runCli(["create", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("--region");
    expect(result.all).toContain("--interactive");
    expect(result.all).toContain("--json");
    expect(result.all).toContain("--env");
    expect(result.all).toContain("--ttl");
    expect(result.all).toContain("--copy");
    expect(result.all).toContain("--quiet");
    expect(result.all).toContain("--open");
  });

  it.each([["--help"], ["create", "--help"]])(
    "shows the agent handoff once for %s",
    async (...args) => {
      const result = await runCli(args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("-u, --user-agent");
      expect(result.stdout.match(/For agents:/g)).toHaveLength(1);
      expect(result.stdout).toContain("claimUrl and the exact deletionDate");
    }
  );

  it("displays regions command help", async () => {
    const result = await runCli(["regions", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain("List available Prisma Postgres regions");
    expect(result.all).toContain("--json");
  });
});

describe("CLI error handling", () => {
  it("fails with invalid region (no DB created)", async () => {
    const result = await runCli(["--region", "invalid-region"]);
    expect(result.exitCode).not.toBe(0);
  }, 10000);

  it("fails validation when --ttl is provided without a value", async () => {
    const result = await runCli(["--ttl"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.all).toContain("--ttl was provided without a value");
  });

  it("fails validation when --ttl value is invalid", async () => {
    const result = await runCli(["--ttl", "73h"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.all).toContain('--ttl value "73h" is invalid');
  });

  it("reports an invalid region as JSON with --json", async () => {
    const result = await runCli(["--json", "--region", "invalid-region"]);
    expect(result.exitCode).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ success: false, error: "invalid_region", retryable: false });
    expect(output.message).toContain("invalid-region");
    expect(result.stderr).toContain("invalid-region");
  }, 10000);

  it("reports an invalid --ttl as JSON with -j", async () => {
    const result = await runCli(["-j", "--ttl", "73h"]);
    expect(result.exitCode).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ success: false, error: "invalid_ttl", retryable: false });
    expect(output.message).toContain('--ttl value "73h" is invalid');
    expect(output.message).not.toContain("Usage:");
    expect(result.stderr).not.toContain("Usage:");
  });

  it("shows error for unknown command", async () => {
    const result = await runCli(["unknown-command"]);
    expect(result.exitCode).not.toBe(0);
  });

  it("shows error for unknown flag", async () => {
    const result = await runCli(["--unknown-flag"]);
    expect(result.exitCode).not.toBe(0);
  });
});
