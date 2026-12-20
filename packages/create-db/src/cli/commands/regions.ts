import { log } from "@clack/prompts";
import pc from "picocolors";

import type { RegionsFlagsInput } from "../flags.js";
import { fetchRegions } from "../../core/services.js";
import { isPlainOutput } from "../../utils/agent-env.js";
import { flushOutput, printJson, terminalOptions } from "../output.js";

export async function handleRegions(input: RegionsFlagsInput): Promise<void> {
  const regions = await fetchRegions();

  if (input.json) {
    printJson(regions);
    return flushOutput();
  }

  if (isPlainOutput()) {
    console.log("Available Prisma Postgres regions:");
    for (const r of regions) console.log(`  ${r.id} - ${r.name || r.id}`);
    return flushOutput();
  }

  const opts = terminalOptions();
  log.message("", opts);
  log.info(pc.bold(pc.cyan("Available Prisma Postgres regions:")), opts);
  log.message("", opts);
  for (const r of regions) {
    log.message(`  ${pc.green(r.id)} - ${r.name || r.id}`, opts);
  }
  log.message("", opts);
}
