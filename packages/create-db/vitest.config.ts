import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["__tests__/**/*.test.ts"],
    // No test may wait for a real database: the wait is off unless a test
    // turns it on against a local stand-in.
    env: { CREATE_DB_WAIT_MS: "0" },
  },
});
