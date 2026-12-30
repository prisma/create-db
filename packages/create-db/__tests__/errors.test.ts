import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CliError,
  argumentErrorToJson,
  databaseErrorToJson,
  interactiveNeedsTtyError,
  noConnectionStringError,
  plainArgumentError,
  proxyHint,
  withoutKeys,
  serviceUnreachableError,
  toCliJsonError,
} from "../src/cli/errors.js";

describe("argumentErrorToJson", () => {
  it("maps an invalid --ttl to invalid_ttl and drops the examples", () => {
    const json = argumentErrorToJson(
      "option '-t, --ttl [duration]' argument '99h' is invalid. Could not create database: --ttl value \"99h\" is invalid.\nAllowed values are 30m, or 1h-72h.\n\nExamples:\nnpx create-db --ttl 72h"
    );
    expect(json).toMatchObject({ success: false, error: "invalid_ttl", retryable: false });
    expect(json.message).not.toContain("Examples:");
    expect(json.hint).toContain("72h");
  });

  it("maps an invalid --region to invalid_region with the regions in the hint", () => {
    const json = argumentErrorToJson(
      "option '-r, --region [value]' argument 'mars-1' is invalid. Allowed choices are us-east-1."
    );
    expect(json).toMatchObject({ error: "invalid_region", retryable: false });
    for (const region of ["ap-southeast-1", "eu-west-3", "us-east-1", "us-west-1"]) {
      expect(json.hint).toContain(region);
    }
  });

  it("maps an unknown flag or argument to invalid_flag", () => {
    expect(argumentErrorToJson("unknown option '--bogus'")).toMatchObject({
      error: "invalid_flag",
      retryable: false,
      hint: "Run create-db --help to see the flags.",
    });
    expect(
      argumentErrorToJson("too many arguments for 'create'. Expected 0 arguments but got 1.")
        .error
    ).toBe("invalid_flag");
  });

  it("names the help of a command that has flags of its own", () => {
    const hint = (message: string, command?: string) => argumentErrorToJson(message, command).hint;
    const unknown = "unknown option '--bogus'";
    for (const command of ["claim", "regions", "status"]) {
      expect(hint(unknown, command)).toBe(`Run create-db ${command} --help to see the flags.`);
    }
    expect(hint(unknown, "create")).toBe(hint(unknown));
    const ttl = "option '-t, --ttl [duration]' argument '1w' is invalid.";
    expect(hint(ttl, "claim")).toBe(hint(ttl));
  });
});

describe("a flag that the parser misread", () => {
  const missing = (flag: string, problem: string) =>
    `option '${flag} [value]' argument 'true' is invalid. ${problem}`;
  const NOT_A_STRING = "Invalid input: expected string, received boolean";

  it.each([
    [missing("-e, --env", NOT_A_STRING), "--env needs a value, for example --env .env", "invalid_flag"],
    [
      missing("-r, --region", 'Invalid option: expected one of "us-east-1"'),
      "--region needs a value, for example --region us-east-1",
      "invalid_region",
    ],
    [
      missing("-u, --user-agent", NOT_A_STRING),
      "--user-agent needs a value, for example --user-agent my-agent/1.0",
      "invalid_flag",
    ],
    [
      missing("--idempotency-key", NOT_A_STRING),
      '--idempotency-key needs a value, for example --idempotency-key "$(cat .create-db-key)"',
      "invalid_flag",
    ],
    [
      missing("--email", NOT_A_STRING),
      "--email needs a value, for example --email user@example.com",
      "invalid_flag",
    ],
    [missing("--code", NOT_A_STRING), "--code needs a value, for example --code 123456", "invalid_flag"],
  ])("says that a value is missing: %s", (message, text, error) => {
    expect(argumentErrorToJson(message)).toMatchObject({ error, message: text });
    expect(plainArgumentError(`error: ${message}\n\nUsage: create-db`)).toBe(
      `error: ${text}\n\nUsage: create-db`
    );
  });

  it("says it for every flag without a value", () => {
    const message = `${missing("-r, --region", 'Invalid option: expected one of "us-east-1"')}\nerror: ${missing("-e, --env", NOT_A_STRING)}`;
    const text =
      "--region needs a value, for example --region us-east-1\nerror: --env needs a value, for example --env .env";
    expect(argumentErrorToJson(message)).toMatchObject({ error: "invalid_region", message: text });
    expect(plainArgumentError(`error: ${message}\n\nUsage: create-db`)).toBe(
      `error: ${text}\n\nUsage: create-db`
    );
  });

  it("says how to write joined short flags", () => {
    const joined = (value: string) =>
      `option '-c, --copy' argument '${value}' is invalid. Invalid input: expected boolean, received string`;
    expect(argumentErrorToJson(joined("jq"))).toMatchObject({
      error: "invalid_flag",
      hint: "Write short flags separately: -c -j -q",
    });
    expect(plainArgumentError(`error: ${joined("j")}\n\nUsage: create-db`)).toBe(
      `error: ${joined("j")}\nWrite short flags separately: -c -j\n\nUsage: create-db`
    );
    // Not flags of this command.
    expect(argumentErrorToJson(joined("yes")).hint).toBe("Run create-db --help to see the flags.");
  });

  it("leaves every other message as it is", () => {
    for (const message of [
      "error: unknown option '--bogus'",
      "error: option '-r, --region [value]' argument 'mars-1' is invalid. Invalid option",
      "error: option '-t, --ttl [duration]' argument 'true' is invalid. --ttl was provided without a value.",
    ]) {
      expect(plainArgumentError(message)).toBe(message);
    }
  });
});

