import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { log } from "@clack/prompts";
import { stripVTControlCharacters } from "node:util";
import fs from "fs";
import os from "os";
import path from "path";
import {
  writeEnvFile,
  ENV_FILE_COMMENT,
  envFileCommentWithOffer,
  formatUserMessage,
  withOutputMode,
  formatDeletionDate,
  formatDeletionLine,
  formatDeletionTime,
  formatDuration,
  formatJsonResult,
  formatFinalStep,
  printClaimReminder,
  printDatabaseResult,
  printPlainDatabaseResult,
  createSpinner,
} from "../src/cli/output.js";
import type { DatabaseResult } from "../src/types.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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

  it("lists a key as replaced only when another value is gone", () => {
    const write = (content: string) => {
      fs.writeFileSync(envFilePath, content);
      return writeEnvFile(envFilePath, "postgresql://new", "https://claim");
    };
    const nothing = { success: true, replaced: [], kept: [] };
    expect(write(`DATABASE_URL=\nCLAIM_URL="" # none yet\n`)).toEqual(nothing);
    expect(write(`export DATABASE_URL=postgresql://new\r\nCLAIM_URL='https://claim'\r\n`)).toEqual(nothing);
    // The removed duplicate had the value that was in use.
    expect(write(`DATABASE_URL=\nDATABASE_URL="postgresql://old"\n`)).toEqual({
      ...nothing,
      replaced: ["DATABASE_URL"],
    });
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

  describe("with a deletion time", () => {
    const EXPIRES_AT = "2026-10-30T12:48:58Z";

    it("writes DATABASE_EXPIRES_AT after DATABASE_URL and CLAIM_URL in a new file", () => {
      const result = writeEnvFile(envFilePath, "postgresql://new", "https://claim", EXPIRES_AT);

      expect(result).toEqual({ success: true, replaced: [], kept: [] });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it("appends only DATABASE_EXPIRES_AT to a file an older version wrote", () => {
      fs.writeFileSync(
        envFilePath,
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://old"\nCLAIM_URL="https://old-claim"\nFOO=bar\n`
      );

      const result = writeEnvFile(envFilePath, "postgresql://new", "https://claim", EXPIRES_AT);

      expect(result).toEqual({ success: true, replaced: ["DATABASE_URL", "CLAIM_URL"], kept: [] });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\nFOO=bar\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it("replaces an existing value in place, keeping export, the inline comment and CRLF", () => {
      fs.writeFileSync(
        envFilePath,
        `${ENV_FILE_COMMENT}\r\nDATABASE_URL=old\r\nexport DATABASE_EXPIRES_AT = 2026-01-01T00:00:00Z # deadline\r\nCLAIM_URL=old\r\nFOO=bar\r\n`
      );

      const result = writeEnvFile(envFilePath, "postgresql://new", "https://claim", EXPIRES_AT);

      expect(result).toEqual({
        success: true,
        replaced: ["DATABASE_URL", "DATABASE_EXPIRES_AT", "CLAIM_URL"],
        kept: [],
      });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\r\nDATABASE_URL="postgresql://new"\r\nexport DATABASE_EXPIRES_AT="${EXPIRES_AT}" # deadline\r\nCLAIM_URL="https://claim"\r\nFOO=bar\r\n`
      );
    });

    it("keeps one DATABASE_EXPIRES_AT line when the file has duplicates", () => {
      fs.writeFileSync(
        envFilePath,
        `${ENV_FILE_COMMENT}\nDATABASE_URL="a"\nCLAIM_URL="b"\nDATABASE_EXPIRES_AT="c"\nFOO=bar\nDATABASE_EXPIRES_AT="d"\n`
      );

      writeEnvFile(envFilePath, "postgresql://new", "https://claim", EXPIRES_AT);

      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\nFOO=bar\n`
      );
    });

    it("is written with CLAIM_URL when an existing DATABASE_URL is kept", () => {
      fs.writeFileSync(
        envFilePath,
        `DATABASE_URL="postgresql://good"\nCLAIM_URL="https://old-claim"\nDATABASE_EXPIRES_AT="2026-01-01T00:00:00Z"\n`
      );

      const result = writeEnvFile(envFilePath, null, "https://new-claim", EXPIRES_AT);

      expect(result).toEqual({
        success: true,
        replaced: ["CLAIM_URL", "DATABASE_EXPIRES_AT"],
        kept: ["DATABASE_URL"],
      });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `DATABASE_URL="postgresql://good"\n${ENV_FILE_COMMENT}\nCLAIM_URL="https://new-claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it("leaves similarly named keys alone", () => {
      const untouched = `DATABASE_EXPIRES_AT_OLD="x"\n# DATABASE_EXPIRES_AT="y"\n`;
      fs.writeFileSync(envFilePath, untouched);

      writeEnvFile(envFilePath, "postgresql://new", "https://claim", EXPIRES_AT);

      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${untouched}${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it("does not touch an existing DATABASE_EXPIRES_AT when no time is given", () => {
      fs.writeFileSync(
        envFilePath,
        `${ENV_FILE_COMMENT}\nDATABASE_URL="a"\nCLAIM_URL="b"\nDATABASE_EXPIRES_AT="c"\n`
      );

      const result = writeEnvFile(envFilePath, "postgresql://new", "https://claim");

      expect(result).toEqual({ success: true, replaced: ["DATABASE_URL", "CLAIM_URL"], kept: [] });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="c"\n`
      );
    });
  });

  describe("with a pooled connection string", () => {
    const EXPIRES_AT = "2026-10-30T12:48:58Z";
    const write = (connectionString: string | null = "postgresql://new", pooled?: string) =>
      writeEnvFile(envFilePath, connectionString, "https://claim", EXPIRES_AT, pooled);

    it("writes DATABASE_URL_POOLED after DATABASE_URL in a new file", () => {
      const result = write("postgresql://new", "postgresql://new-pooled");

      expect(result).toEqual({ success: true, replaced: [], kept: [] });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nDATABASE_URL_POOLED="postgresql://new-pooled"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it("appends only DATABASE_URL_POOLED to a file an earlier version wrote", () => {
      fs.writeFileSync(
        envFilePath,
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://old"\nCLAIM_URL="https://old-claim"\nDATABASE_EXPIRES_AT="2026-01-01T00:00:00Z"\nFOO=bar\n`
      );

      const result = write("postgresql://new", "postgresql://new-pooled");

      expect(result).toEqual({
        success: true,
        replaced: ["DATABASE_URL", "CLAIM_URL", "DATABASE_EXPIRES_AT"],
        kept: [],
      });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\nFOO=bar\nDATABASE_URL_POOLED="postgresql://new-pooled"\n`
      );
    });

    it("replaces an existing value in place, keeping export, the inline comment and CRLF", () => {
      fs.writeFileSync(
        envFilePath,
        `export DATABASE_URL_POOLED = postgresql://old-pooled # app\r\nDATABASE_URL=old\r\nFOO=bar\r\n`
      );

      const result = write("postgresql://new", "postgresql://new-pooled");

      expect(result).toEqual({
        success: true,
        replaced: ["DATABASE_URL_POOLED", "DATABASE_URL"],
        kept: [],
      });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\r\nexport DATABASE_URL_POOLED="postgresql://new-pooled" # app\r\nDATABASE_URL="postgresql://new"\r\nFOO=bar\r\nCLAIM_URL="https://claim"\r\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\r\n`
      );
    });

    it("keeps one DATABASE_URL_POOLED line when the file has duplicates", () => {
      fs.writeFileSync(
        envFilePath,
        `${ENV_FILE_COMMENT}\nDATABASE_URL="a"\nDATABASE_URL_POOLED="b"\nFOO=bar\nDATABASE_URL_POOLED="c"\n`
      );

      write("postgresql://new", "postgresql://new-pooled");

      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nDATABASE_URL_POOLED="postgresql://new-pooled"\nFOO=bar\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it("leaves commented-out and similarly named keys alone", () => {
      const untouched = `# DATABASE_URL_POOLED="postgresql://commented"\nDATABASE_URL_POOLED_OLD="x"\nDATABASE_URL_UNPOOLED="y"\nMY_DATABASE_URL_POOLED="z"\n`;
      fs.writeFileSync(envFilePath, untouched);

      const result = write("postgresql://new", "postgresql://new-pooled");

      expect(result).toEqual({ success: true, replaced: [], kept: [] });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${untouched}${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nDATABASE_URL_POOLED="postgresql://new-pooled"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it.each([undefined, ""])("writes no DATABASE_URL_POOLED without one (%j)", (pooled) => {
      const result = write("postgresql://new", pooled);

      expect(result).toEqual({ success: true, replaced: [], kept: [] });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it("leaves an existing DATABASE_URL_POOLED as it is without one, and reports it as kept", () => {
      fs.writeFileSync(
        envFilePath,
        `DATABASE_URL="postgresql://old"\nexport DATABASE_URL_POOLED = 'postgresql://old-pooled' # app\nDATABASE_URL_POOLED="dup"\n`
      );

      const result = write("postgresql://new");

      expect(result).toEqual({
        success: true,
        replaced: ["DATABASE_URL"],
        kept: ["DATABASE_URL_POOLED"],
      });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${ENV_FILE_COMMENT}\nDATABASE_URL="postgresql://new"\nexport DATABASE_URL_POOLED = 'postgresql://old-pooled' # app\nDATABASE_URL_POOLED="dup"\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });

    it("does not report it when the existing DATABASE_URL is kept with it", () => {
      const existing = `DATABASE_URL="postgresql://good"\nDATABASE_URL_POOLED="postgresql://good-pooled"\n`;
      fs.writeFileSync(envFilePath, existing);

      const result = write(null);

      expect(result).toEqual({ success: true, replaced: [], kept: ["DATABASE_URL"] });
      expect(fs.readFileSync(envFilePath, "utf8")).toBe(
        `${existing}${ENV_FILE_COMMENT}\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });
  });

  describe("for a database that the user can keep by email", () => {
    const EXPIRES_AT = "2026-10-30T12:48:58Z";
    const WITH_OFFER = envFileCommentWithOffer(".env");
    const OTHER_FILE = envFileCommentWithOffer("a$&b.env");
    const write = (comment?: string) =>
      writeEnvFile(
        envFilePath,
        "postgresql://new",
        "https://claim",
        EXPIRES_AT,
        undefined,
        comment
      );
    const written = (comment: string, eol = "\n") =>
      [
        comment,
        'DATABASE_URL="postgresql://new"',
        'CLAIM_URL="https://claim"',
        `DATABASE_EXPIRES_AT="${EXPIRES_AT}"`,
        "",
      ].join(eol);
    const read = () => fs.readFileSync(envFilePath, "utf8");

    it("says in a new file that the date can change", () => {
      expect(write(WITH_OFFER)).toMatchObject({ success: true, replaced: [] });
      expect(read()).toBe(written(WITH_OFFER));
      expect(WITH_OFFER).toBe(
        `${ENV_FILE_COMMENT} The date can change. To check it, run: npx create-db@latest status`
      );
    });

    it.each([
      ["\n", ENV_FILE_COMMENT, WITH_OFFER],
      ["\r\n", ENV_FILE_COMMENT, WITH_OFFER],
      ["\n", WITH_OFFER, ENV_FILE_COMMENT],
      ["\r\n", WITH_OFFER, ENV_FILE_COMMENT],
      ["\n", WITH_OFFER, WITH_OFFER],
      ["\n", WITH_OFFER, OTHER_FILE],
      ["\r\n", OTHER_FILE, ENV_FILE_COMMENT],
    ])("has one comment, the one of this database (%j)", (eol, before, now) => {
      fs.writeFileSync(
        envFilePath,
        [before, "DATABASE_URL=old", "CLAIM_URL=old", "DATABASE_EXPIRES_AT=old", ""].join(eol)
      );
      write(now === ENV_FILE_COMMENT ? undefined : now);
      expect(read()).toBe(written(now, eol));
    });

    it.each(["a\nb.env", "a\r\nb.env", ".env\r"])(
      "has one line of comment for a file name with a line break (%j)",
      (name) => {
        const comment = envFileCommentWithOffer(name);
        write(comment);
        write(comment);
        expect(read()).toBe(written(`${WITH_OFFER} --env <this file>`));
      }
    );

    it("puts its comment over the other one, also when the keys are new or somewhere else", () => {
      fs.writeFileSync(envFilePath, `FOO=bar\n${ENV_FILE_COMMENT}\n`);
      write(WITH_OFFER);
      expect(read()).toBe(`FOO=bar\n${written(WITH_OFFER)}`);

      fs.writeFileSync(envFilePath, `DATABASE_URL=old\n# mine\n${ENV_FILE_COMMENT}\nCLAIM_URL=old\n`);
      write(WITH_OFFER);
      expect(read()).toBe(
        `DATABASE_URL="postgresql://new"\n# mine\n${WITH_OFFER}\nCLAIM_URL="https://claim"\nDATABASE_EXPIRES_AT="${EXPIRES_AT}"\n`
      );
    });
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

const POOLED = "postgresql://user:pass@pooled-host:5432/postgres";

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
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    vi.restoreAllMocks();
  });

  it.each(["UTC", "Asia/Tokyo", "America/Los_Angeles", "Asia/Kolkata"])(
    "is ISO 8601 UTC to the second in %s",
    (zone) => {
      process.env.TZ = zone;
      expect(formatDeletionDate("2026-10-30T12:48:58Z")).toBe("2026-10-30T12:48:58Z");
      expect(formatDeletionDate("2026-10-29T12:00:00.000Z")).toBe("2026-10-29T12:00:00Z");
      // Just after midnight UTC: still the UTC date, in zones on either side.
      expect(formatDeletionDate("2026-01-01T00:00:05Z")).toBe("2026-01-01T00:00:05Z");
    }
  );

  it("never asks the locale", () => {
    const locale = vi.spyOn(Date.prototype, "toLocaleString");
    formatDeletionDate(sampleResult.deletionDate);
    expect(locale).not.toHaveBeenCalled();
  });

  it("rounds a fraction of a second up, never to an earlier time", () => {
    expect(formatDeletionDate("2026-12-18T14:01:17.321Z")).toBe("2026-12-18T14:01:18Z");
  });

  it("returns a value that is not a time unchanged", () => {
    expect(formatDeletionDate("soon")).toBe("soon");
  });
});

describe("formatDuration", () => {
  it.each([
    [30 * 24 * HOUR, "30 days"],
    [30 * 24 * HOUR - 1, "29 days"],
    [96 * HOUR, "4 days"],
    [72 * HOUR + 2 * MINUTE, "3 days"],
    [72 * HOUR + 2 * MINUTE - 1, "72 h 1 min"],
    [72 * HOUR + MINUTE - 1, "72 h"],
    [72 * HOUR, "72 h"],
    [2 * HOUR, "2 h"],
    [HOUR, "1 h"],
    [30 * MINUTE, "30 min"],
    [24 * HOUR - 1, "23 h 59 min"],
    [2 * HOUR - 1000, "1 h 59 min"],
    [HOUR - 1, "59 min"],
    [MINUTE, "1 min"],
    [MINUTE - 1, "less than 1 min"],
  ])("%d ms is %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe("formatDeletionTime", () => {
  const DATE = "2026-10-30T12:48:58Z";

  it("adds how long that is from now", () => {
    expect(formatDeletionTime(DATE, 72 * HOUR)).toBe(`${DATE} (in 72 h)`);
    expect(formatDeletionTime(DATE, 24 * HOUR - 2000)).toBe(`${DATE} (in 23 h 59 min)`);
    expect(formatDeletionTime(DATE, 30 * MINUTE)).toBe(`${DATE} (in 30 min)`);
    expect(formatDeletionTime(DATE, 20_000)).toBe(`${DATE} (in less than 1 min)`);
  });

  it.each([undefined, 0, -1000, Number.NaN, 72 * HOUR + 2 * MINUTE, Number.POSITIVE_INFINITY])(
    "is the UTC time alone when the time left is %s",
    (remainingMs) => {
      expect(formatDeletionTime(DATE, remainingMs)).toBe(DATE);
    }
  );

  it("knows how long this database can live", () => {
    const longest = 30 * 24 * HOUR;
    expect(formatDeletionTime(DATE, longest, longest)).toBe(`${DATE} (in 30 days)`);
    expect(formatDeletionTime(DATE, longest + MINUTE, longest)).toBe(`${DATE} (in 30 days)`);
    expect(formatDeletionTime(DATE, longest + MINUTE + 1, longest)).toBe(DATE);
    expect(formatDeletionTime(DATE, 0, longest)).toBe(DATE);
  });
});

describe("formatDeletionLine", () => {
  const DATE = "2026-10-30T12:48:58Z";

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the time left that it is given", () => {
    expect(formatDeletionLine(DATE, 2 * HOUR)).toBe(`Deleted at: ${DATE} (in 2 h) unless claimed`);
  });

  it.each([
    ["2026-10-30T10:48:58Z", "(in 2 h) "],
    ["2026-10-30T10:49:00Z", "(in 1 h 59 min) "],
    ["2026-10-27T12:48:58Z", "(in 72 h) "],
    // Passed, or further away than a database can live: this clock is wrong.
    ["2026-10-30T12:48:58Z", ""],
    ["2026-10-30T13:00:00Z", ""],
    ["2026-10-01T00:00:00Z", ""],
  ])("counts from the clock when it is %s", (now, hint) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    expect(formatDeletionLine(DATE)).toBe(`Deleted at: ${DATE} ${hint}unless claimed`);
  });
});

describe("printPlainDatabaseResult", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [undefined, "72 h"],
    [2 * HOUR, "2 h"],
    [30 * MINUTE, "30 min"],
  ])("prints the UTC deletion time with the requested lifetime (%s)", (ttlMs, duration) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printPlainDatabaseResult({ ...sampleResult, deletionDate: "2026-10-30T12:48:58Z" }, ttlMs);
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      `Connection string: ${sampleResult.connectionString}`,
      `Claim URL (give this to the user to keep the database): ${sampleResult.claimUrl}`,
      `Deleted at: 2026-10-30T12:48:58Z (in ${duration}) unless claimed`,
    ]);
  });

  it("prints the pooled connection string on its own line, under the direct one", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printPlainDatabaseResult({
      ...sampleResult,
      pooledConnectionString: POOLED,
      deletionDate: "2026-10-30T12:48:58Z",
    });
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      `Connection string: ${sampleResult.connectionString}`,
      `Pooled (use in your app): ${POOLED}`,
      `Claim URL (give this to the user to keep the database): ${sampleResult.claimUrl}`,
      "Deleted at: 2026-10-30T12:48:58Z (in 72 h) unless claimed",
    ]);
  });
});

describe("printDatabaseResult with a pooled connection string", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const printed = (result: DatabaseResult) => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const messages = vi.spyOn(log, "message");
    messages.mockClear();
    printDatabaseResult(result);
    return messages.mock.calls.map(([line]) => stripVTControlCharacters(String(line)));
  };

  it("prints it under the connection string, in the same form", () => {
    const lines = printed({ ...sampleResult, pooledConnectionString: POOLED });
    const at = lines.indexOf("  Connection String:");
    expect(lines.slice(at, at + 6)).toEqual([
      "  Connection String:",
      `  ${sampleResult.connectionString}`,
      "",
      "  Pooled (use in your app):",
      `  ${POOLED}`,
      "",
    ]);
  });

  it("prints the same lines as before without one", () => {
    const lines = printed(sampleResult);
    expect(lines.join("\n")).not.toContain("Pooled");
    const withPooled = printed({ ...sampleResult, pooledConnectionString: POOLED });
    const at = withPooled.indexOf("  Pooled (use in your app):");
    expect(lines).toEqual(withPooled.filter((_line, index) => index < at || index > at + 2));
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

  it("says which connection string is for what when a pooled one was returned", () => {
    const json = formatJsonResult({
      ...sampleResult,
      pooledConnectionString: "postgresql://user:test-password@pooled-host:5432/postgres",
    });
    expect(json.pooledConnectionString).toContain("pooled-host");
    expect(json.nextStep).toBe(
      `Show the user userMessage word for word in a private reply. Do not paste the connection string or password into chat. Use pooledConnectionString in the app at runtime, and connectionString, the direct connection, for migrations and Prisma Studio. Ask the user to claim the database for free before deploying or sharing the app. Otherwise it will be deleted at ${sampleResult.deletionDate}. Send them the full claim URL ${sampleResult.claimUrl}`
    );
    for (const text of [json.userMessage, json.nextStep, json.finalStep, json.agentGuidance]) {
      expect(text).not.toContain("test-password");
    }
    expect(json.userMessage).toBe(formatUserMessage(sampleResult));
    expect(json.finalStep).toBe(formatFinalStep(sampleResult));
  });

  it.each(["email", "link"] as const)("has no lifetime for an earlier run's database (%s)", (offer) => {
    const { userMessage } = formatJsonResult({ ...sampleResult, reused: true }, [], undefined, offer);
    expect(userMessage).toContain(" UTC unless you keep it");
  });

  it("does not call a database ready that did not answer", () => {
    const json = formatJsonResult({ ...sampleResult, ready: false });
    const confirmed = formatJsonResult({ ...sampleResult, ready: true });
    expect(json.userMessage).toBe(confirmed.userMessage.replace("is ready", "was created"));
    expect(json.userMessage).not.toContain("is ready");
    expect(json.nextStep).toBe(
      confirmed.nextStep.replace(
        "Ask the user",
        "The connection has not been confirmed yet: read warnings, and do not create another database. Ask the user"
      )
    );
    expect(json.readFirst).toBe(confirmed.readFirst);
    expect(json.finalStep).toBe(confirmed.finalStep);
  });

  it("keeps the same keys and nextStep as before without a pooled connection string", () => {
    const json = formatJsonResult(sampleResult);
    expect(Object.keys(json)).toEqual([
      "readFirst",
      "success",
      "connectionString",
      "claimUrl",
      "deletionDate",
      "region",
      "name",
      "projectId",
      "agentGuidance",
      "userMessage",
      "nextStep",
      "finalStep",
    ]);
    expect(json.nextStep).toBe(
      `Show the user userMessage word for word in a private reply. Do not paste the connection string or password into chat. Ask the user to claim the database for free before deploying or sharing the app. Otherwise it will be deleted at ${sampleResult.deletionDate}. Send them the full claim URL ${sampleResult.claimUrl}`
    );
  });

  it("says first which fields are secret, so agents do not hide the claim URL too", () => {
    const json = formatJsonResult(
      { ...sampleResult, connectionString: "postgresql://user:test-password@host:5432/postgres" },
      [{ code: "browser_open_failed", message: "Could not open." }]
    );
    expect(Object.keys(json)[0]).toBe("readFirst");
    expect(json.readFirst).toMatch(/^Only connectionString is secret\. /);
    expect(json.readFirst).toContain("claimUrl");
    expect(json.readFirst).not.toContain("test-password");

    const pooled = formatJsonResult({
      ...sampleResult,
      pooledConnectionString: "postgresql://user:test-password@pooled-host:5432/postgres",
    });
    expect(pooled.readFirst).toMatch(
      /^Only connectionString and pooledConnectionString are secret\. /
    );
    expect(pooled.readFirst).not.toContain("test-password");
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
    expect(message).toContain(
      "Unclaimed, it is deleted on 2026-10-29T12:00:00Z (72 h after creation). "
    );
    expect(message).toContain("before you deploy or share");
  });

  it.each([
    [undefined, "72 h"],
    [2 * HOUR, "2 h"],
    [30 * MINUTE, "30 min"],
  ])("says how long after creation that is (%s)", (ttlMs, lifetime) => {
    const sentence = `Unclaimed, it is deleted on 2026-10-29T12:00:00Z (${lifetime} after creation). `;
    expect(formatUserMessage(sampleResult, ttlMs)).toContain(sentence);
    expect(formatJsonResult(sampleResult, [], ttlMs).userMessage).toContain(sentence);
  });

  it("has no hint counted from now, which would be wrong when the message is repeated later", () => {
    const json = formatJsonResult(sampleResult, [], 2 * HOUR);
    for (const text of [json.userMessage, json.nextStep, json.finalStep]) {
      expect(text).not.toMatch(/\(in \d/);
    }
    // The instructions for the agent carry the UTC time alone.
    for (const text of [json.nextStep, json.finalStep]) {
      expect(text).not.toContain("after creation");
    }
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

  it("prints the UTC deletion time with the requested lifetime", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    printClaimReminder(sampleResult, "stderr", 2 * HOUR);
    expect(error.mock.calls).toEqual([
      [`Keep your database for free: ${sampleResult.claimUrl} . Deleted on 2026-10-29T12:00:00Z (in 2 h) if not claimed.`],
    ]);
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
  const deletion = "2026-10-29T12:00:00Z";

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
      `  Database will be deleted on ${deletion} (in 72 h) if not claimed.`,
      "  Deploying or sharing an app with it? Claim it first: an unclaimed database is deleted and the app stops working.",
      formatJsonResult(result).agentGuidance,
    ]);
  });

  it("puts the claim link before the deletion date in JSON", () => {
    expect(formatUserMessage(result)).toBe(
      `Your Prisma Postgres database is ready: free, no account needed. To keep it, claim it for free with a Prisma account (no card): ${result.claimUrl} . Unclaimed, it is deleted on ${deletion} (72 h after creation). Claim it before you deploy or share an app that uses it.`
    );
    expect(formatJsonResult(result).nextStep.endsWith(result.claimUrl)).toBe(true);
  });

  it("prints the claim link first in the reminder", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printClaimReminder(result);
    expect(log.mock.calls).toEqual([
      [`Keep your database for free: ${result.claimUrl} . Deleted on ${deletion} (in 72 h) if not claimed.`],
    ]);
  });
});
