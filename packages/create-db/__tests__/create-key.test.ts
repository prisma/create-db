import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { cacheFolder, openCreateKey, type CreateKeyRequest } from "../src/core/create-key.js";

// The record of a create request's key in the user's cache folder. No network
// and no command: see rerun-create.test.ts for those.

const SERVICE = "https://create.example.test";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HOUR_MS = 60 * 60 * 1000;
const isPosix = process.platform !== "win32";
const isLinux = process.platform === "linux";

let root: string;
let folder: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "create-db-key-")));
  folder = path.join(root, "cache", "create-db");
  vi.spyOn(process, "cwd").mockReturnValue(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const open = (request: Partial<CreateKeyRequest> = {}, serviceUrl = SERVICE) =>
  openCreateKey(folder, serviceUrl, { region: "us-east-1", isRegionChosen: false, ...request });

const recordFile = () => path.join(folder, fs.readdirSync(folder)[0]!);
const readRecord = () => JSON.parse(fs.readFileSync(recordFile(), "utf8"));

/** Change the one record. Its run has this test's process id, so it counts as ended. */
function editRecord(change: (record: any) => void) {
  const record = readRecord();
  change(record);
  fs.writeFileSync(recordFile(), JSON.stringify(record));
}

describe("the cache folder", () => {
  it.each<[string, NodeJS.Platform, NodeJS.ProcessEnv, string]>([
    ["Linux", "linux", {}, path.join(os.homedir(), ".cache", "create-db")],
    ["XDG_CACHE_HOME", "linux", { XDG_CACHE_HOME: "/xdg" }, path.join("/xdg", "create-db")],
    [
      "a relative XDG_CACHE_HOME",
      "linux",
      { XDG_CACHE_HOME: "xdg" },
      path.join(os.homedir(), ".cache", "create-db"),
    ],
    ["macOS", "darwin", {}, path.join(os.homedir(), "Library", "Caches", "create-db")],
    ["Windows", "win32", { LOCALAPPDATA: "/local" }, path.join("/local", "create-db")],
  ])("follows %s", (_, platform, env, expected) => {
    expect(cacheFolder(env, platform)).toBe(expected);
  });
});

describe("a new key", () => {
  it("is saved in one file with a hash as its name", () => {
    const key = open();
    expect(key).toMatchObject({ source: "new", isKept: true, region: "us-east-1" });
    expect(key.value).toMatch(UUID_V4);
    expect(fs.readdirSync(folder)).toEqual([expect.stringMatching(/^[0-9a-f]{64}\.json$/)]);
    expect(readRecord().key).toBe(key.value);
  });

  it.runIf(isPosix)("is readable by this user only, also in a folder that was open", () => {
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o755);
    open();
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(recordFile()).mode & 0o777).toBe(0o600);
  });

  it("is one per project folder and service", () => {
    const keys = [open(), open({}, "https://other.example.test")];
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    vi.mocked(process.cwd).mockReturnValue(project);
    keys.push(open());
    expect(new Set(keys.map(({ value }) => value)).size).toBe(3);
    expect(keys.every(({ source }) => source === "new")).toBe(true);
    expect(fs.readdirSync(folder)).toHaveLength(3);
  });

  it("is gone once it is forgotten", () => {
    const key = open();
    key.forget();
    expect(fs.readdirSync(folder)).toEqual([]);
    expect(open().value).not.toBe(key.value);
  });
});