describe("proxyHint", () => {
  it.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"])(
    "is given when %s is set and Node.js does not use it",
    (name) => {
      const env = { [name]: "http://user:not-a-real-secret@proxy.test:8080" };
      expect(proxyHint(env)).toContain("NODE_USE_ENV_PROXY=1");
      expect(proxyHint(env)).not.toContain("proxy.test");
      expect(proxyHint({ ...env, NODE_USE_ENV_PROXY: "1" })).toBeUndefined();
      expect(proxyHint({ [name]: "" })).toBeUndefined();
      expect(proxyHint({ ...env, NODE_OPTIONS: "--no-warnings --use-env-proxy" })).toBeUndefined();
      expect(proxyHint({ ...env, NODE_OPTIONS: "--no-warnings" })).toBeDefined();
      expect(proxyHint(env, ["--use-env-proxy"])).toBeUndefined();
    }
  );
});

describe("withoutKeys", () => {
  it("cuts the value of an unknown option and any UUID, and nothing else", () => {
    expect(withoutKeys("unknown option '--idempotencykey=half-a-key'\n(Did you mean --x?)", [])).toBe(
      "unknown option '--idempotencykey'\n(Did you mean --x?)"
    );
    expect(withoutKeys("unknown option '-k11112222-3333-4444-8555-666677778888'", [])).toBe(
      "unknown option '-k<hidden>'"
    );
    const message = "option '-r, --region [value]' argument 'a=b' is invalid";
    expect(withoutKeys(message, ["-r", "a=b"])).toBe(message);
  });

  it.each([
    "postgresql://user:it's-secret@db.example.test:5432/postgres",
    `DATABASE_URL="postgresql://user:secret@db.example.test/postgres"`,
    `DATABASE_URL='postgresql://user:secret@db.example.test/postgres'`,
    "postgresql://user:it'.secret@db.example.test/postgres",
    "\npostgresql://user:\nsecret@db.example.test/postgres",
    "user:secret@db.example.test/postgres",
    "host='db.example.test' password = secret",
  ])("hides a connection string in every form: %j", (value) => {
    for (const args of [["--region", value], [`--region=${value}`], [`-r${value}`]]) {
      expect(
        withoutKeys(`argument '${value}' is invalid. --ttl value "${value}" is invalid.`, args)
      ).toBe(`argument '<hidden>' is invalid. --ttl value "<hidden>" is invalid.`);
    }
    expect(withoutKeys(`unknown option '--${value}'`, [`--${value}`])).not.toContain("secret");
  });

  it("leaves links in the help alone", () => {
    const help = "option '--ttl' is invalid.\n\nDocs: https://www.prisma.io/docs";
    expect(withoutKeys(help, ["--ttl", "9x"])).toBe(help);
  });
});

