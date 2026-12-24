import { describe, it, expect, vi, beforeEach } from "vitest";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { recordClaim } from "@/lib/claim-record";

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: vi.fn() }));

const waitUntil = vi.fn();
const contextWith = (env: unknown) =>
  vi.mocked(getCloudflareContext).mockReturnValue({
    env,
    ctx: { waitUntil },
  } as unknown as ReturnType<typeof getCloudflareContext>);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("recordClaim", () => {
  it("tells the create-db worker, after the response", async () => {
    const worker = { recordClaim: vi.fn().mockResolvedValue(undefined) };
    contextWith({ CREATE_DB_WORKER: worker });

    recordClaim("proj_1");

    expect(worker.recordClaim).toHaveBeenCalledWith("proj_1");
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it("never fails the claim: a failed call, an older worker, no binding, no context", async () => {
    contextWith({
      CREATE_DB_WORKER: { recordClaim: vi.fn().mockRejectedValue(new Error("down")) },
    });
    expect(() => recordClaim("proj_1")).not.toThrow();
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();

    for (const env of [{ CREATE_DB_WORKER: {} }, {}, undefined]) {
      contextWith(env);
      expect(() => recordClaim("proj_1")).not.toThrow();
    }
    vi.mocked(getCloudflareContext).mockImplementation(() => {
      throw new Error("no Cloudflare context");
    });
    expect(() => recordClaim("proj_1")).not.toThrow();
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });
});