describe("a saved key", () => {
  it("is used again with its region and lifetime", () => {
    const first = open({ region: "eu-west-3", ttlMs: HOUR_MS });
    expect(open()).toMatchObject({
      value: first.value,
      source: "saved",
      isKept: true,
      region: "eu-west-3",
      ttlMs: HOUR_MS,
      createdEventSent: false,
    });
    expect(fs.readdirSync(folder)).toHaveLength(1);
  });

  it("remembers that the event was sent, also over several runs", () => {
    open().markCreatedEventSent();
    expect(open().createdEventSent).toBe(true);
    expect(open().createdEventSent).toBe(true);
  });

  it.each<[string, Partial<CreateKeyRequest>, boolean]>([
    ["the same region", { region: "eu-west-3", isRegionChosen: true }, true],
    ["another region", { region: "us-west-1", isRegionChosen: true }, false],
    ["the default lifetime by name", { ttlMs: 72 * HOUR_MS }, true],
    ["another lifetime", { ttlMs: HOUR_MS }, false],
  ])("with %s", (_, request, isSame) => {
    const first = open({ region: "eu-west-3" });
    const second = open(request);
    expect(second.source).toBe(isSame ? "saved" : "new");
    expect(second.value === first.value).toBe(isSame);
    // The latest request is the one to find next.
    expect(readRecord().key).toBe(second.value);
  });

  it.each<[string, (record: any) => void]>([
    ["older than an hour", (record) => (record.createdAt -= HOUR_MS + 1000)],
    ["from the future", (record) => (record.createdAt += HOUR_MS)],
    ["without a valid key", (record) => (record.key = "guess-me")],
    ["with a missing field", (record) => delete record.run],
  ])("is replaced when it is %s", (_, change) => {
    const first = open();
    editRecord(change);
    const second = open();
    expect(second).toMatchObject({ source: "new", isKept: true });
    expect(second.value).not.toBe(first.value);
    expect(fs.readdirSync(folder)).toHaveLength(1);
  });

  it.each(["", "{", "null"])("is replaced when the file is broken (%j)", (text) => {
    open();
    fs.writeFileSync(recordFile(), text);
    expect(open()).toMatchObject({ source: "new", isKept: true });
    expect(readRecord().key).toMatch(UUID_V4);
  });

  it("is replaced when the file is too long for a record", () => {
    const first = open();
    fs.appendFileSync(recordFile(), " ".repeat(5000));
    expect(open()).toMatchObject({ source: "new", isKept: true });
    expect(readRecord().key).not.toBe(first.value);
  });

  it.runIf(isPosix)("is replaced when others could read it", () => {
    const first = open();
    fs.chmodSync(recordFile(), 0o644);
    expect(open().value).not.toBe(first.value);
    expect(fs.statSync(recordFile()).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["set back", -5000],
    ["set to more than an hour later", HOUR_MS + 5000],
  ])("is still found by its own run when the clock is %s", (_, change) => {
    const key = open();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + change);
    expect(key.markCreatedEventSent()).toBe(true);
    key.markEnded();
    expect(readRecord()).toMatchObject({ createdEventSent: true, run: { hasEnded: true } });
    key.forget();
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it("does not change the record of a later run", () => {
    const first = open();
    const second = open({ ttlMs: HOUR_MS });
    first.markCreatedEventSent();
    first.forget();
    expect(readRecord()).toMatchObject({ key: second.value, createdEventSent: false });
  });

  /** Fail to write to files, or only to new ones, as on a full disk. */
  const failWrites = (which: "all" | "new") => {
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      if (which === "new" && (options as { flag?: string }).flag === "r+") {
        return write(file, data, options);
      }
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    });
  };

  it("needs no more space on the disk than its first record", () => {
    const first = open();
    const { size } = fs.statSync(recordFile());
    failWrites("new");
    expect(first.markCreatedEventSent()).toBe(true);
    first.markEnded();
    const second = open();
    expect(second).toMatchObject({ value: first.value, isKept: true, createdEventSent: true });
    expect(readRecord().run.hasEnded).toBe(false);
    expect(fs.statSync(recordFile()).size).toBe(size);
  });

  it("is used once more when the record can't be written, and is then not kept", () => {
    const first = open();
    failWrites("all");
    expect(first.markCreatedEventSent()).toBe(false);
    expect(open()).toMatchObject({ value: first.value, source: "saved", isKept: false });
    // Otherwise a run at the same time would take it as well.
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it("goes to one of two runs that want it at the same moment", () => {
    const first = open();
    const rename = fs.renameSync;
    let other: ReturnType<typeof open> | undefined;
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      // Another run takes the record between this run's check and its own take.
      other = open();
      editRecord((record) => (record.run.pid = process.ppid));
      rename(from, to);
    });
    const second = open();
    expect(other).toMatchObject({ value: first.value, source: "saved" });
    expect(second).toMatchObject({ source: "new", isKept: false });
    expect(second.value).not.toBe(first.value);
    expect(readRecord().key).toBe(first.value);
    expect(fs.readdirSync(folder)).toHaveLength(1);
  });

  it("stays when another run that started at the same moment can't keep its own", () => {
    const other = "5b0c4a3e-93f1-4d6e-8a57-2f6f0c1f7a11";
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce((file, data) => {
      // The other run replaces the record before this run reads it back.
      write(file, JSON.stringify({ ...JSON.parse(String(data)), key: other }), { mode: 0o600 });
    });
    expect(open()).toMatchObject({ source: "new", isKept: false });
    expect(readRecord().key).toBe(other);
  });

  it("is deleted after an hour, also when its folder is never used again", () => {
    open({}, "https://other.example.test");
    const old = recordFile();
    // The name while a run takes the record over, and the run was killed then.
    const taken = `${old}.5b0c4a3e-93f1-4d6e-8a57-2f6f0c1f7a11`;
    const notes = path.join(folder, "notes.txt");
    fs.copyFileSync(old, taken);
    fs.writeFileSync(notes, "not a record");
    const time = (Date.now() - HOUR_MS - 1000) / 1000;
    for (const file of [old, taken, notes]) fs.utimesSync(file, time, time);
    open();
    expect([old, taken, notes].map((file) => fs.existsSync(file))).toEqual([false, false, true]);
  });
});

