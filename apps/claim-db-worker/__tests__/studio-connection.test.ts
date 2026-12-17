import { describe, expect, it } from "vitest";
import { studioConnectionString } from "../app/web/studio/connection";

const direct =
  "postgresql://user:pass@db.prisma.io:5432/postgres?sslmode=require";
const accelerate =
  "prisma+postgres://accelerate.prisma-data.net/?api_key=key";

describe("studioConnectionString", () => {
  it("returns the direct string, not the Accelerate one", () => {
    const cookie = JSON.stringify({
      connectionString: accelerate,
      directConnectionString: direct,
      projectId: "proj_1",
    });

    expect(studioConnectionString(cookie)).toBe(direct);
  });

  it("never falls back to the Accelerate string", () => {
    const cookie = JSON.stringify({ connectionString: accelerate });

    expect(studioConnectionString(cookie)).toBe("");
  });

  it("returns an empty string for a cookie it can't read", () => {
    expect(studioConnectionString("not json")).toBe("");
    expect(studioConnectionString(JSON.stringify({ directConnectionString: 1 }))).toBe("");
  });
});
