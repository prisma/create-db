import { getCloudflareContext } from "@opennextjs/cloudflare";

/** The create-db worker, as this worker calls it through its service binding. */
type CreateDbWorker = {
  agentApi(
    call: {
      method: string;
      path: string;
      headers: Record<string, string>;
      body: string | null;
    },
    caller: { ip: string | null; latitude?: string; longitude?: string }
  ): Promise<Response | null>;
};

/** The create-db worker accepts no more than this either. */
const MAX_BODY_BYTES = 64 * 1024;

/** Only what an MCP or HTTP client needs there: no cookies, no addresses. */
const FORWARDED_HEADERS = [
  "accept",
  "content-type",
  "last-event-id",
  "origin",
  "user-agent",
];

function forwardedHeaders(request: Request): Record<string, string> {
  return Object.fromEntries(
    [...request.headers].filter(
      ([name]) => FORWARDED_HEADERS.includes(name) || name.startsWith("mcp-")
    )
  );
}

/** The body as text, or null when it is over the limit. Stops reading there. */
async function readBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Passes a request for the MCP server or the `/v1` HTTP API on to the
 * create-db worker, which owns both, and returns its answer. They live here
 * because this worker serves create-db.prisma.io. 404 while they are closed.
 *
 * Nothing of the request or the answer is logged: the answer has a password.
 */
export async function forwardToAgentApi(
  request: Request,
  path: string
): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  try {
    const { env, cf } = getCloudflareContext();
    const createDbWorker = (env as { CREATE_DB_WORKER?: CreateDbWorker })
      .CREATE_DB_WORKER;
    if (!createDbWorker) {
      throw new Error("Missing CREATE_DB_WORKER binding");
    }

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const body = hasBody ? await readBody(request) : "";
    if (body === null) {
      return new Response("Payload Too Large", { status: 413, headers });
    }

    const place = cf as { latitude?: string; longitude?: string } | undefined;
    const answer = await createDbWorker.agentApi(
      {
        method: request.method,
        path,
        headers: forwardedHeaders(request),
        body: body || null,
      },
      {
        // Cloudflare sets this header. The others can come from the caller.
        ip: request.headers.get("cf-connecting-ip"),
        latitude: place?.latitude,
        longitude: place?.longitude,
      }
    );
    if (!answer) {
      return new Response("Not Found", { status: 404, headers });
    }
    return new Response(answer.body, {
      status: answer.status,
      headers: answer.headers,
    });
  } catch {
    console.error("Failed to reach the agent API");
    return Response.json(
      {
        success: false,
        error: "service_unreachable",
        message: "The create-db service did not answer.",
        retryable: true,
        hint: "Wait a few seconds, then retry.",
      },
      { status: 503, headers }
    );
  }
}
