import { describe, it, expect, vi, beforeEach } from "vitest";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { freebuffClaimTarget, reportFreebuffClaim } from "@/lib/freebuff";

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(),
}));

function cloudflareContext(
  reportFreebuffClaim: (projectID: string) => Promise<string>
) {
  const waitUntil = vi.fn();
  vi.mocked(getCloudflareContext).mockReturnValue({
    env: { CREATE_DB_WORKER: { reportFreebuffClaim } },
    ctx: { waitUntil },
  } as unknown as ReturnType<typeof getCloudflareContext>);
  return { waitUntil };
}

describe("reportFreebuffClaim", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("reports the claim for the project, after the response", async () => {
    const reportClaim = vi.fn().mockResolvedValue("reported");
    const { waitUntil } = cloudflareContext(reportClaim);

    reportFreebuffClaim("proj_1");

    expect(reportClaim).toHaveBeenCalledWith("proj_1");
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBe("reported");
  });

  it("does not throw when the report fails", async () => {
    const { waitUntil } = cloudflareContext(
      vi.fn().mockRejectedValue(new Error("create-db worker is down"))
    );

    expect(() => reportFreebuffClaim("proj_1")).not.toThrow();
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
  });

  it("does not throw when the binding or the Cloudflare context is missing", () => {
    vi.mocked(getCloudflareContext).mockReturnValue({
      env: {},
      ctx: { waitUntil: vi.fn() },
    } as unknown as ReturnType<typeof getCloudflareContext>);
    expect(() => reportFreebuffClaim("proj_1")).not.toThrow();

    vi.mocked(getCloudflareContext).mockImplementation(() => {
      throw new Error("no Cloudflare context");
    });
    expect(() => reportFreebuffClaim("proj_1")).not.toThrow();
  });
});

describe("freebuffClaimTarget", () => {
  const CLICK_ID = "bfc_1.signed-click.id";
  const findProject = (result: Promise<string | null>) => {
    const findFreebuffProject = vi.fn().mockReturnValue(result);
    vi.mocked(getCloudflareContext).mockReturnValue({
      env: { CREATE_DB_WORKER: { findFreebuffProject } },
    } as unknown as ReturnType<typeof getCloudflareContext>);
    return findFreebuffProject;
  };
  const parse = (target: string) => new URL(target, "https://create-db.test");

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("leads to the claim page of the click's database, without the click id", async () => {
    const findFreebuffProject = findProject(Promise.resolve("proj_1"));

    const target = await freebuffClaimTarget(CLICK_ID);

    expect(findFreebuffProject).toHaveBeenCalledWith(CLICK_ID);
    expect(target).not.toContain(CLICK_ID);
    expect(parse(target).pathname).toBe("/claim");
    expect(Object.fromEntries(parse(target).searchParams)).toEqual({
      projectID: "proj_1",
      utm_source: "freebuff/agentic",
      utm_medium: "cli",
      utm_content: "claim_button",
    });
  });

  it("says the link has expired when the click has no database", async () => {
    findProject(Promise.resolve(null));

    const target = parse(await freebuffClaimTarget(CLICK_ID));

    expect(target.pathname).toBe("/error");
    expect(target.searchParams.get("title")).toBe("This claim link has expired");
  });

  it("asks to try again when the lookup fails, without logging the click id", async () => {
    findProject(Promise.reject(new Error(`failed for ${CLICK_ID}`)));

    const target = await freebuffClaimTarget(CLICK_ID);

    expect(parse(target).pathname).toBe("/error");
    expect(parse(target).searchParams.get("message")).toContain("try the claim button again");
    expect(target).not.toContain(CLICK_ID);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(CLICK_ID);
  });
});
