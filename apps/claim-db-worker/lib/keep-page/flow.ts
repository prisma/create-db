import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { NextRequest } from "next/server";
import { getBaseUrl } from "@/lib/response-utils";
import { getClientIP } from "@/lib/server/ratelimit";
import { checkStatusLimit } from "@/lib/server/status-limit";
import {
  type KeepState,
  type KeepView,
  type Notice,
  parseNotice,
  renderKeepPage,
  renderRefusal,
} from "./page";

/** The create-db worker, as this page calls it through its service binding. */
type CreateDbWorker = {
  readKeepLink(token: string): Promise<KeepView>;
  confirmKeepLink(token: string): Promise<KeepState>;
  declineKeepLink(token: string): Promise<KeepState>;
};

/**
 * Asks the create-db worker something. Undefined without an answer: no
 * binding, a create-db worker that does not have the method yet, or a failed
 * call. It waits as long as it takes: making an account and moving a database
 * there can take most of a minute.
 */
async function askCreateDbWorker<T>(
  ask: (worker: CreateDbWorker) => Promise<T>
): Promise<T | undefined> {
  try {
    const { env } = getCloudflareContext();
    const worker = (env as { CREATE_DB_WORKER?: CreateDbWorker })
      .CREATE_DB_WORKER;
    if (worker) return await ask(worker);
  } catch {
    // The line below is all there is to log: the error could quote the link.
  }
  console.error("The create-db worker did not answer the keep page");
  return undefined;
}

/**
 * One key per caller. A home network has a whole /64 of IPv6 addresses, so all
 * of those count as one caller.
 */
function callerKey(request: NextRequest): string {
  const address = getClientIP(request)
    .toLowerCase()
    .replace(/^::ffff:(?=\d+\.)/, "");
  if (!address.includes(":")) return `keep:${address}`;

  const [head = [], tail = []] = address
    .split("::")
    .map((part) => part.split(":").filter(Boolean));
  const missing = Math.max(0, 8 - head.length - tail.length);
  const network = [...head, ...Array<string>(missing).fill("0"), ...tail]
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""));
  return `keep:${network.join(":")}::/64`;
}

/** The answer for a caller who has to wait, or undefined. */
async function refuse(request: NextRequest): Promise<Response | undefined> {
  const limit = await checkStatusLimit(
    callerKey(request),
    "KEEP_PAGE_RATE_LIMITER"
  );
  if (limit === "allowed") return undefined;
  return renderRefusal(limit === "denied" ? 429 : 503);
}

/**
 * Only a form on the page itself. Every browser sends `Origin` with a POST,
 * so a request without one is refused too.
 */
function isSameOrigin(request: NextRequest): boolean {
  const site = request.headers.get("sec-fetch-site");
  return (
    request.headers.get("origin") === getBaseUrl(request) &&
    (!site || site === "same-origin")
  );
}

/** What the page says about a click, where reading the link again doesn't. */
function noticeAfter(
  action: "keep" | "decline",
  state: KeepState
): Notice | undefined {
  if (action === "decline" && state === "try_again") return "decline_again";
  if (action === "decline" && state === "kept") return "already_kept";
  return parseNotice(state);
}

/** After a click: always a GET of the page, so a reload repeats nothing. */
function backToPage(request: NextRequest, notice?: Notice): Response {
  const url = new URL(request.url);
  url.search = notice ? `?notice=${notice}` : "";
  return new Response(null, {
    status: 303,
    headers: {
      Location: url.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "strict-origin",
    },
  });
}

/** Shows the page. Decides nothing, because some mail systems open every link. */
export async function showKeepPage(
  request: NextRequest,
  token: string
): Promise<Response> {
  const refusal = await refuse(request);
  if (refusal) return refusal;

  const view = await askCreateDbWorker((worker) => worker.readKeepLink(token));
  return renderKeepPage(
    view ?? { state: "try_again" },
    parseNotice(new URL(request.url).searchParams.get("notice"))
  );
}

/** A click on "Keep it" or "This wasn't me". */
export async function answerKeepPage(
  request: NextRequest,
  token: string
): Promise<Response> {
  if (!isSameOrigin(request)) {
    return new Response("Forbidden", { status: 403 });
  }
  const refusal = await refuse(request);
  if (refusal) return refusal;

  const form = await request.formData().catch(() => undefined);
  const action = form?.get("action");
  if (action !== "keep" && action !== "decline") {
    return backToPage(request);
  }
  const state = await askCreateDbWorker((worker) =>
    action === "keep"
      ? worker.confirmKeepLink(token)
      : worker.declineKeepLink(token)
  );
  return backToPage(request, noticeAfter(action, state ?? "try_again"));
}
