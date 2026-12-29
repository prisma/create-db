/**
 * The end-of-task test, 50/50 by project: what the `finalStep` of
 * `--json` tells the agent to do when its task is done.
 *
 * - `link`: repeat the claim URL and the deletion time.
 * - `question`: ask whether to keep the database, and on a yes run
 *   `create-db claim --open`, which opens the claim page in the user's browser.
 *   The claim URL and deletion time are there too.
 */
export type AgentQuestionVariant = "link" | "question";

/**
 * The variant of a project, from its id alone, with or without the `proj_`
 * prefix. The salt keeps this split unrelated to the one of the claim page test,
 * which hashes the same id (`apps/claim-db-worker/lib/claim-page-variant.ts`).
 * @param projectId - The project id
 */
export function agentQuestionVariant(projectId: string): AgentQuestionVariant {
  // FNV-1a, then a mix so that every bit of the hash reaches the lowest one.
  let hash = 0x811c9dc5;
  for (const character of `agent-question:${projectId.replace(/^proj_/, "")}`) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 0x01000193);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash & 1 ? "question" : "link";
}
