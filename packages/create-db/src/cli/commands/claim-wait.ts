import { randomUUID } from "crypto";

import { version } from "../../../package.json";
import {
  awaitApproval,
  openApproval,
  type ApprovalResult,
} from "../../core/claim-approval.js";
import { probeConnection } from "../../core/readiness.js";
import { flushAnalytics, getClaimWorkerUrl, sendAnalyticsEvent } from "../../core/services.js";
import { lookupProjectStatus, projectClaimUrl, readSavedDatabase } from "../../core/status.js";
import { agentClient, hasLocalBrowser } from "../../utils/agent-env.js";
import { readEnvFile } from "../../utils/env-utils.js";
import { createWaitInterrupt } from "../interrupt.js";
import { exitWhenFlushed, openUrlInBrowser, printJson } from "../output.js";

/**
 * What `claim --wait` reports. `use_claim_link`: the person can't be asked
 * from here, so the ordinary link takes over. `interrupted`: the command was
 * stopped or lost the service, and the person may still be deciding.
 */
type WaitStatus = ApprovalResult | "use_claim_link" | "interrupted";

const ENV_FILE = ".env";

function nextStep(status: WaitStatus, projectId: string, databaseAnswers?: boolean): string {
  switch (status) {
    case "kept":
      return databaseAnswers
        ? `Tell the user the database is saved in their Prisma account. The connection string in ${ENV_FILE} still works. Go on with the task.`
        : "Tell the user the database is saved in their Prisma account. Then run a query with the connection string the app already uses. If it doesn't answer, ask the user to copy the connection string from https://console.prisma.io.";
    case "cancelled":
      return "The user chose not to keep the database. Go on with the task and don't ask again.";
    case "expired":
      return "The user didn't decide in time, and the database is still temporary. Ask whether to try again. Don't run this again without a yes.";
    case "already_claimed":
      return "The database is already claimed. If the user claimed it, it is in their Prisma Console: https://console.prisma.io. Don't create another database unless they ask.";
    case "deleted":
      return "The database was deleted. Ask the user whether to create a new one.";
    case "gone":
      return "The database was claimed or deleted. Ask the user to look in their Prisma Console: https://console.prisma.io.";
    case "interrupted":
      return `The user may still be deciding in the browser. Check later with: npx create-db@latest status ${projectId} --json`;
    case "use_claim_link":
      return `Give the user claimUrl, to open in their browser. When they say it's done, check with: npx create-db@latest status ${projectId} --json`;
  }
}

/**
 * One query on the connection string the project already uses, to show that
 * it still works after the claim. Only for the env file `create-db --env`
 * wrote for this very database. The connection string is never printed.
 * @returns Whether it answered, or undefined when there was nothing to check
 */
async function checkSavedConnection(projectId: string): Promise<boolean | undefined> {
  const saved = readSavedDatabase(ENV_FILE);
  const connectionString = readEnvFile(ENV_FILE)?.DATABASE_URL;
  if (!saved.success || saved.projectId !== projectId || !connectionString) return undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const probe = await probeConnection(connectionString, { timeoutMs: 5_000 });
    if (probe.ok) return true;
    if (probe.reason === "unsupported") return undefined;
  }
  return false;
}

/**
 * `create-db claim <projectId> --wait`: opens a page where the person signs
 * in, sees the account, the workspace and the database, and decides. Waits
 * for the decision and prints it, so an agent can go on. The page and its
 * code go to stderr; stdout has the result alone. Exits with 0 for every
 * decision, because "no" is not a failure to retry.
 */
export async function handleClaimWait(projectId: string, json: boolean): Promise<void> {
  const claimWorkerUrl = getClaimWorkerUrl();
  const client = agentClient();

  const report = async (
    status: WaitStatus,
    { databaseAnswers, exitCode = 0 }: { databaseAnswers?: boolean; exitCode?: number } = {}
  ) => {
    const step = nextStep(status, projectId, databaseAnswers);
    const claimUrl =
      status === "use_claim_link" ? projectClaimUrl(claimWorkerUrl, projectId) : undefined;
    if (json) {
      printJson({
        success: true,
        projectId,
        status,
        ...(databaseAnswers === undefined ? {} : { databaseAnswers }),
        ...(claimUrl ? { claimUrl } : {}),
        nextStep: step,
      });
    } else {
      console.log(`Status: ${status}`);
      if (claimUrl) console.log(`Claim URL: ${claimUrl}`);
      console.log(step);
    }
    await flushAnalytics();
    return exitWhenFlushed(exitCode);
  };

  if (!hasLocalBrowser()) return report("use_claim_link");

  const request = await openApproval(claimWorkerUrl, projectId, client);
  if (!request.opened) return report(request.result ?? "use_claim_link");
  if (!openUrlInBrowser(request.approvalUrl).success) return report("use_claim_link");

  console.error(
    `Opened ${request.approvalUrl}\nThe page must show this code: ${request.code}\nWaiting until the user decides there, until ${request.expiresAt} at most.`
  );

  const interrupt = createWaitInterrupt();
  interrupt.listen();
  let result = await awaitApproval(claimWorkerUrl, request, { signal: interrupt.signal });
  interrupt.release();
  const exitCode = interrupt.exitCode();
  if (exitCode !== undefined) return report("interrupted", { exitCode });

  if (result === undefined || result === "expired") {
    // The person may have used the ordinary claim link instead.
    const lookup = await lookupProjectStatus(claimWorkerUrl, projectId);
    if (lookup.success && lookup.status.state === "claimed_or_deleted") {
      const { outcome } = lookup.status;
      result = outcome === "claimed" ? "already_claimed" : (outcome ?? "gone");
    } else if (result === undefined) {
      // No answer to go by. Unclaimed now can still change while they decide.
      return report("interrupted");
    }
  }
  if (result !== "kept") return report(result);

  const databaseAnswers = await checkSavedConnection(projectId);
  if (databaseAnswers !== undefined) {
    void sendAnalyticsEvent(
      "create_db:claim_connection_checked",
      {
        "project-id": projectId,
        "claim-route": "approval",
        "approval-client": client,
        "database-answers": databaseAnswers,
        "cli-version": version,
        platform: process.platform,
      },
      randomUUID()
    );
  }
  return report("kept", { databaseAnswers });
}
