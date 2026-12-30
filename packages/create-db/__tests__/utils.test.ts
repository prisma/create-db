import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import {
  isDatabaseError,
  isDatabaseSuccess,
  type CreateDatabaseResult,
} from "../src/index.js";
import { isUrl } from "../src/utils/env-utils.js";

describe("type guards", () => {
  describe("isDatabaseError()", () => {
    it("returns true for error results", () => {
      const error: CreateDatabaseResult = {
        success: false,
        error: "api_error",
        message: "Something went wrong",
      };
      expect(isDatabaseError(error)).toBe(true);
      expect(isDatabaseSuccess(error)).toBe(false);
    });
  });

  describe("isDatabaseSuccess()", () => {
    it("returns true for success results", () => {
      const success: CreateDatabaseResult = {
        success: true,
        connectionString: "postgresql://...",
        claimUrl: "https://...",
        deletionDate: "2025-01-01",
        region: "us-east-1",
        name: "test-db",
        projectId: "proj_123",
      };
      expect(isDatabaseSuccess(success)).toBe(true);
      expect(isDatabaseError(success)).toBe(false);
    });
  });
});

describe("isUrl()", () => {
  it.each(["postgresql", "prisma+postgres", "pg", "a-b", "a+b", "a.b"])(
    "knows a connection string with the scheme %s",
    (scheme) => {
      const url = `${scheme}://user:not-a-real-secret@db.example.test:5432/postgres`;
      expect([url, `DATABASE_URL="${url}"`].map(isUrl)).toEqual([true, true]);
    }
  );

  it.each([".env", "C://app/.env", "../C://app/.env", "proj_abc123"])("%s is not a URL", (value) => {
    expect(isUrl(value)).toBe(false);
  });

  it.runIf(process.platform !== "win32")("a file that is there is not a URL, whatever its name is", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "create-db-is-url-"));
    try {
      const file = `${folder}/x+://.env`;
      expect(isUrl(file)).toBe(true);
      fs.mkdirSync(path.join(folder, "x+:"));
      fs.writeFileSync(file, "");
      expect(isUrl(file)).toBe(false);
    } finally {
      fs.rmSync(folder, { recursive: true });
    }
  });
});
