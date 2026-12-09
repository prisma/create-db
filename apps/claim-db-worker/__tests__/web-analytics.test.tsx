import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { CodeSnippet, COMMAND_COPIED_EVENT } from "../components/CodeSnippet";
import {
  DatabaseProvider,
  WEB_DATABASE_CREATED_EVENT,
  useDatabase,
} from "../app/web/DatabaseContext";
import { DropProvider } from "../app/contexts/DropContext";

const mockFetch = vi.fn();
global.fetch = mockFetch;

vi.mock("next/navigation", () => {
  // One router for every render, as Next.js returns: a new object each time
  // would change `refreshDatabase` and rerun the initialization effect.
  const router = { replace: vi.fn() };
  return { useRouter: () => router };
});

vi.mock("@/lib/custom-toast", () => ({ customToast: vi.fn() }));

const CONNECTION_STRING = "postgres://user:secret@db.prisma.io:5432/postgres";

/** The analytics events this page sent, as the `/api/analytics` bodies. */
function sentEvents(): { event: string; properties: Record<string, unknown> }[] {
  return mockFetch.mock.calls
    .filter(([url]) => url === "/api/analytics")
    .map(([, init]) => JSON.parse((init as { body: string }).body));
}

function ProjectId() {
  const { dbInfo } = useDatabase();
  return <p>project: {dbInfo.projectId}</p>;
}

function renderWebApp() {
  return render(
    <DropProvider>
      <DatabaseProvider>
        <ProjectId />
      </DatabaseProvider>
    </DropProvider>
  );
}

describe("web interface analytics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    document.cookie = "temp_db_info=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
    mockFetch.mockImplementation(async (url: string) => {
      if (url === "/api/create-db") {
        return {
          ok: true,
          json: async () => ({
            projectId: "proj_web123",
            databaseId: "db_web123",
            response: {
              data: { database: { connectionString: CONNECTION_STRING } },
            },
          }),
        };
      }
      return { ok: true, json: async () => ({ success: true }) };
    });
  });

  it("reports a database created in the browser with its project id and the browser's id", async () => {
    window.localStorage.setItem("create_db:distinct_id", "browser-abc");
    renderWebApp();

    await screen.findByText("project: proj_web123");
    await waitFor(() => expect(sentEvents()).toHaveLength(1));

    expect(sentEvents()[0]).toEqual({
      event: WEB_DATABASE_CREATED_EVENT,
      properties: { "project-id": "proj_web123", distinct_id: "browser-abc" },
    });
  });

  it("never sends the connection string", async () => {
    renderWebApp();

    await screen.findByText("project: proj_web123");
    await waitFor(() => expect(sentEvents()).toHaveLength(1));

    expect(JSON.stringify(sentEvents())).not.toContain("secret");
  });

  it("reports nothing when the database could not be created", async () => {
    mockFetch.mockImplementation(async () => ({ ok: false, status: 500 }));
    renderWebApp();

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith("/api/create-db", { method: "POST" })
    );
    expect(sentEvents()).toHaveLength(0);
  });
});

describe("copy command analytics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  it("reports a copied command with the browser's id", async () => {
    window.localStorage.setItem("create_db:distinct_id", "browser-abc");
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    render(<CodeSnippet />);

    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));

    await waitFor(() => expect(sentEvents()).toHaveLength(1));
    expect(sentEvents()[0]).toEqual({
      event: COMMAND_COPIED_EVENT,
      properties: { distinct_id: "browser-abc" },
    });
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
  });

  it("reports nothing when the copy failed", async () => {
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    render(<CodeSnippet />);

    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));

    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
    expect(sentEvents()).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/to copy/));
    // the recovery itself: the command is selected for a manual copy
    expect(window.getSelection()?.toString()).toBe("npx create-db@latest");
  });
});
