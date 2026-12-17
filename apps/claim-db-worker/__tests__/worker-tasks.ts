import { vi } from "vitest";

const tasks = vi.hoisted(() => new Set<Promise<unknown>>());
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({
    ctx: { waitUntil: (task: Promise<unknown>) => tasks.add(task) },
  }),
}));

/** Test the response independently of delivery. Only drain the simulated
 * Worker when assertions need the full sequence of serialized events. */
export async function drainWorkerTasks() {
  const pending = [...tasks];
  tasks.clear();
  await Promise.all(pending);
  return pending.length;
}
