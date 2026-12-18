import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import StudioPage from "../app/web/studio/page";
import StudioClient from "../app/web/studio/StudioClient";

const Studio = vi.hoisted(() =>
  vi.fn<(props: Record<string, unknown>) => null>(() => null)
);
const getCookie = vi.hoisted(() => vi.fn());
const createStudioBFFClient = vi.hoisted(() => vi.fn());

vi.mock("next/headers", () => ({ cookies: async () => ({ get: getCookie }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`Redirect to ${url}`);
  },
}));
vi.mock("@prisma/studio-core/data/bff", () => ({ createStudioBFFClient }));
vi.mock("@prisma/studio-core/data/postgres-core", () => ({
  createPostgresAdapter: vi.fn(),
}));
vi.mock("@prisma/studio-core/ui/index.css", () => ({}));
vi.mock("@prisma/studio-core/ui", () => ({ Studio }));

const connectionString =
  "prisma+postgres://accelerate.prisma-data.net/?api_key=test";

describe("Studio workspace", () => {
  it("passes the direct connection from the cookie to the Studio API", async () => {
    const directConnectionString =
      "postgresql://user:pass@db.prisma.io:5432/postgres";
    getCookie.mockReturnValueOnce({
      value: JSON.stringify({ connectionString, directConnectionString }),
    });

    render(await StudioPage());

    expect(getCookie).toHaveBeenCalledWith("temp_db_info");
    expect(createStudioBFFClient).toHaveBeenCalledWith({
      url: "/api/studio",
      customHeaders: { "X-Connection-String": directConnectionString },
    });
  });

  it("uses the built-in light theme without a theme switcher", () => {
    render(<StudioClient connectionString="postgresql://user:pass@db.prisma.io:5432/postgres" />);

    const props = Studio.mock.lastCall?.[0];
    expect(props).toMatchObject({ themeMode: "light" });
    expect(props).not.toHaveProperty("theme");
    expect(props).not.toHaveProperty("onThemeModeChange");
  });

  it("redirects home when the cookie only has an Accelerate URL", async () => {
    getCookie.mockReturnValueOnce({
      value: JSON.stringify({ connectionString }),
    });
    await expect(StudioPage()).rejects.toThrow("Redirect to /");
  });
});
