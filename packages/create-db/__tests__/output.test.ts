import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { log } from "@clack/prompts";
import { stripVTControlCharacters } from "node:util";
import fs from "fs";
import os from "os";
import path from "path";
import {
  writeEnvFile,
  ENV_FILE_COMMENT,
  formatUserMessage,
  withOutputMode,
  formatDeletionDate,
  formatJsonResult,
  formatFinalStep,
  printClaimReminder,
  printDatabaseResult,
  createSpinner,
} from "../src/cli/output.js";
import type { DatabaseResult } from "../src/types.js";

describe("writeEnvFile", () => {
  let tempDir: string;
  let envFilePath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "output-test-"));
    envFilePath = path.join(tempDir, ".env");
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("creates new env file with DATABASE_URL and CLAIM_URL", () => {
    const result = writeEnvFile(
      envFilePath,
      "postgresql://user:pass@host:5432/db",
      "https://example.com/claim"
    );

    expect(result.success).toBe(true);
    expect(fs.existsSync(envFilePath)).toBe(true);

    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toContain('DATABASE_URL="postgresql://user:pass@host:5432/db"');
    expect(content).toContain('CLAIM_URL="https://example.com/claim"');
  });

  it("handles null connectionString", () => {
    const result = writeEnvFile(envFilePath, null, "https://example.com/claim");

    expect(result.success).toBe(true);

    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toContain('DATABASE_URL=""');
    expect(content).toContain('CLAIM_URL="https://example.com/claim"');
  });

  it("appends both keys to an existing file that has neither, with trailing newline", () => {
    fs.writeFileSync(envFilePath, "EXISTING=value\n");

    const result = writeEnvFile(
      envFilePath,
      "postgresql://test",
      "https://claim"
    );

    expect(result.success).toBe(true);

    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toBe(
      `EXISTING=value\n${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://test"\nCLAIM_URL="https://claim"\n`
    );
  });

  it("appends both keys after a newline when the existing file lacks a trailing newline", () => {
    fs.writeFileSync(envFilePath, "EXISTING=value");

    const result = writeEnvFile(
      envFilePath,
      "postgresql://test",
      "https://claim"
    );

    expect(result.success).toBe(true);

    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toBe(
      `EXISTING=value\n${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://test"\nCLAIM_URL="https://claim"\n`
    );
  });

  it("replaces existing values in place and leaves other lines untouched", () => {
    fs.writeFileSync(
      envFilePath,
      `# app settings\nFOO=bar\n${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://old"\nCLAIM_URL="https://old-claim"\nBAZ=qux\n`
    );

    const result = writeEnvFile(envFilePath, "postgresql://new", "https://new-claim");

    expect(result).toEqual({ success: true, replaced: ["DATABASE_URL", "CLAIM_URL"], kept: [] });
    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `# app settings\nFOO=bar\n${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://new-claim"\nBAZ=qux\n`
    );
  });

  it("replaces export lines, unquoted and single-quoted values, and spaces around =", () => {
    fs.writeFileSync(
      envFilePath,
      `export DATABASE_URL = postgresql://old\nCLAIM_URL ='https://old-claim'\n`
    );

    const result = writeEnvFile(envFilePath, "postgresql://new", "https://new-claim");

    expect(result).toEqual({ success: true, replaced: ["DATABASE_URL", "CLAIM_URL"], kept: [] });
    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `${ENV_FILE_COMMENT}\nexport DATABASE_URL="postgresql://new"\nCLAIM_URL="https://new-claim"\n`
    );
  });

  it("replaces DATABASE_URL and appends CLAIM_URL when the file has only DATABASE_URL", () => {
    fs.writeFileSync(envFilePath, `FOO=bar\nDATABASE_URL="postgresql://old"\n`);

    const result = writeEnvFile(envFilePath, "postgresql://new", "https://claim");

    expect(result).toEqual({ success: true, replaced: ["DATABASE_URL"], kept: [] });
    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `FOO=bar\n${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\n`
    );
  });

  it("replaces CLAIM_URL and appends DATABASE_URL when the file has only CLAIM_URL", () => {
    fs.writeFileSync(envFilePath, `CLAIM_URL="https://old-claim"\nFOO=bar`);

    const result = writeEnvFile(envFilePath, "postgresql://new", "https://new-claim");

    expect(result).toEqual({ success: true, replaced: ["CLAIM_URL"], kept: [] });
    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `${ENV_FILE_COMMENT}\nCLAIM_URL="https://new-claim"\nFOO=bar\nDATABASE_URL="postgresql://new"\n`
    );
  });

  it("leaves commented-out and similarly named keys alone", () => {
    const untouched = `# DATABASE_URL="postgresql://commented"\nDATABASE_URL_UNPOOLED="postgresql://other"\n`;
    fs.writeFileSync(envFilePath, untouched);

    const result = writeEnvFile(envFilePath, "postgresql://new", "https://claim");

    expect(result).toEqual({ success: true, replaced: [], kept: [] });
    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `${untouched}${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\n`
    );
  });

  it("keeps CRLF line endings on replaced lines", () => {
    fs.writeFileSync(envFilePath, `${ENV_FILE_COMMENT}\r\nDATABASE_URL=old\r\nCLAIM_URL=old\r\n`);

    writeEnvFile(envFilePath, "postgresql://new", "https://claim");

    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `${ENV_FILE_COMMENT}\r\nDATABASE_URL="postgresql://new"\r\nCLAIM_URL="https://claim"\r\n`
    );
  });

  it("keeps one line per key and one create-db comment when an older run left duplicates", () => {
    fs.writeFileSync(
      envFilePath,
      `${ENV_FILE_COMMENT}\nDATABASE_URL="a"\nCLAIM_URL="b"\nFOO=bar\n${ENV_FILE_COMMENT}\nDATABASE_URL="c"\nCLAIM_URL="d"\n`
    );

    const result = writeEnvFile(envFilePath, "postgresql://new", "https://new-claim");

    expect(result).toEqual({ success: true, replaced: ["DATABASE_URL", "CLAIM_URL"], kept: [] });
    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://new-claim"\nFOO=bar\n`
    );
  });

  it("keeps an existing DATABASE_URL when there is no connection string", () => {
    fs.writeFileSync(envFilePath, `DATABASE_URL="postgresql://good"\nCLAIM_URL="https://old-claim"\n`);

    const result = writeEnvFile(envFilePath, null, "https://new-claim");

    expect(result).toEqual({ success: true, replaced: ["CLAIM_URL"], kept: ["DATABASE_URL"] });
    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `DATABASE_URL="postgresql://good"\n${ENV_FILE_COMMENT}\nCLAIM_URL="https://new-claim"\n`
    );
  });

  it("keeps an inline comment after a replaced value", () => {
    fs.writeFileSync(envFilePath, `DATABASE_URL="postgresql://old" # prod\nCLAIM_URL=https://old # mine\n`);

    writeEnvFile(envFilePath, "postgresql://new", "https://new-claim");

    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new" # prod\nCLAIM_URL="https://new-claim" # mine\n`
    );
  });

  it("does not treat a # inside a value as a comment", () => {
    fs.writeFileSync(envFilePath, `DATABASE_URL="postgresql://a # b"\nCLAIM_URL=https://old#frag\n`);

    writeEnvFile(envFilePath, "postgresql://new", "https://new-claim");

    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://new-claim"\n`
    );
  });

  it("uses CRLF for appended lines in a CRLF file", () => {
    fs.writeFileSync(envFilePath, `FOO=1\r\nDATABASE_URL=old\r\n`);

    writeEnvFile(envFilePath, "postgresql://new", "https://claim");

    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `FOO=1\r\n${ENV_FILE_COMMENT}\r\nDATABASE_URL="postgresql://new"\r\nCLAIM_URL="https://claim"\r\n`
    );
  });

  it("uses CRLF when appending to a CRLF file without the keys", () => {
    fs.writeFileSync(envFilePath, `FOO=1\r\nBAR=2`);

    writeEnvFile(envFilePath, "postgresql://new", "https://claim");

    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `FOO=1\r\nBAR=2\r\n${ENV_FILE_COMMENT}\r\nDATABASE_URL="postgresql://new"\r\nCLAIM_URL="https://claim"\r\n`
    );
  });

  it.skipIf(process.platform === "win32")("keeps the file mode and leaves no temp file when rewriting", () => {
    fs.writeFileSync(envFilePath, `DATABASE_URL=old\n`);
    fs.chmodSync(envFilePath, 0o600);

    writeEnvFile(envFilePath, "postgresql://new", "https://claim");

    expect(fs.statSync(envFilePath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(tempDir)).toEqual([".env"]);
  });

  it("keeps the only create-db comment when it sits above a duplicate", () => {
    fs.writeFileSync(envFilePath, `DATABASE_URL="a"\n${ENV_FILE_COMMENT}\nDATABASE_URL="b"\n`);

    writeEnvFile(envFilePath, "postgresql://new", "https://claim");

    expect(fs.readFileSync(envFilePath, "utf8")).toBe(
      `DATABASE_URL="postgresql://new"\n${ENV_FILE_COMMENT}\nCLAIM_URL="https://claim"\n`
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "writes in place when the directory cannot take a temp file",
    () => {
      fs.writeFileSync(envFilePath, `FOO=bar\nDATABASE_URL=old\n`);
      fs.chmodSync(tempDir, 0o555);

      try {
        const result = writeEnvFile(envFilePath, "postgresql://new", "https://claim");

        expect(result).toEqual({ success: true, replaced: ["DATABASE_URL"], kept: [] });
        expect(fs.readFileSync(envFilePath, "utf8")).toBe(
          `FOO=bar\n${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\n`
        );
        expect(fs.readdirSync(tempDir)).toEqual([".env"]);
      } finally {
        fs.chmodSync(tempDir, 0o755);
      }
    }
  );

  it.skipIf(process.platform === "win32")("rewrites the target of a symlinked env file and keeps the link", () => {
    const target = path.join(tempDir, "real.env");
    fs.writeFileSync(target, `DATABASE_URL=old\n`);
    fs.symlinkSync(target, envFilePath);

    writeEnvFile(envFilePath, "postgresql://new", "https://claim");

    expect(fs.lstatSync(envFilePath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toContain('DATABASE_URL="postgresql://new"');
  });

  it("handles empty existing file", () => {
    fs.writeFileSync(envFilePath, "");

    const result = writeEnvFile(
      envFilePath,
      "postgresql://test",
      "https://claim"
    );

    expect(result.success).toBe(true);

    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toBe(`${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://test"\nCLAIM_URL="https://claim"\n`);
  });

  it("returns error for invalid path", () => {
    const invalidPath = path.join(tempDir, "nonexistent", "deep", "path", ".env");

    const result = writeEnvFile(
      invalidPath,
      "postgresql://test",
      "https://claim"
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeTruthy();
      expect(typeof result.error).toBe("string");
    }
  });

  it.skipIf(process.platform === "win32")("returns error for read-only directory", () => {
    const readOnlyDir = path.join(tempDir, "readonly");
    fs.mkdirSync(readOnlyDir);
    fs.chmodSync(readOnlyDir, 0o444);

    const readOnlyPath = path.join(readOnlyDir, ".env");
    const result = writeEnvFile(
      readOnlyPath,
      "postgresql://test",
      "https://claim"
    );

    // Restore permissions for cleanup
    fs.chmodSync(readOnlyDir, 0o755);

    expect(result.success).toBe(false);
  });

  it("preserves special characters in connection string", () => {
    const connectionString = "postgresql://user:p@ss=word!@host:5432/db?ssl=true";
    
    const result = writeEnvFile(
      envFilePath,
      connectionString,
      "https://claim"
    );

    expect(result.success).toBe(true);

    const content = fs.readFileSync(envFilePath, "utf8");
    expect(content).toContain(`DATABASE_URL="${connectionString}"`);
  });
});

const sampleResult: DatabaseResult = {
  success: true,
  connectionString: "postgresql://user:pass@host:5432/postgres",
  claimUrl:
    "https://create-db.prisma.io/claim?projectID=proj_123&utm_source=create-db&utm_medium=cli",
  deletionDate: "2026-10-29T12:00:00.000Z",
  region: "us-east-1",
  name: "2026-10-28T12:00:00.000Z",
  projectId: "proj_123",
};

describe("withOutputMode", () => {
  it("appends the output mode to the claim URL as utm_content", () => {
    const tagged = withOutputMode(sampleResult, "json");
    expect(tagged.claimUrl).toBe(`${sampleResult.claimUrl}&utm_content=json`);
    expect(new URL(tagged.claimUrl).searchParams.get("projectID")).toBe("proj_123");
  });

  it("starts a query string when the claim URL has none", () => {
    const tagged = withOutputMode(
      { ...sampleResult, claimUrl: "https://create-db.prisma.io/claim/proj_123" },
      "env"
    );
    expect(tagged.claimUrl).toBe("https://create-db.prisma.io/claim/proj_123?utm_content=env");
  });

  it("keeps an encoded user agent intact", () => {
    const claimUrl =
      "https://create-db.prisma.io/claim?projectID=proj_123&utm_source=a+b%26c%23d&utm_medium=cli";
    const tagged = new URL(withOutputMode({ ...sampleResult, claimUrl }, "default").claimUrl);
    expect(tagged.searchParams.get("utm_source")).toBe("a b&c#d");
    expect(tagged.searchParams.get("projectID")).toBe("proj_123");
    expect(tagged.searchParams.get("utm_content")).toBe("default");
  });

  it("leaves the input result unchanged", () => {
    withOutputMode(sampleResult, "quiet");
    expect(sampleResult.claimUrl).not.toContain("utm_content");
  });
});

describe("formatDeletionDate", () => {
  it("includes the time zone", () => {
    const date = new Date(sampleResult.deletionDate);
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
      .formatToParts(date)
      .find((part) => part.type === "timeZoneName")?.value;
    expect(zone).toBeTruthy();
    expect(formatDeletionDate(sampleResult.deletionDate)).toContain(zone);
  });
});

describe("formatJsonResult", () => {
  it("gives agents a private claim reminder without database credentials", () => {
    const json = formatJsonResult({
      ...sampleResult,
      connectionString: "postgresql://user:test-password@host:5432/postgres",
      deletionDate: "2026-12-18T14:01:17.321Z",
    });
    expect(json.connectionString).toContain("test-password");
    expect(json.userMessage).not.toContain("test-password");
    expect(json.nextStep).toContain("userMessage word for word");
    for (const step of [json.nextStep, json.finalStep]) {
      expect(step).toContain("Do not paste the connection string or password");
      expect(step).toContain(json.deletionDate);
      expect(step.endsWith(json.claimUrl)).toBe(true);
      expect(step).not.toContain("test-password");
      expect(step).toContain("private");
    }
    expect(json.finalStep).toContain("exact UTC deletion time");
    expect(json.finalStep.split("\n").slice(1)).toEqual([
      `Claim this database for free with a Prisma account before ${json.deletionDate} or it will be deleted.`,
      json.claimUrl,
    ]);
  });

  it("keeps every result field and adds a nextStep with the claim URL and deletion time", () => {
    const json = formatJsonResult(sampleResult);
    expect(json).toMatchObject(sampleResult);
    expect(json.nextStep).toContain(sampleResult.claimUrl);
    expect(json.nextStep).toContain(sampleResult.deletionDate);
    expect(json.nextStep.endsWith(sampleResult.claimUrl)).toBe(true);
  });

  it("lists warnings only when there are some, and keeps finalStep last", () => {
    expect(formatJsonResult(sampleResult)).not.toHaveProperty("warnings");
    expect(formatJsonResult(sampleResult, [])).not.toHaveProperty("warnings");

    const warnings = [{ code: "browser_open_failed" as const, message: "Could not open." }];
    const json = formatJsonResult(sampleResult, warnings);
    expect(json.warnings).toEqual(warnings);
    expect(json).toMatchObject(sampleResult);
    expect(Object.keys(json).at(-1)).toBe("finalStep");
  });
});

describe("formatFinalStep", () => {
  it("tells the agent to show the claim URL again at the end of its task", () => {
    const finalStep = formatFinalStep(sampleResult);
    expect(finalStep).toContain("When your task is done");
    expect(finalStep).toContain("final message");
    expect(finalStep).toContain(sampleResult.deletionDate);
    expect(finalStep.endsWith(sampleResult.claimUrl)).toBe(true);
  });

  it("is the finalStep field of the --json output, after nextStep", () => {
    const json = formatJsonResult(sampleResult);
    expect(json.finalStep).toBe(formatFinalStep(sampleResult));
    const keys = Object.keys(json);
    expect(keys.slice(-3)).toEqual(["userMessage", "nextStep", "finalStep"]);
  });
});

describe("formatUserMessage", () => {
  it("is a ready-to-show message with the claim URL, the deletion time and the deploy warning", () => {
    const message = formatUserMessage(sampleResult);
    expect(message).toContain(sampleResult.claimUrl);
    expect(message).toContain(formatDeletionDate(sampleResult.deletionDate));
    expect(message).toContain("before you deploy or share");
  });

  it("is included in the --json output, and nextStep tells the agent to show it", () => {
    const json = formatJsonResult(sampleResult);
    expect(json.userMessage).toBe(formatUserMessage(sampleResult));
    expect(json.nextStep.startsWith("Show the user userMessage")).toBe(true);
  });
});

describe("printClaimReminder", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints the claim URL to stdout by default", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    printClaimReminder(sampleResult);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain(sampleResult.claimUrl);
    expect(error).not.toHaveBeenCalled();
  });

  it("prints to stderr when asked, keeping stdout clean", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    printClaimReminder(sampleResult, "stderr");
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain(sampleResult.claimUrl);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("createSpinner", () => {
  it("prints plain lines instead of animating when stdout isn't a terminal", () => {
    const isTTY = process.stdout.isTTY;
    process.stdout.isTTY = false;
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    try {
      const spinner = createSpinner();
      spinner.start("us-east-1");
      spinner.success();

      const output = write.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(output).toContain("Creating database in");
      expect(output).toContain("Database created successfully!");
      expect(output).not.toMatch(/[◒◐◓◑]/);
    } finally {
      write.mockRestore();
      process.stdout.isTTY = isTTY;
    }
  });
});

describe.each([
  "proj_cmabc123",
  "cmabc123",
  "test-project-123",
  "proj_cmh0lvb3j00ab2vfz7y6q1k2e",
  "cmh0lvb3j00ab2vfz7y6q1k2e",
  "cmh0lvb3j00ab2vfz7y6q1k2f",
])("claim message for %s", (projectId) => {
  const result = { ...sampleResult, projectId };
  const deletion = formatDeletionDate(result.deletionDate);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints the claim link first in the terminal", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const messages = vi.spyOn(log, "message");
    printDatabaseResult(result);
    expect(messages.mock.calls.slice(-5).map(([line]) => stripVTControlCharacters(line))).toEqual([
      "  Keep your database for free:",
      `  ${result.claimUrl}`,
      `  Database will be deleted on ${deletion} if not claimed.`,
      "  Deploying or sharing an app with it? Claim it first: an unclaimed database is deleted and the app stops working.",
      formatJsonResult(result).agentGuidance,
    ]);
  });

  it("puts the claim link before the deletion date in JSON", () => {
    expect(formatUserMessage(result)).toBe(
      `Your Prisma Postgres database is ready: free, no account needed. To keep it, claim it for free with a Prisma account (no card): ${result.claimUrl} . Unclaimed, it is deleted on ${deletion}. Claim it before you deploy or share an app that uses it.`
    );
    expect(formatJsonResult(result).nextStep.endsWith(result.claimUrl)).toBe(true);
  });

  it("prints the claim link first in the reminder", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printClaimReminder(result);
    expect(log.mock.calls).toEqual([
      [`Keep your database for free: ${result.claimUrl} (deleted on ${deletion} if not claimed)`],
    ]);
  });
});
