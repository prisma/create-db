import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropProvider, useDropContext } from "../app/contexts/DropContext";
import ConnectPage from "../app/web/connect/page";
import { Navbar } from "../components/Navbar";

const db = vi.hoisted(() => ({
  directConnectionString: "postgresql://user:secret-pass@db.prisma.io:5432/postgres",
  projectId: "proj_1",
  expirationTime: Date.parse("2027-01-02T14:05:00Z") as number | null,
}));
const sendAnalyticsEvent = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../app/web/DatabaseContext", () => ({ useDatabase: () => ({ dbInfo: db }) }));
vi.mock("next/navigation", () => ({ usePathname: () => "/web/connect" }));
vi.mock("@/lib/analytics-client", () => ({ sendAnalyticsEvent }));
vi.mock("../app/web/workspace.module.css", () => ({ default: {} }));

const KEEP = "Keep it for free";
const writeText = vi.fn<(text: string) => Promise<void>>();

function SetProject() {
  const { setProjectId, setTimeRemaining, setIsLoading } = useDropContext();
  useEffect(() => {
    setProjectId("proj_1");
    setTimeRemaining(3600);
    setIsLoading(false);
  }, [setProjectId, setTimeRemaining, setIsLoading]);
  return null;
}

const show = () =>
  render(
    <DropProvider>
      <SetProject />
      <Navbar />
      <ConnectPage />
    </DropProvider>
  );

const press = (name: string | RegExp) =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });

beforeEach(() => {
  db.expirationTime = Date.parse("2027-01-02T14:05:00Z");
  writeText.mockReset().mockResolvedValue(undefined);
  sendAnalyticsEvent.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("open", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the note after copying the connection string", () => {
  it("is not there before a copy, nor after copying a block without the string", async () => {
    show();
    expect(screen.queryByRole("button", { name: KEEP })).toBeNull();
    await press("Copy: Install Prisma");
    expect(screen.queryByRole("button", { name: KEEP })).toBeNull();
    expect(sendAnalyticsEvent).not.toHaveBeenCalled();
  });

  it("says when the database is deleted and opens the claim page with its own tag", async () => {
    show();
    await press("Copy: connection string");
    expect(writeText).toHaveBeenCalledWith(db.directConnectionString);
    expect(screen.getByText(/This database is deleted on/).querySelector("time")?.dateTime).toBe(
      "2027-01-02T14:05:00.000Z"
    );
    expect(screen.getByText(/Anyone with it can read and change your data/)).toBeTruthy();

    await press(KEEP);
    expect(window.open).toHaveBeenCalledWith(
      `${window.location.origin}/claim?projectID=proj_1&utm_source=create-db-frontend&utm_medium=connect_copy`,
      "_blank"
    );
  });

  it("leaves the navbar's claim button with its own tag", async () => {
    show();
    await press(/^Claim\s?database$/);
    expect(window.open).toHaveBeenCalledWith(
      `${window.location.origin}/claim?projectID=proj_1&utm_source=create-db-frontend&utm_medium=claim_button`,
      "_blank"
    );
  });

  it("moves to the .env block when the string is copied there, and counts one copy", async () => {
    show();
    await press("Copy: connection string");
    await press("Copy: Initialize Prisma and add your connection string (.env)");
    expect(screen.getAllByRole("button", { name: KEEP })).toHaveLength(1);
    expect(within(screen.getByRole("tabpanel")).getByRole("button", { name: KEEP })).toBeTruthy();
    expect(sendAnalyticsEvent.mock.calls).toEqual([
      ["create_db:web_connection_copied", { "project-id": "proj_1" }],
    ]);
  });

  it("also shows when the browser blocks the clipboard and the visitor copies by hand", async () => {
    writeText.mockRejectedValue(new Error("blocked"));
    show();
    await press("Copy: connection string");
    expect(screen.getByRole("button", { name: KEEP })).toBeTruthy();
  });

  it("shows nothing when the deletion time is not known", async () => {
    db.expirationTime = null;
    show();
    await press("Copy: connection string");
    expect(screen.queryByRole("button", { name: KEEP })).toBeNull();
  });
});