describe("databaseErrorToJson", () => {
  it("requires a configuration fix before retrying an invalid claim URL", () => {
    const error = databaseErrorToJson({
      success: false,
      error: "invalid_claim_url",
      message: "Invalid claim worker URL.",
    });
    expect(error).toMatchObject({
      error: "api_error",
      retryable: false,
      hint: expect.stringContaining("CLAIM_DB_WORKER_URL"),
    });
    expect(error).not.toHaveProperty("status");
  });

  it("maps the service's 429 to rate_limited with retryAfterSeconds", () => {
    const rateLimitInfo = { retryAfterMs: 12_500, currentCount: 101, maxRequests: 100 };
    const json = databaseErrorToJson({
      success: false,
      error: "RATE_LIMIT_EXCEEDED",
      message: "Too many requests",
      rateLimitInfo,
      status: 429,
    });
    expect(json).toEqual({
      success: false,
      error: "rate_limited",
      message: "Too many requests",
      retryable: true,
      hint: expect.any(String),
      status: 429,
      retryAfterSeconds: 13,
      rateLimitInfo,
    });
  });

  it("leaves out retryAfterSeconds when the service sends no retry time", () => {
    const json = databaseErrorToJson({
      success: false,
      error: "rate_limit_exceeded",
      message: "busy",
      status: 429,
    });
    expect(json).toMatchObject({ error: "rate_limited", retryable: true, status: 429 });
    expect(json).not.toHaveProperty("retryAfterSeconds");
    expect(json).not.toHaveProperty("rateLimitInfo");
  });

  it("marks a 5xx api_error retryable and a 4xx one not", () => {
    const err = { success: false as const, error: "api_error", message: "boom" };
    expect(databaseErrorToJson({ ...err, status: 503 })).toMatchObject({
      error: "api_error",
      retryable: true,
      status: 503,
    });
    const clientError = databaseErrorToJson({ ...err, status: 400 });
    expect(clientError).toMatchObject({ error: "api_error", retryable: false, status: 400 });
    expect(clientError.hint).toEqual(expect.any(String));
  });

  it("keeps raw and details from the service error", () => {
    expect(
      databaseErrorToJson({
        success: false,
        error: "invalid_json",
        message: "Unexpected response from create service.",
        raw: "<html>bad gateway</html>",
        status: 502,
      })
    ).toMatchObject({ error: "api_error", raw: "<html>bad gateway</html>", status: 502 });
    const details = { message: "Region not allowed", status: 400 };
    expect(
      databaseErrorToJson({ success: false, error: "api_error", message: "x", details, status: 400 })
    ).toMatchObject({ details });
  });

  it("maps an unparseable response to api_error", () => {
    expect(
      databaseErrorToJson({
        success: false,
        error: "invalid_json",
        message: "Unexpected response from create service.",
        status: 502,
      })
    ).toMatchObject({ error: "api_error", retryable: true });
  });
});

