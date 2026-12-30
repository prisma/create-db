// @vitest-environment node
// The keep page shows what the create-db worker answers, but this worker does
// not bundle that one. When a state, a field or a method changes there, this
// fails until it has changed here too.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type KeepView, renderKeepPage } from "@/lib/keep-page/page";

const read = (path: string) =>
  readFileSync(new URL(`../../create-db-worker/src/${path}`, import.meta.url), "utf8");
const contract = read("keep/contract.ts");

/** The words in quotes in the part of the contract that `pattern` finds. */
const words = (pattern: RegExp) =>
  [...pattern.exec(contract)![1]!.matchAll(/'(\w+)'/g)].map((match) => match[1]!);

const OPEN = {
  state: "open",
  agent: "codex",
  emailHint: "a***@example.com",
  databaseCreatedAt: "2026-12-29T08:15:30Z",
  deletionDate: "2027-01-28T09:00:00Z",
};

async function show(view: unknown) {
  const html = await renderKeepPage(view as KeepView).text();
  return html.slice(html.indexOf("<main>"));
}

describe("the create-db worker's answers about a link", () => {
  const states = words(/export type KeepState =([^;]+);/);
  const agents = words(/const AGENTS = \[([^\]]+)\]/);

  it("are found in its source", () => {
    expect(states).toEqual(expect.arrayContaining(["kept", "ended", "try_again"]));
    expect(agents).toEqual(expect.arrayContaining(["codex", "claude"]));
  });

  it.each(states.filter((state) => state !== "try_again"))(
    "have a page of their own: %s",
    async (state) => {
      expect(await show({ state })).not.toBe(await show({ state: "not_a_state" }));
    }
  );

  it.each(agents)("name an agent this page knows: %s", async (agent) => {
    expect(await show({ ...OPEN, agent })).not.toContain("A coding agent");
  });

  it("have the fields that the question is made of", () => {
    const open = /state: 'open';([^}]+)\}/.exec(contract)![1]!;
    const fields = [...open.matchAll(/^\s*(\w+): string;$/gm)].map((match) => match[1]);
    expect(["state", ...fields]).toEqual(Object.keys(OPEN));
  });

  it.each(["readKeepLink", "confirmKeepLink", "declineKeepLink", "getClaimLinkEnd"])(
    "come from a method that is there: %s",
    (method) => {
      expect(read("index.ts")).toMatch(new RegExp(`^\\t(async )?${method}\\(`, "m"));
    }
  );
});
