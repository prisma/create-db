/** A create request is repeated at most this many times. */
const MAX_REPEATS = 2;
/**
 * How long one request with a key may take. The service gives up on its own
 * upstream call after 55 seconds, so it has answered by then.
 */
const REQUEST_TIMEOUT_MS = 60_000;
/** The wait before a repeat when the service names none, and the longest one it can ask for. */
const DEFAULT_REPEAT_DELAY_MS = 1_000;
const MAX_REPEAT_DELAY_MS = 60_000;

/** Error codes of failures after the request may have reached the service. */
const LOST_ANSWER_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** The service answered every time that the result of the create is not known yet. */
class UnknownResultError extends Error {
  override name = "UnknownResultError";
}

/**
 * Whether a failed create request may still have reached the service. Then a database
 * may exist that this machine knows nothing about.
 */
export function isLostAnswer(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  if (cause.name === "TimeoutError" || cause instanceof UnknownResultError) return true;
  const code = (cause as { cause?: { code?: unknown } }).cause?.code;
  return typeof code === "string" && LOST_ANSWER_CODES.has(code);
}

/** How long to wait before the request is repeated, or undefined when its answer is final. */
async function repeatDelay(response: Response): Promise<number | undefined> {
  const { status } = response;
  let repeat = status === 502 || status === 503 || status === 504;
  if (status === 409) {
    const body = (await response.clone().json().catch(() => null)) as { error?: unknown } | null;
    repeat = body?.error === "create_in_progress";
  }
  if (!repeat) return undefined;
  const seconds = Number(response.headers.get("retry-after") ?? NaN);
  return seconds > 0
    ? Math.min(seconds * 1000, MAX_REPEAT_DELAY_MS)
    : DEFAULT_REPEAT_DELAY_MS;
}

export interface CreateRequestOptions {
  /**
   * Sent as `Idempotency-Key`. The service then makes one database for all
   * requests with this key, so the request can be repeated. Only for a
   * service that says it knows such keys: any other would make a database for
   * each request. The key is a password for the database: never print, log or
   * store it.
   */
  key?: string;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Send the create request. With a key, it is repeated when its answer is lost
 * or says that the result is not known yet, and it throws when that is still
 * so at the end. Without one it is sent once.
 * @param url - The create endpoint
 * @param body - The JSON body
 * @returns The answer, and how often the request was repeated
 */
export async function sendCreateRequest(
  url: string,
  body: string,
  { key, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: CreateRequestOptions = {}
): Promise<{ response: Response; repeats: number }> {
  const request = { method: "POST", headers: { "Content-Type": "application/json" }, body };
  if (!key) return { response: await fetch(url, request), repeats: 0 };

  for (let repeats = 0; ; repeats++) {
    const last = repeats === MAX_REPEATS;
    let delay = DEFAULT_REPEAT_DELAY_MS;
    try {
      const answer = await fetch(url, {
        ...request,
        headers: { ...request.headers, "Idempotency-Key": key },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      // Read here: an answer that breaks off halfway is lost as well.
      const response = new Response((await answer.text()) || null, {
        status: answer.status,
        headers: answer.headers,
      });
      const wait = await repeatDelay(response);
      if (wait === undefined) return { response, repeats };
      if (last) throw new UnknownResultError(`HTTP ${response.status}`);
      delay = wait;
    } catch (error) {
      if (last || !isLostAnswer(error)) throw error;
    }
    await sleep(delay);
  }
}