describe("toCliJsonError", () => {
  it("uses a CliError as is, even when wrapped", () => {
    const wrapped = new Error("wrapper", { cause: interactiveNeedsTtyError() });
    expect(toCliJsonError(wrapped)).toMatchObject({
      error: "interactive_needs_tty",
      retryable: false,
    });
  });

  it("maps a failed fetch to service_unreachable", () => {
    const fetchError = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
    expect(toCliJsonError(fetchError)).toMatchObject({
      error: "service_unreachable",
      retryable: true,
    });
  });

  it("maps a request that hit its time limit to service_unreachable", () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(toCliJsonError(timeout)).toMatchObject({ error: "service_unreachable", retryable: true });
  });

  it("maps an error with an HTTP status to api_error", () => {
    const err = Object.assign(new Error("Failed to fetch regions. Status: 503"), { status: 503 });
    expect(toCliJsonError(err)).toMatchObject({ error: "api_error", retryable: true, status: 503 });
  });

  it("maps anything else to unexpected_error, with a hint", () => {
    expect(toCliJsonError(new Error("weird"))).toEqual({
      success: false,
      error: "unexpected_error",
      message: "weird",
      retryable: false,
      hint: expect.any(String),
    });
  });

  it("leaves the credentials of a URL out of the message", () => {
    const refused = new TypeError(
      "Request cannot be constructed from a URL that includes credentials: http://name:not-a-real-secret@127.0.0.1:8787/regions"
    );
    expect(toCliJsonError(refused).message).toBe(
      "Request cannot be constructed from a URL that includes credentials: http://127.0.0.1:8787/regions"
    );
    expect(
      toCliJsonError(
        Object.assign(new Error("502 from https://token@proxy.example.test/create?to=a@b.test"), {
          status: 502,
        })
      ).message
    ).toBe("502 from https://proxy.example.test/create?to=a@b.test");
    // A user name can contain "@": everything before the host goes.
    expect(
      toCliJsonError(new Error("refused http://name@team:not-a-real-secret@127.0.0.1:8787/a@b")).message
    ).toBe("refused http://127.0.0.1:8787/a@b");
    // Nothing else is touched: no URL, or a URL without credentials.
    for (const text of ["weird", "mail a@b.test", "see https://example.test/a@b and http://127.0.0.1:1/x"]) {
      expect(toCliJsonError(new Error(text)).message).toBe(text);
    }
  });

  it("gives every code a boolean retryable", () => {
    for (const err of [serviceUnreachableError(), noConnectionStringError(), interactiveNeedsTtyError()]) {
      expect(err).toBeInstanceOf(CliError);
      expect(typeof err.toJson().retryable).toBe("boolean");
    }
    expect(serviceUnreachableError().retryable).toBe(true);
    // The database exists: a retry would create a second one.
    expect(noConnectionStringError().retryable).toBe(false);
  });
});

describe("ensureOnline with json", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("throws service_unreachable when the service can't be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("fetch failed"))
    );
    const { ensureOnline } = await import("../src/core/services.js");
    await expect(ensureOnline({ json: true })).rejects.toMatchObject({
      code: "service_unreachable",
      retryable: true,
    });
  });

  it("throws service_unreachable when the health check fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 })));
    const { ensureOnline } = await import("../src/core/services.js");
    await expect(ensureOnline({ json: true })).rejects.toMatchObject({
      code: "service_unreachable",
    });
  });
});

describe("create() with a ttl that is not allowed", () => {
  it("names the values, as 45m lies between 30m and 72h", async () => {
    const { create } = await import("../src/index.js");
    expect(await create({ ttl: "45m" })).toEqual({
      success: false,
      error: "invalid_ttl",
      message: 'Invalid ttl "45m". Allowed values are 30m, or 1h-72h.',
    });
  });
});

describe("the library's create() is unchanged", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const respond = (status: number, body: unknown) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).endsWith("/analytics")
          ? new Response("{}", { status: 202 })
          : new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
      )
    );

  it("keeps the library's status and message from the nested error", async () => {
    respond(503, { error: { status: 400, message: "Bad request" } });
    const { create } = await import("../src/index.js");
    expect(await create()).toMatchObject({ success: false, status: 400, message: "Bad request" });
  });

  it("keeps the library's body-based result for a response with no error field", async () => {
    respond(500, {});
    const { create } = await import("../src/index.js");
    expect(await create()).toMatchObject({ success: true, connectionString: null });
  });

  it.each([
    [429, { error: "RATE_LIMIT_EXCEEDED", message: "m", rateLimitInfo: { retryAfterMs: 1000, currentCount: 2, maxRequests: 1 } }, "RATE_LIMIT_EXCEEDED"],
    [429, { error: "rate_limited", message: "m" }, "rate_limit_exceeded"],
    [500, "<html>", "invalid_json"],
    [400, { error: { message: "bad", status: 400 } }, "api_error"],
  ])("returns the same error values as before (%i)", async (status, body, expected) => {
    respond(status, body);
    const { create } = await import("../src/index.js");
    const result = await create({ region: "us-east-1" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe(expected);
      expect(result).not.toHaveProperty("retryable");
      expect(result).not.toHaveProperty("hint");
    }
  });
});
