import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import { execa } from "execa";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import { fileURLToPath } from "url";
import { openUrlInBrowser } from "../src/cli/output.js";
import { buildClaimUrl } from "../src/core/claim-url.js";

// `--open` with the machine's own browser: does it ask for the whole claim
// URL? It opens windows and changes the registry, so it runs only on the CI
// machines that set REAL_BROWSER_TEST. The claim service is a local stand-in.

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.mjs");
const PROJECT_ID = "proj_real_browser";

describe.runIf(process.env.REAL_BROWSER_TEST)("--open with a real browser", () => {
  let server: http.Server;
  let workerUrl: string;
  let pages: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/claim")) pages.push(url);
      res.setHeader("Content-Type", url.startsWith("/api/") ? "application/json" : "text/html");
      res.end(url.startsWith("/api/") ? JSON.stringify({ state: "unclaimed" }) : "<p>claim</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    workerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    pages = [];
  });

  const claim = async () => {
    const { stdout } = await execa("node", [CLI_PATH, "claim", PROJECT_ID, "--open", "--json"], {
      env: { CLAIM_DB_WORKER_URL: workerUrl, DO_NOT_TRACK: "1" },
    });
    return JSON.parse(stdout);
  };

  // A browser's first start on a fresh machine is slow.
  const openedPage = () =>
    expect.poll(() => pages[0], { timeout: 60_000, interval: 250 });

  it("asks for the whole claim URL after `claim --open`", { timeout: 90_000 }, async () => {
    const output = await claim();
    expect(output.opened).toBe(true);
    await openedPage().toBe(
      `/claim?projectID=${PROJECT_ID}&utm_source=create-db&utm_medium=cli`
    );
    expect(output.claimUrl).toBe(`${workerUrl}${pages[0]}`);
  });

  it("keeps characters that a shell would change", { timeout: 90_000 }, async () => {
    const utmSource = "a b&c#d %PATH% $HOME 'e' *";
    const url = buildClaimUrl(workerUrl, { projectId: PROJECT_ID, utmSource });
    expect(openUrlInBrowser(url)).toEqual({ success: true });
    // The last page: a late reload of the first test's page may come before it.
    await expect.poll(() => {
      const page = pages.at(-1);
      return page && Object.fromEntries(new URL(page, workerUrl).searchParams);
    }, { timeout: 60_000, interval: 250 }).toEqual({
      projectID: PROJECT_ID,
      utm_source: utmSource,
      utm_medium: "cli",
    });
  });

  it.runIf(process.platform === "win32")("says so when the default browser is missing", { timeout: 90_000 }, async () => {
    const reg = (...args: string[]) => {
      const { status, stdout, stderr } = spawnSync("reg", args, { encoding: "utf8" });
      expect(status, stderr).toBe(0);
      return stdout;
    };
    const choice = reg(
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice",
      "/v",
      "ProgId"
    );
    const progId = /REG_SZ\s+(\S+)/.exec(choice)?.[1];
    expect(progId).toBeDefined();
    // The user's classes win over the machine's.
    const override = `HKCU\\Software\\Classes\\${progId}`;
    reg("add", `${override}\\shell\\open\\command`, "/ve", "/d", '"C:\\missing\\browser.exe" "%1"', "/f");
    try {
      const output = await claim();
      expect(output).toMatchObject({ success: true, opened: false });
      expect(output.claimUrl).toContain(`projectID=${PROJECT_ID}&utm_source=`);
    } finally {
      reg("delete", override, "/f");
    }
  });
});
