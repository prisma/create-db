import { getCloudflareContext } from "@opennextjs/cloudflare";
import { parseDeletionDate } from "@/lib/deletion-time";

/** The create-db worker, as this worker calls it through its service binding. */
type CreateDbWorker = {
  getClaimLinkEnd(projectID: string): Promise<string | null>;
};

// The longest a claim waits for this, both tries together.
const CHECK_TIMEOUT_MS = 5000;

// What a call says when there is nothing to ask: the create-db worker is older
// than this check, or local development runs without one. Every link is open
// then. So once a deletion time has moved, never go back to such a create-db
// worker: links that have ended would work again.
const NOTHING_TO_CHECK =
  /does not implement the method|Make sure it is running locally/;

/**
 * Whether the public claim link of a database still works. A database that
 * somebody asked to keep by email lives longer than it was created for, but
 * its claim link does not. `unknown` when the create-db worker gives no clear
 * answer: a claim must not go on then. Never throws.
 */
export async function checkClaimLink(
  projectID: string
): Promise<"open" | "ended" | "unknown"> {
  const createDbWorker = findCreateDbWorker();
  if (!createDbWorker) {
    return "open";
  }
  const ask = () => askForEnd(createDbWorker, projectID);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"unknown">((resolve) => {
    timer = setTimeout(() => resolve("unknown"), CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ask().catch(ask), timeout]);
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

function findCreateDbWorker(): CreateDbWorker | undefined {
  try {
    const { env } = getCloudflareContext();
    return (env as { CREATE_DB_WORKER?: CreateDbWorker } | undefined)
      ?.CREATE_DB_WORKER;
  } catch {
    return undefined;
  }
}

async function askForEnd(
  createDbWorker: CreateDbWorker,
  projectID: string
): Promise<"open" | "ended"> {
  try {
    const endsAt = await createDbWorker.getClaimLinkEnd(projectID);
    if (endsAt === null) {
      return "open";
    }
    const time = parseDeletionDate(endsAt);
    if (time === undefined) {
      throw new Error("Not a time");
    }
    return time > Date.now() ? "open" : "ended";
  } catch (error) {
    if (NOTHING_TO_CHECK.test(String(error))) {
      return "open";
    }
    throw error;
  }
}
