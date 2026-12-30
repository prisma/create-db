/** A create request is repeated at most this many times. */
const MAX_REPEATS = 2;
/**
 * How long one request with a key may take. The service gives up on its own
 * upstream call after 55 seconds, so it has answered by then.
 */
const REQUEST_TIMEOUT_MS = 60_000;
/** The wait before a repeat when the service names none. */
const DEFAULT_REPEAT_DELAY_MS = 1_000;
/**
 * The longest wait before a repeat. The service asks for longer, up to 60
 * seconds, when it does not know the result of a create itself: a repeat can
 * then only make a new database, as running the command again does.
 */
const MAX_REPEAT_DELAY_MS = 10_000;
/** No repeat starts later than this after the first request, so the command ends within about 2 minutes. */
const REPEAT_WINDOW_MS = 60_000;

/** Error codes of failures after the request may have reached the service. */
const LOST_ANSWER_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** A database may have been made, and no repeat could find out. */
export class UnknownResultError extends Error {
  override name = "UnknownResultError";

  /** @param status - The status of the last answer, when there was one */
  constructor(
    readonly status?: number,
    options?: ErrorOptions
  ) {
    super(status ? `HTTP ${status}` : "No answer", options);
  }
}

/**
 * Whether a failed create request may still have reached the service. Then a database
 * may exist that this machine knows nothing about.
 */
export function isLostAnswer(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  if (cause.name === "TimeoutError" || cause instanceof UnknownResultError) return true;
  const inner = (cause as { cause?: { name?: unknown; code?: unknown } }).cause;
  // Something answered, but not with valid HTTP. Newer versions of Node.js give it no code.
  if (inner?.name === "HTTPParserError") return true;
  return typeof inner?.code === "string" && LOST_ANSWER_CODES.has(inner.code);
}

/**
 * Whether the status alone says that no database was made. A 408 does not say
 * that, and a 409 only with its text.
 */
const isRefusal = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 409;

/** The service's name for an error, such as `create_in_progress`. */
async function errorName(response: Response): Promise<unknown> {
  const body = (await response.clone().json().catch(() => null)) as { error?: unknown } | null;
  return body?.error;
}

/**
 * Whether an answer leaves open if a database was made. Any 5xx does: the
 * service's own upstream can fail after it made one.
 */
async function isUnclear(response: Response): Promise<boolean> {
  if (response.status !== 409) return response.status >= 500;
  return (await errorName(response)) === "create_in_progress";
}

/**
 * What the service says when a key it knows can never get its database again:
 * the database was claimed or deleted, the key has used its attempts to get a
 * connection string, or it belongs to another region or lifetime.
 */
const USED_UP_KEY_ERRORS = new Set<unknown>([
  "database_gone",
  "no_more_credentials",
  "idempotency_key_mismatch",
]);

/** Whether an answer says that its key is of no more use. See {@link USED_UP_KEY_ERRORS}. */
export async function isKeyUsedUp(response: Response): Promise<boolean> {
  return !response.ok && USED_UP_KEY_ERRORS.has(await errorName(response));
}

/** The wait that `Retry-After` asks for, or the default one. */
function repeatDelay(response: Response): number {
  const seconds = Number(response.headers.get("retry-after") ?? NaN);
  return seconds > 0 ? seconds * 1000 : DEFAULT_REPEAT_DELAY_MS;
}

export interface CreateRequestOptions {
  /**
   * Sent as `Idempotency-Key`. The service then makes one database for all
   * requests with this key, so the request can be repeated. Only for a
   * service that says it knows such keys: any other would make a database for
   * each request. The key is a password for the database: never print or log
   * it. Only create-key.ts stores it.
   */
  key?: string;
  /**
   * An earlier run may have used the key. An answer that it is used up is then
   * final, also after a lost one: every repeat would get it again.
   */
  isUsedKey?: boolean;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Send the create request. With a key, it is repeated when its answer is lost
 * or says that the result is not known, and it throws an
 * {@link UnknownResultError} when no repeat can find that out soon. Without a
 * key it is sent once.
 * @param url - The create endpoint
 * @param body - The JSON body
 * @returns The answer, and how often the request was repeated
 */
export async function sendCreateRequest(
  url: string,
  body: string,
  {
    key,
    isUsedKey = false,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: CreateRequestOptions = {}
): Promise<{ response: Response; repeats: number }> {
  const request = { method: "POST", headers: { "Content-Type": "application/json" }, body };
  if (!key) return { response: await fetch(url, request), repeats: 0 };

  const startedAt = performance.now();
  /** Set once a request may have made a database that no answer named. */
  let unknown = false;
  /** The status of the last answer, kept when a later one is lost. */
  let status: number | undefined;
  for (let repeats = 0; ; repeats++) {
    let delay = DEFAULT_REPEAT_DELAY_MS;
    let cause: unknown;
    try {
      const answer = await fetch(url, {
        ...request,
        headers: { ...request.headers, "Idempotency-Key": key },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = answer.status;
      // Read here: an answer that breaks off halfway is lost as well. The error
      // of that has no code in some versions of Node.js.
      const text = await answer.text().catch((error: unknown) => {
        // With a key that was used before, the text can say why it is refused.
        if (!isUsedKey && isRefusal(answer.status)) return "";
        throw new UnknownResultError(answer.status, { cause: error });
      });
      const response = new Response(text || null, {
        status: answer.status,
        headers: answer.headers,
      });
      const unclear = await isUnclear(response);
      if (!unclear && (response.ok || !unknown)) return { response, repeats };
      if (isUsedKey && (await isKeyUsedUp(response))) return { response, repeats };
      unknown = true;
      // A refusal, such as a rate limit, is about this request only. It does not
      // say what became of the first one, and another repeat won't either.
      delay = unclear ? repeatDelay(response) : Infinity;
    } catch (error) {
      if (isLostAnswer(error)) unknown = true;
      else if (!unknown) throw error;
      cause = error;
    }
    const repeatAt = performance.now() - startedAt + delay;
    if (repeats === MAX_REPEATS || delay > MAX_REPEAT_DELAY_MS || repeatAt > REPEAT_WINDOW_MS) {
      throw new UnknownResultError(status, { cause });
    }
    await sleep(delay);
    // A timer can fire late, for example after the machine was asleep.
    if (performance.now() - startedAt > REPEAT_WINDOW_MS) {
      throw new UnknownResultError(status, { cause });
    }
  }
}
