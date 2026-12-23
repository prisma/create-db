import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabaseCore } from "../src/core/database.js";

// The pooled connection string comes from the create service's response and
// from nowhere else. No test here reaches a service: fetch is replaced.

const DIRECT = "postgresql://user:not-a-real-secret@db.example.test:5432/postgres";
const POOLED = "postgresql://user:not-a-real-secret@pooled.db.example.test:5432/postgres";

type Endpoints = Record<string, { connectionString?: unknown }>;

function mockCreateService(connections: { endpoints?: Endpoints }[] | undefined) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/analytics")) {
      return new Response(null, { status: 202 });
    }
    return new Response(
      JSON.stringify({
        data: {
          id: "proj_1",
          database: { name: "db", region: { id: "us-east-1" }, connections },
        },
      }),
      { status: 201 }
    );
  });
}

const SOURCES = ["cli", "programmatic"] as const;

const create = (source: (typeof SOURCES)[number]) =>
  createDatabaseCore(
    "us-east-1",
    "https://create.example.test",
    "https://claim.example.test",
    undefined,
    undefined,
    source
  );

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(SOURCES)("createDatabaseCore pooledConnectionString (%s)", (source) => {
  it("returns the pooled string next to the direct one", async () => {
    mockCreateService([
      { endpoints: { direct: { connectionString: DIRECT }, pooled: { connectionString: POOLED } } },
    ]);

    const result = await create(source);

    expect(result).toMatchObject({
      success: true,
      connectionString: DIRECT,
      pooledConnectionString: POOLED,
    });
    expect(Object.keys(result).slice(0, 4)).toEqual([
      "success",
      "connectionString",
      "pooledConnectionString",
      "claimUrl",
    ]);
  });

  it("returns it as the service sent it, whatever the direct host is", async () => {
    const pooled = "postgresql://other:pw@elsewhere.example.test:6543/app?sslmode=require";
    mockCreateService([
      { endpoints: { direct: { connectionString: DIRECT }, pooled: { connectionString: pooled } } },
    ]);

    expect(await create(source)).toMatchObject({ pooledConnectionString: pooled });
  });

  it.each([
    ["no pooled endpoint", { direct: { connectionString: DIRECT } }],
    ["a pooled endpoint with no string", { direct: { connectionString: DIRECT }, pooled: {} }],
    ["an empty pooled string", { direct: { connectionString: DIRECT }, pooled: { connectionString: "" } }],
    ["a blank pooled string", { direct: { connectionString: DIRECT }, pooled: { connectionString: "  " } }],
    ["a null pooled string", { direct: { connectionString: DIRECT }, pooled: { connectionString: null } }],
    ["a pooled value that is not a string", { direct: { connectionString: DIRECT }, pooled: { connectionString: 42 } }],
    ["only an accelerate endpoint besides", { direct: { connectionString: DIRECT }, accelerate: { connectionString: "prisma+postgres://x" } }],
  ])("leaves the field out and still succeeds with %s", async (_label, endpoints) => {
    mockCreateService([{ endpoints: endpoints as Endpoints }]);

    const result = await create(source);

    expect(result).toMatchObject({ success: true, connectionString: DIRECT });
    expect(result).not.toHaveProperty("pooledConnectionString");
    // Nothing is made up from the direct host.
    expect(JSON.stringify(result)).not.toContain("pooled");
  });

  it("has no pooled field when the pooled string is already the connection string", async () => {
    mockCreateService([{ endpoints: { pooled: { connectionString: POOLED } } }]);

    const result = await create(source);

    expect(result).toMatchObject({ success: true, connectionString: POOLED });
    expect(result).not.toHaveProperty("pooledConnectionString");
  });

  it("has no pooled field when no connection has a direct string", async () => {
    const OTHER_POOLED = "postgresql://user:not-a-real-secret@pooled-2.db.example.test:5432/postgres";
    mockCreateService([
      { endpoints: { pooled: { connectionString: POOLED } } },
      { endpoints: { pooled: { connectionString: OTHER_POOLED } } },
    ]);

    const result = await create(source);

    expect(result).toMatchObject({ success: true, connectionString: POOLED });
    expect(result).not.toHaveProperty("pooledConnectionString");
  });

  it("skips a pooled value equal to the direct string and takes a later one", async () => {
    mockCreateService([
      { endpoints: { direct: { connectionString: DIRECT }, pooled: { connectionString: DIRECT } } },
      { endpoints: { pooled: { connectionString: POOLED } } },
    ]);

    expect(await create(source)).toMatchObject({
      connectionString: DIRECT,
      pooledConnectionString: POOLED,
    });
  });

  it("has no pooled field when the only pooled value equals the direct string", async () => {
    mockCreateService([
      { endpoints: { direct: { connectionString: DIRECT }, pooled: { connectionString: DIRECT } } },
    ]);

    const result = await create(source);

    expect(result).toMatchObject({ success: true, connectionString: DIRECT });
    expect(result).not.toHaveProperty("pooledConnectionString");
  });

  it.each([[undefined], [[]], [[{}]], [[{ endpoints: {} }]]])(
    "has no pooled field when there is no connection string (%j)",
    async (connections) => {
      mockCreateService(connections);

      const result = await create(source);

      expect(result).toMatchObject({ success: true, connectionString: null });
      expect(result).not.toHaveProperty("pooledConnectionString");
    }
  );

  it("finds the pooled string on another connection than the direct one", async () => {
    mockCreateService([
      { endpoints: { direct: { connectionString: DIRECT } } },
      { endpoints: { pooled: { connectionString: POOLED } } },
    ]);

    expect(await create(source)).toMatchObject({
      connectionString: DIRECT,
      pooledConnectionString: POOLED,
    });
  });
});

describe("createDatabaseCore pooledConnectionString when a pooled-only connection comes first", () => {
  const pooledFirst = [
    { endpoints: { pooled: { connectionString: POOLED } } },
    { endpoints: { direct: { connectionString: DIRECT } } },
  ];

  it("the CLI takes the direct string from the later connection and returns the pooled one next to it", async () => {
    mockCreateService(pooledFirst);

    expect(await create("cli")).toMatchObject({
      connectionString: DIRECT,
      pooledConnectionString: POOLED,
    });
  });

  it("create() keeps its first connection, so connectionString is the pooled string and no pooled field is added", async () => {
    mockCreateService(pooledFirst);

    const result = await create("programmatic");

    expect(result).toMatchObject({ success: true, connectionString: POOLED });
    expect(result).not.toHaveProperty("pooledConnectionString");
  });
});

describe("createDatabaseCore pooledConnectionString and a direct value that is not a string", () => {
  it("does not fail the library's create", async () => {
    mockCreateService([
      { endpoints: { direct: { connectionString: 42 }, pooled: { connectionString: POOLED } } },
    ]);

    const result = await create("programmatic");

    expect(result).toMatchObject({ success: true, connectionString: 42 });
    expect(result).not.toHaveProperty("pooledConnectionString");
  });
});
