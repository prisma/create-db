// The deletion time on the claim page (DR-9407) is counted from the server's
// clock, handed over as a prop. A render that read the browser's clock or
// locale would print another text than the server did.
import React, { act } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaimContent } from "../app/claim/ClaimContent";

vi.mock("next/navigation", () => {
  const router = { push: vi.fn() };
  const searchParams = new URLSearchParams("projectID=proj_a");
  return {
    useRouter: () => router,
    usePathname: () => "/claim",
    useSearchParams: () => searchParams,
  };
});

const HOUR = 60 * 60 * 1000;
const SERVER_TIME = Date.UTC(2026, 9, 30, 10, 48, 58);
const NOTICE = "*Deleted on 2026-10-30 12:48 UTC (in 2 h) unless you claim it.";

const fetchMock = vi.fn();
let root: Root | undefined;

/** Renders on the "server", then hydrates in a browser whose clock reads `browserTime`. */
async function hydrate(
  props: React.ComponentProps<typeof ClaimContent>,
  browserTime: number
) {
  vi.setSystemTime(SERVER_TIME);
  const html = renderToString(<ClaimContent {...props} />);

  vi.setSystemTime(browserTime);
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);

  const errors: unknown[] = [];
  await act(async () => {
    root = hydrateRoot(container, <ClaimContent {...props} />, {
      onRecoverableError: (error) => errors.push(error),
    });
  });
  return { html, container, errors };
}

describe("claim page hydration", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", fetchMock.mockReset().mockRejectedValue(new Error()));
    vi.useFakeTimers({ toFake: ["Date"] });
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it.each([
    ["a page that took 90 s to arrive", SERVER_TIME + 90 * 1000],
    ["a browser clock five hours ahead", SERVER_TIME + 5 * HOUR],
    ["a browser clock a day behind", SERVER_TIME - 24 * HOUR],
  ])("prints the server's text again for %s", async (_, browserTime) => {
    const { html, container, errors } = await hydrate(
      {
        state: "unclaimed",
        deletionDate: "2026-10-30T12:48:58Z",
        renderedAt: SERVER_TIME,
      },
      browserTime
    );

    expect(html).toContain("(in 2 h) unless you claim it.");
    expect(errors).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(container.querySelector("time")?.closest("p")?.textContent).toBe(
      NOTICE
    );
  });

  it("prints the server's end of the claim link again, also when the browser's clock is past it", async () => {
    const { html, container, errors } = await hydrate(
      {
        state: "unclaimed",
        deletionDate: "2026-11-29T09:00:00Z",
        claimLinkEndsAt: "2026-10-30T12:48:58Z",
        renderedAt: SERVER_TIME,
      },
      SERVER_TIME + 5 * HOUR
    );

    const line =
      "This link ends on 2026-10-30 12:48 UTC. Then use the button in our email.";
    expect(html).toContain("(in 29 days) unless you claim it.");
    expect(errors).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(container.textContent).toContain(line);
  });

  it("hydrates the page without a deletion time", async () => {
    const { container, errors } = await hydrate({}, SERVER_TIME + 90 * 1000);

    expect(errors).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      "*Deleted 72 hours after creation or sooner unless you claim it."
    );
  });

  it.each([
    ["five hours ahead", SERVER_TIME + 5 * HOUR],
    ["a day behind", SERVER_TIME - 24 * HOUR],
  ])(
    "changes a page without a deletion time only after hydration, with a browser clock %s",
    async (_, browserTime) => {
      let answer!: (response: Response) => void;
      fetchMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const { html, container, errors } = await hydrate(
        { state: "unclaimed", renderedAt: SERVER_TIME },
        browserTime
      );

      expect(html).toContain("72 hours after creation or sooner");
      expect(container.textContent).toContain("72 hours after creation or sooner");
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      await act(async () =>
        answer(
          Response.json(
            { state: "unclaimed", deletionDate: "2026-10-30T12:48:58Z" },
            { headers: { Date: new Date(SERVER_TIME).toUTCString() } }
          )
        )
      );
      expect(container.textContent).toContain(NOTICE);
      expect(errors).toEqual([]);
      expect(consoleError).not.toHaveBeenCalled();
    }
  );
});
