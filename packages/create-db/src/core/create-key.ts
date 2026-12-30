import { createHash, randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { z } from "zod";
import { MAX_TTL_MS, MIN_TTL_MS } from "../utils/ttl.js";

/**
 * The key of a create request, kept until the command has succeeded. The
 * service makes one database per key, so a command that was killed or failed
 * can be run again: it finds the key and gets the same database.
 *
 * There is one record per project folder and create service, in the user's
 * cache folder. The key is a password for the database. It is never printed,
 * logged or sent anywhere but in the `Idempotency-Key` header.
 *
 * Nothing here may fail or change a create: when a record can't be read or
 * written, the create goes on with a key that is not kept.
 */

/** A record is used for this long after the first run. */
const MAX_AGE_MS = 60 * 60 * 1000;
/**
 * No run takes longer than this after it took the record: about 2 minutes for
 * the create request, twice when the first key is used up, and at most 5 for
 * the wait. Used when nothing better says whether a run has ended, as for one
 * that was killed on another machine.
 */
const MAX_RUN_MS = 10 * 60 * 1000;

/** Every record has this length, so it can be changed in place on a full disk. */
const RECORD_LENGTH = 1024;

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** A record, or `<record>.<random id>`: what a run leaves that was killed in {@link takeRecord}. */
const RECORD_NAME_PATTERN = /^[0-9a-f]{64}\.json/;

export function isUuidV4(value: string): boolean {
  return UUID_V4_PATTERN.test(value);
}

const RecordSchema = z.object({
  key: z.string().regex(UUID_V4_PATTERN),
  region: z.string().regex(/^[a-z\d-]{1,64}$/),
  /** Absent for the default lifetime. */
  ttlMs: z.number().int().min(MIN_TTL_MS).max(MAX_TTL_MS).optional(),
  /** When the key was made, in epoch milliseconds. */
  createdAt: z.number(),
  /** `create_db:database_created` was sent for the database of this key. */
  createdEventSent: z.boolean(),
  /** The run that uses the record, or used it last. */
  run: z.object({
    pid: z.number().int().positive(),
    place: z.string(),
    processStart: z.string().optional(),
    takenAt: z.number(),
    /** The run said that it ended. One that was killed could not. */
    hasEnded: z.boolean(),
  }),
});

type KeyRecord = z.infer<typeof RecordSchema>;
type Run = KeyRecord["run"];

/** The key of this run's create request, and what is known about it. */
export interface CreateKey {
  readonly value: string;
  /** Made by this run, left by an earlier one, or given by the user. */
  readonly source: "new" | "saved" | "explicit";
  /** Another run in this folder will find the key. */
  readonly isKept: boolean;
  /** What a database with this key is created with. */
  readonly region: string;
  readonly ttlMs?: number;
  /** An earlier run sent `create_db:database_created` for this key. */
  readonly createdEventSent: boolean;
  /**
   * Remember that the event was sent.
   * @returns False when a later run would find the key and not know about the event
   */
  markCreatedEventSent(): boolean;
  /** Leave the key to the next run, wherever that one is. Call when the process ends. */
  markEnded(): void;
  /** Delete the record, so the next run makes a new database. */
  forget(): void;
}

export interface CreateKeyRequest {
  /** The region to use when no saved one applies. */
  region: string;
  /** The user chose the region, so a record with another one is not used. */
  isRegionChosen: boolean;
  /** The lifetime the user chose, if any. */
  ttlMs?: number;
}

const keyWithoutRecord = (
  value: string,
  source: "new" | "explicit",
  { region, ttlMs }: CreateKeyRequest
): CreateKey => ({
  value,
  source,
  isKept: false,
  region,
  ttlMs,
  createdEventSent: false,
  markCreatedEventSent: () => true,
  markEnded() {},
  forget() {},
});

/** The key the user gave. Nothing is written for it. */
export function explicitCreateKey(value: string, request: CreateKeyRequest): CreateKey {
  return keyWithoutRecord(value.toLowerCase(), "explicit", request);
}

/**
 * The folder for the records, or undefined when this user has none.
 * @param env - Must not include the project's `.env` file, which may come from someone else
 */
export function cacheFolder(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const fromEnv = (value: string | undefined) =>
    value && path.isAbsolute(value) ? value : undefined;
  try {
    const root =
      platform === "win32"
        ? (fromEnv(env.LOCALAPPDATA) ?? path.join(os.homedir(), "AppData", "Local"))
        : platform === "darwin"
          ? path.join(os.homedir(), "Library", "Caches")
          : (fromEnv(env.XDG_CACHE_HOME) ?? path.join(os.homedir(), ".cache"));
    return path.isAbsolute(root) ? path.join(root, "create-db") : undefined;
  } catch {
    return undefined;
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Whether a file or folder belongs to this user. Windows has no such number. */
function isOwn(stat: fs.Stats): boolean {
  return process.getuid === undefined || stat.uid === process.getuid();
}

/** Whether other users have any access. Windows keeps that elsewhere. */
function isOpenToOthers(stat: fs.Stats): boolean {
  return process.platform !== "win32" && (stat.mode & 0o077) !== 0;
}

/** Make the folder if needed. Throws when it is not a folder of this user alone. */
function prepareFolder(folder: string): void {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(folder);
  if (!stat.isDirectory() || !isOwn(stat)) throw new Error("Not a folder of this user");
  if (isOpenToOthers(stat)) fs.chmodSync(folder, 0o700);
}

/** Delete what earlier runs in any folder left behind and nobody can use any more. */
function deleteOldFiles(folder: string): void {
  for (const name of fs.readdirSync(folder)) {
    if (!RECORD_NAME_PATTERN.test(name)) continue;
    const file = path.join(folder, name);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && isOwn(stat) && Date.now() - stat.mtimeMs > MAX_AGE_MS) fs.rmSync(file);
    } catch {
      // Another run deleted it, or it can't be deleted.
    }
  }
}

/**
 * The text of a record, or undefined when there is none. Throws for a link and
 * for a file of someone else. The text is empty, so not a record, when other
 * users could read the file.
 */
function readFile(file: string): string | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !isOwn(stat)) throw new Error("Not a file of this user");
    return isOpenToOthers(stat) || stat.size > 4096 ? "" : fs.readFileSync(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** The record in a text, of any age, or undefined when it is broken. */
function parseRecord(text: string): KeyRecord | undefined {
  try {
    return RecordSchema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** The same, but undefined when it is too old for another run, or from the future. */
function parseUsableRecord(text: string): KeyRecord | undefined {
  const record = parseRecord(text);
  const age = record ? Date.now() - record.createdAt : NaN;
  return age >= 0 && age <= MAX_AGE_MS ? record : undefined;
}

/** The text of a record: JSON, filled up with spaces. */
const recordText = (record: KeyRecord) => JSON.stringify(record).padEnd(RECORD_LENGTH);

/**
 * Fails when the file exists, and when the next run could not use it: some file
 * systems show every file as open to others, or as one of another user.
 */
function writeNewFile(file: string, record: KeyRecord): void {
  const text = recordText(record);
  fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
  let found: string | undefined;
  try {
    found = readFile(file);
  } catch {
    // It looks like a file of another user.
  }
  if (found === text) return;
  // The record of another run that started at the same moment stays.
  if (!found || !parseRecord(found)) fs.rmSync(file, { force: true });
  throw new Error("Can't be read back");
}

/**
 * Change a record in place, which needs no space on the disk. A run that reads
 * half a change sees a broken record, and sees that it changed when it takes it.
 */
function overwriteFile(file: string, record: KeyRecord): void {
  fs.writeFileSync(file, recordText(record), { flag: "r+" });
}

/**
 * Where process ids mean the same: this machine since its last start and, on
 * Linux, this container. A hash, which has the same length everywhere.
 */
function currentPlace(): string {
  const read = (get: () => string) => {
    try {
      return get().trim();
    } catch {
      return "";
    }
  };
  const isLinux = process.platform === "linux";
  const place = [
    read(() => os.hostname()),
    isLinux ? read(() => fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8")) : "",
    isLinux ? read(() => fs.readlinkSync("/proc/self/ns/pid")) : "",
  ].join(" ");
  return createHash("sha256").update(place).digest("hex");
}

/**
 * When a process started, in the system's own unit: it tells a process from a
 * later one with the same id. Undefined where the system does not say, "ended"
 * for a process that was killed and not yet cleaned up by its parent.
 */
function processStart(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The name in brackets can contain spaces and brackets.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" || fields[0] === "X" ? "ended" : fields[19];
  } catch {
    return undefined;
  }
}

function currentRun(): Run {
  const start = processStart(process.pid);
  return {
    pid: process.pid,
    place: currentPlace(),
    ...(start === undefined ? {} : { processStart: start }),
    takenAt: Date.now(),
    hasEnded: false,
  };
}

/** Whether a run is still going, or may be: then its key is left alone. */
function isRunning(run: Run): boolean {
  if (run.hasEnded) return false;
  const mayStillRun = Date.now() - run.takenAt < MAX_RUN_MS;
  // Another machine or container that shares the folder: nobody can look there.
  if (run.place !== currentPlace()) return mayStillRun;
  // This process has not taken a record yet, so its id was used before.
  if (run.pid === process.pid) return false;
  try {
    process.kill(run.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  const start = processStart(run.pid);
  return start === undefined || run.processStart === undefined
    ? mayStillRun
    : start === run.processStart;
}

/** Whether the request can use the database of a record: the service refuses other values. */
function isSameRequest(record: KeyRecord, { region, isRegionChosen, ttlMs }: CreateKeyRequest) {
  return (
    (!isRegionChosen || region === record.region) &&
    (ttlMs === undefined || ttlMs === (record.ttlMs ?? MAX_TTL_MS))
  );
}

function newRecord({ region, ttlMs }: CreateKeyRequest): KeyRecord {
  return {
    key: randomUUID(),
    region,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    createdAt: Date.now(),
    createdEventSent: false,
    run: currentRun(),
  };
}

function keyOfRecord(file: string, record: KeyRecord, source: "new" | "saved"): CreateKey {
  /**
   * Do something with the record, unless it is gone or another run replaced it.
   * Returns false when that failed. The database exists either way.
   */
  const change = (action: (current: KeyRecord) => void): boolean => {
    try {
      const text = readFile(file);
      // Of any age: the clock can have been set since the run started.
      const current = text ? parseRecord(text) : undefined;
      if (current?.key === record.key) action(current);
      return true;
    } catch {
      return false;
    }
  };
  return {
    value: record.key,
    source,
    isKept: true,
    region: record.region,
    ttlMs: record.ttlMs,
    createdEventSent: record.createdEventSent,
    markCreatedEventSent: () =>
      change((current) => overwriteFile(file, { ...current, createdEventSent: true })),
    markEnded: () =>
      void change((current) =>
        overwriteFile(file, { ...current, run: { ...current.run, hasEnded: true } })
      ),
    forget: () => void change(() => fs.rmSync(file)),
  };
}

/**
 * Take over the record of a run that has ended, or replace it when it can't be
 * used. Of several runs that try, only one can rename the file.
 * @param text - What the file had when it was checked
 * @returns The key, or undefined when another run was faster
 */
function takeRecord(file: string, text: string, request: CreateKeyRequest): CreateKey | undefined {
  const taken = `${file}.${randomUUID()}`;
  fs.renameSync(file, taken);
  if (readFile(taken) !== text) {
    fs.renameSync(taken, file);
    return undefined;
  }
  const found = parseUsableRecord(text);
  if (found === undefined || !isSameRequest(found, request)) {
    fs.rmSync(taken);
    const record = newRecord(request);
    writeNewFile(file, record);
    return keyOfRecord(file, record, "new");
  }
  const record = { ...found, run: currentRun() };
  const key = keyOfRecord(file, record, "saved");
  try {
    overwriteFile(taken, record);
  } catch {
    // The key is still good. But a record that does not say who uses it could
    // be taken by another run as well, so there is none from here on.
    fs.rmSync(taken);
    return { ...key, isKept: false };
  }
  fs.renameSync(taken, file);
  return key;
}

/**
 * The key for a create request in the current folder: the one an earlier run
 * left there, or a new one, saved before the request is sent. When the earlier
 * run is still going, or nothing can be saved, a new key that is not kept.
 * @param folder - See {@link cacheFolder}
 * @param serviceUrl - The create service. Another one does not know the key.
 */
export function openCreateKey(
  folder: string | undefined,
  serviceUrl: string,
  request: CreateKeyRequest
): CreateKey {
  const notKept = () => keyWithoutRecord(randomUUID(), "new", request);
  if (folder === undefined) return notKept();
  try {
    prepareFolder(folder);
    deleteOldFiles(folder);
    const project = fs.realpathSync(process.cwd());
    const name = createHash("sha256").update(`${project}\n${serviceUrl}`).digest("hex");
    const file = path.join(folder, `${name}.json`);

    const text = readFile(file);
    if (text === undefined) {
      const record = newRecord(request);
      writeNewFile(file, record);
      return keyOfRecord(file, record, "new");
    }
    const found = parseUsableRecord(text);
    if (found && isRunning(found.run)) return notKept();
    return takeRecord(file, text, request) ?? notKept();
  } catch {
    return notKept();
  }
}
