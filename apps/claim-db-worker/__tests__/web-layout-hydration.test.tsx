import React, { act } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebLayout from "../app/web/WebLayoutClient";
import { DropProvider } from "../app/contexts/DropContext";

vi.mock("next/navigation", () => {
  const router = { push: vi.fn(), replace: vi.fn() };
  return { useRouter: () => router, usePathname: () => "/web/connect" };
});

vi.mock("@/lib/custom-toast", () => ({ customToast: vi.fn() }));

// Vitest would run the CSS module through the app's Tailwind PostCSS setup.
vi.mock("../app/web/workspace.module.css", () => ({ default: {} }));

let root: Root | undefined;
const EXPIRED_TEXT = "has expired or has been claimed";

function App() {
  return (
    <DropProvider>
      <WebLayout>
        <p>workspace content</p>
      </WebLayout>
    </DropProvider>
  );
}

function saveDatabaseCookie(expirationTime: number) {
  const dbInfo = {
    connectionString: "prisma+postgres://accelerate.prisma-data.net/?api_key=key",
    directConnectionString: "postgresql://user:pass@db.prisma.io:5432/postgres",
    projectId: "proj_1",
    databaseId: "db_1",
    expirationTime,
  };
  document.cookie = `temp_db_info=${encodeURIComponent(JSON.stringify(dbInfo))};path=/`;
}

function observeExpiredScreen(container: HTMLElement) {
  const hasExpiredText = (node: Node) => node.textContent?.includes(EXPIRED_TEXT) ?? false;
  let showedExpired = hasExpiredText(container);
  const inspect = (records: MutationRecord[]) => {
    // A render can replace the expired screen before the observer runs.
    showedExpired ||= hasExpiredText(container) || records.some((record) =>
      record.oldValue?.includes(EXPIRED_TEXT) ||
      Array.from(record.addedNodes).some(hasExpiredText) ||
      Array.from(record.removedNodes).some(hasExpiredText)
    );
  };
  const observer = new MutationObserver(inspect);
  observer.observe(container, { childList: true, subtree: true, characterDataOldValue: true });

  return () => {
    inspect(observer.takeRecords());
    observer.disconnect();
    return showedExpired;
  };
}

it.each([
  [EXPIRED_TEXT, true],
  ["workspace content", false],
] as const)("detects a synchronously replaced subtree containing %s", async (text, expected) => {
  const container = document.createElement("div");
  const stopObserving = observeExpiredScreen(container);
  const screen = document.createElement("p");
  screen.textContent = text;
  container.appendChild(screen);
  container.replaceChildren("workspace content");
  await Promise.resolve();
  expect(stopObserving()).toBe(expected);
});

/**
 * Renders the layout on the "server" (no cookie access), then hydrates it in
 * the DOM with a saved database, as a returning visitor's full page load does.
 * Returns the hydration errors React reported and whether the "expired"
 * screen was ever shown.
 */
async function hydrateReturningVisit() {
  const html = renderToString(<App />);
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);

  const stopObserving = observeExpiredScreen(container);

  const errors: unknown[] = [];
  await act(async () => {
    root = hydrateRoot(container, <App />, {
      onRecoverableError: (error) => errors.push(error),
    });
  });
  return { container, errors, showedExpired: stopObserving() };
}

describe("web workspace hydration", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    document.cookie = "temp_db_info=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  });

  it("hydrates a returning visitor without a mismatch or the expired screen", async () => {
    saveDatabaseCookie(Date.now() + 60 * 60 * 1000);

    const { container, errors, showedExpired } = await hydrateReturningVisit();

    expect(errors).toEqual([]);
    expect(showedExpired).toBe(false);
    expect(container.textContent).toContain("workspace content");
    expect(container.textContent).toContain("Deleted in");
  });

  it("still shows the expired screen once the countdown reaches zero", async () => {
    saveDatabaseCookie(Date.now() + 1500);

    const { container } = await hydrateReturningVisit();
    expect(container.textContent).not.toContain(EXPIRED_TEXT);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(container.textContent).toContain(EXPIRED_TEXT);
  });
});