describe("the run that left a key", () => {
  /** Make the record look like it is used by another process. */
  const usedBy = (run: Record<string, unknown>) =>
    editRecord((record) => {
      record.run = { ...record.run, ...run };
      if (!("processStart" in run)) delete record.run.processStart;
    });
  const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;
  /** Field 22 of the process's stat file. */
  const startOf = (pid: number) =>
    fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]!;

  const expectLeftAlone = (first: string) => {
    const before = fs.readFileSync(recordFile(), "utf8");
    const second = open();
    expect(second).toMatchObject({ source: "new", isKept: false });
    expect(second.value).not.toBe(first);
    second.markCreatedEventSent();
    second.forget();
    expect(fs.readFileSync(recordFile(), "utf8")).toBe(before);
  };

  it("keeps it while it is running", () => {
    const { value } = open();
    usedBy({ pid: process.ppid });
    expectLeftAlone(value);
  });

  it.runIf(isLinux)("keeps it for as long as the same process runs", () => {
    const { value } = open();
    usedBy({ pid: process.ppid, processStart: startOf(process.ppid), takenAt: minutesAgo(30) });
    expectLeftAlone(value);
  });

  it.runIf(isLinux)("has ended when a later process has its id", () => {
    const { value } = open();
    usedBy({ pid: process.ppid, processStart: "1" });
    expect(open()).toMatchObject({ value, source: "saved" });
  });

  it("has ended after 10 minutes when only its id is known", () => {
    const { value } = open();
    usedBy({ pid: process.ppid, takenAt: minutesAgo(11) });
    expect(open()).toMatchObject({ value, source: "saved" });
  });

  it("may still run on another machine for 10 minutes", () => {
    const { value } = open();
    usedBy({ pid: 999_999_999, place: "another machine" });
    expectLeftAlone(value);
    usedBy({ pid: 999_999_999, place: "another machine", takenAt: minutesAgo(11) });
    expect(open()).toMatchObject({ value, source: "saved" });
  });

  it("has ended wherever it was when it said so", () => {
    const first = open();
    usedBy({ pid: 999_999_999, place: "another machine" });
    first.markEnded();
    expect(open()).toMatchObject({ value: first.value, source: "saved" });
    // The record now belongs to the later run, which is going.
    expect(readRecord().run.hasEnded).toBe(false);
  });

  it.runIf(isLinux)("has ended when it was killed and its parent has not noticed", async () => {
    const { value } = open();
    // `exec` turns the shell into a parent that never asks for its child's end.
    // The child has to outlive the shell, which would ask.
    const parent = spawn("sh", ["-c", "sleep 0.5 & echo $!; exec sleep 20"]);
    try {
      const pid = Number(
        await new Promise<string>((resolve) => parent.stdout.once("data", (data) => resolve(String(data))))
      );
      await vi.waitFor(
        () => expect(fs.readFileSync(`/proc/${pid}/stat`, "utf8")).toContain(") Z "),
        { timeout: 10_000 }
      );
      usedBy({ pid, processStart: startOf(pid) });
      expect(open()).toMatchObject({ value, source: "saved" });
    } finally {
      parent.kill("SIGKILL");
    }
  }, 15_000);
});

describe("a cache folder that can't be used", () => {
  const expectNotKept = () => {
    const key = open();
    expect(key).toMatchObject({ source: "new", isKept: false });
    expect(key.value).toMatch(UUID_V4);
    key.markCreatedEventSent();
    key.forget();
  };

  it("is unknown", () => {
    const request = { region: "us-east-1", isRegionChosen: false };
    expect(openCreateKey(undefined, SERVICE, request)).toMatchObject({ isKept: false });
  });

  it("has a file in its place", () => {
    fs.writeFileSync(path.join(root, "cache"), "");
    expectNotKept();
  });

  it.runIf(isPosix)("is a link", () => {
    const target = path.join(root, "target");
    fs.mkdirSync(target);
    fs.mkdirSync(path.dirname(folder));
    fs.symlinkSync(target, folder);
    expectNotKept();
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it.runIf(isPosix)("has a link in place of the record", () => {
    open();
    const file = recordFile();
    const target = path.join(root, "target.json");
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
    const before = fs.readFileSync(target, "utf8");
    expectNotKept();
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(before);
  });

  it.runIf(isPosix)("has a record that belongs to someone else", () => {
    open();
    const file = recordFile();
    const before = fs.readFileSync(file, "utf8");
    const lstat = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation(((target: string) => {
      const stat = lstat(target);
      if (target === file) stat.uid++;
      return stat;
    }) as typeof fs.lstatSync);
    expectNotKept();
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  // As on some mounted disks, whatever the mode and the owner of a file are.
  it.runIf(isPosix).each<[string, (stat: fs.Stats) => void]>([
    ["shows every file as open to others", (stat) => (stat.mode |= 0o077)],
    ["shows every file as someone else's", (stat) => stat.uid++],
  ])("%s", (_, change) => {
    const lstat = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation(((target: string) => {
      const stat = lstat(target);
      if (stat.isFile()) change(stat);
      return stat;
    }) as typeof fs.lstatSync);
    expectNotKept();
    expect(fs.readdirSync(folder)).toEqual([]);
    vi.spyOn(fs, "rmSync").mockImplementation(() => {
      throw new Error("read-only");
    });
    expectNotKept();
  });

  it.runIf(isPosix)("belongs to someone else", () => {
    open();
    const before = fs.readFileSync(recordFile(), "utf8");
    const uid = process.getuid!();
    vi.spyOn(process, "getuid" as never).mockReturnValue((uid + 1) as never);
    expectNotKept();
    expect(fs.readFileSync(recordFile(), "utf8")).toBe(before);
  });
});
