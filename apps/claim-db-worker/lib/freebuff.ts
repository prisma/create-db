import { getCloudflareContext } from "@opennextjs/cloudflare";

/** The create-db worker, as this worker calls it through its service binding. */
type CreateDbWorker = {
  reportFreebuffClaim(projectID: string): Promise<string>;
  findFreebuffProject(clickId: string): Promise<string | null>;
};

/**
 * Resolves `/claim?bfcid=<click id>`, the link behind Freebuff's claim button,
 * to the claim page of the database that click created. The click id is left
 * out of the target, so it never reaches the rendered page or its analytics.
 *
 * Never throws: an expired link and a failed lookup each get their own message.
 */
export async function freebuffClaimTarget(clickId: string): Promise<string> {
  let projectID: string | null;
  try {
    const { env } = getCloudflareContext();
    const createDbWorker = (env as { CREATE_DB_WORKER?: CreateDbWorker })
      .CREATE_DB_WORKER;
    if (!createDbWorker) {
      throw new Error("Missing CREATE_DB_WORKER binding");
    }
    projectID = await createDbWorker.findFreebuffProject(clickId);
  } catch {
    // Without the error itself, which could quote the click id.
    console.error("Failed to look up the database of a Freebuff click");
    return `/error?${new URLSearchParams({
      title: "We couldn't open your database",
      message:
        "Please try the claim button again in a minute, or open the claim link that create-db printed.",
    })}`;
  }

  if (!projectID) {
    return `/error?${new URLSearchParams({
      title: "This claim link has expired",
      message:
        "Unclaimed databases are deleted 72 hours after creation. Run npx create-db to get a new one.",
    })}`;
  }

  // The tags the CLI's own claim link has for a Freebuff database, plus
  // `utm_content` to tell the button apart from that link.
  return `/claim?${new URLSearchParams({
    projectID,
    utm_source: "freebuff/agentic",
    utm_medium: "cli",
    utm_content: "claim_button",
  })}`;
}

/**
 * Tells the create-db worker that a project was claimed. That worker holds
 * the Freebuff click id of a database created from a Freebuff ad, and reports
 * the claim to Freebuff. A database without one is left alone.
 *
 * Runs after the response and never throws: an ad report must not fail or
 * slow down a claim.
 */
export function reportFreebuffClaim(projectID: string): void {
  try {
    const { env, ctx } = getCloudflareContext();
    const createDbWorker = (env as { CREATE_DB_WORKER?: CreateDbWorker })
      .CREATE_DB_WORKER;
    if (!createDbWorker) {
      return;
    }

    ctx.waitUntil(
      createDbWorker
        .reportFreebuffClaim(projectID)
        .catch(() => console.error("Failed to report the claim to Freebuff"))
    );
  } catch {
    console.error("Failed to report the claim to Freebuff");
  }
}
