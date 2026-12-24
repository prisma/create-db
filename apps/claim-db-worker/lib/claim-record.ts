import { getCloudflareContext } from "@opennextjs/cloudflare";

/** The create-db worker, as this worker calls it through its service binding. */
type CreateDbWorker = { recordClaim(projectID: string): Promise<void> };

/**
 * Tells the create-db worker that a project was claimed, so its claim link
 * and `create-db status` can say so. Call it only for a project that is in a
 * user's account now. Runs after the response and never throws: a failure
 * costs the exact answer later, not the claim.
 */
export function recordClaim(projectID: string): void {
  try {
    const { env, ctx } = getCloudflareContext();
    const createDbWorker = (env as { CREATE_DB_WORKER?: CreateDbWorker } | undefined)
      ?.CREATE_DB_WORKER;
    if (!createDbWorker) {
      return;
    }
    ctx.waitUntil(
      createDbWorker
        .recordClaim(projectID)
        .catch(() => console.error("Failed to record the claim"))
    );
  } catch {
    console.error("Failed to record the claim");
  }
}
