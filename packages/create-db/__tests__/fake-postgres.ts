import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";

// A stand-in for a Postgres server on 127.0.0.1, for the readiness tests. It
// speaks only what the probe needs: the TLS request, the startup message, one
// login method and one simple query. No real database is involved.

/** What the server does with one connection, after the startup message. */
export type FakeBehavior =
  /** Log the client in and answer its query. */
  | "ready"
  /** What a database that is still starting answers: an error with a message and no SQLSTATE. */
  | "starting"
  /** An error with an SQLSTATE. */
  | "sqlstate"
  /** Accept the connection and never answer. */
  | "hang"
  /** Close the connection without an answer. */
  | "close";

export type FakeAuth = "trust" | "password" | "md5" | "scram" | "unknown";

export interface FakePostgresOptions {
  user?: string;
  password?: string;
  auth?: FakeAuth;
  /** Chosen per connection, counted from 1. Default: always "ready". */
  behavior?: (connection: number) => FakeBehavior;
  /** Answer the TLS request with "S" and switch to TLS with this pre-shared key. */
  tlsPsk?: Buffer;
  /** Answer the TLS request with this byte instead (for a server that refuses TLS). */
  tlsAnswer?: string;
  /** End a SCRAM login with a server signature that does not match, as a server without the password would. */
  wrongScramSignature?: boolean;
}

export interface FakePostgres {
  port: number;
  /** A connection string for this server. */
  url(options?: { password?: string; sslmode?: string }): string;
  /** Connections accepted so far. */
  connections: number;
  /** Connections on which a `SELECT 1` was answered. */
  queries: number;
  /** Connections the client ended with a Terminate message. */
  terminated: number;
  /** Logins refused for a wrong password. */
  rejected: number;
  /** Whether any startup message arrived without TLS. */
  sawPlaintextStartup: boolean;
  /** Sockets still open. */
  openSockets(): number;
  close(): Promise<void>;
}

/** The TLS options that let a client reach a server started with `tlsPsk`. */
export function pskClientOptions(psk: Buffer): tls.ConnectionOptions {
  return {
    pskCallback: () => ({ psk, identity: "probe" }),
    ciphers: "PSK-AES128-GCM-SHA256",
    maxVersion: "TLSv1.2",
    checkServerIdentity: () => undefined,
  };
}

const cstring = (value: string) => Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0])]);

function message(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};

const authentication = (code: number, rest: Buffer = Buffer.alloc(0)) =>
  message("R", Buffer.concat([int32(code), rest]));

const errorResponse = (fields: Record<string, string>) =>
  message(
    "E",
    Buffer.concat([
      ...Object.entries(fields).map(([key, value]) => Buffer.concat([Buffer.from(key), cstring(value)])),
      Buffer.from([0]),
    ])
  );

const hmac = (key: Buffer, data: string) => createHmac("sha256", key).update(data).digest();

export async function startFakePostgres(options: FakePostgresOptions = {}): Promise<FakePostgres> {
  const user = options.user ?? "user";
  const password = options.password ?? "not-a-real-secret";
  const auth = options.auth ?? "password";
  const sockets = new Set<net.Socket>();

  const state = {
    connections: 0,
    queries: 0,
    terminated: 0,
    rejected: 0,
    sawPlaintextStartup: false,
  };

  const serve = (socket: net.Socket, behavior: FakeBehavior, encrypted: boolean) => {
    let buffered = Buffer.alloc(0);
    let started = false;
    let loggedIn = false;
    let scram: { clientFirstBare: string; serverFirst: string; salted: Buffer } | undefined;

    const welcome = () => {
      loggedIn = true;
      socket.write(
        Buffer.concat([
          authentication(0),
          message("S", Buffer.concat([cstring("server_version"), cstring("17.0")])),
          message("K", Buffer.concat([int32(1), int32(2)])),
          message("Z", Buffer.from("I")),
        ])
      );
    };
    const refuse = () => {
      state.rejected += 1;
      socket.end(errorResponse({ S: "FATAL", C: "28P01", M: "password authentication failed" }));
    };

    const onStartup = () => {
      started = true;
      if (!encrypted) state.sawPlaintextStartup = true;
      if (behavior === "hang") return;
      if (behavior === "close") return void socket.destroy();
      if (behavior === "sqlstate") {
        return void socket.end(errorResponse({ S: "FATAL", C: "57P03", M: "the database system is starting up" }));
      }
      if (auth === "trust") return behavior === "starting" ? startingError() : welcome();
      if (auth === "password") return void socket.write(authentication(3));
      // MD5 login: only the request is sent, the probe does not answer it.
      if (auth === "md5") return void socket.write(authentication(5, randomBytes(4)));
      if (auth === "scram") {
        return void socket.write(authentication(10, Buffer.concat([cstring("SCRAM-SHA-256"), Buffer.from([0])])));
      }
      socket.write(authentication(7));
    };

    const startingError = () =>
      void socket.end(errorResponse({ M: "Failed to connect to upstream database." }));

    const onPassword = (body: Buffer) => {
      if (auth === "scram") return onScram(body);
      const given = body.toString("utf8", 0, body.length - 1);
      if (given !== password) return refuse();
      return behavior === "starting" ? startingError() : welcome();
    };

    const onScram = (body: Buffer) => {
      if (!scram) {
        const end = body.indexOf(0);
        const clientFirst = body.toString("utf8", end + 5);
        const clientFirstBare = clientFirst.replace(/^n,,/, "");
        const clientNonce = /r=([^,]+)/.exec(clientFirstBare)![1]!;
        const salt = randomBytes(16);
        const serverFirst = `r=${clientNonce}${randomBytes(12).toString("base64")},s=${salt.toString("base64")},i=4096`;
        scram = {
          clientFirstBare,
          serverFirst,
          salted: pbkdf2Sync(password, salt, 4096, 32, "sha256"),
        };
        return void socket.write(authentication(11, Buffer.from(serverFirst)));
      }
      const clientFinal = body.toString("utf8");
      const withoutProof = clientFinal.replace(/,p=.*$/, "");
      const proof = Buffer.from(/,p=(.*)$/.exec(clientFinal)![1]!, "base64");
      const authMessage = `${scram.clientFirstBare},${scram.serverFirst},${withoutProof}`;
      const clientKey = hmac(scram.salted, "Client Key");
      const storedKey = createHash("sha256").update(clientKey).digest();
      const signature = hmac(storedKey, authMessage);
      const recovered = Buffer.from(proof.map((byte, i) => byte ^ signature[i]!));
      if (!createHash("sha256").update(recovered).digest().equals(storedKey)) return refuse();
      const serverSignature = options.wrongScramSignature
        ? Buffer.alloc(32).toString("base64")
        : hmac(hmac(scram.salted, "Server Key"), authMessage).toString("base64");
      socket.write(authentication(12, Buffer.from(`v=${serverSignature}`)));
      return behavior === "starting" ? startingError() : welcome();
    };

    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!started) {
        if (buffered.length < 8) return;
        const length = buffered.readInt32BE(0);
        if (buffered.length < length) return;
        buffered = buffered.subarray(length);
        onStartup();
      }
      while (buffered.length >= 5) {
        const length = buffered.readInt32BE(1);
        if (buffered.length < length + 1) return;
        const type = String.fromCharCode(buffered[0]!);
        const body = buffered.subarray(5, length + 1);
        buffered = buffered.subarray(length + 1);
        if (type === "p" && !loggedIn) onPassword(body);
        else if (type === "Q" && loggedIn) {
          state.queries += 1;
          socket.write(
            Buffer.concat([
              message(
                "T",
                Buffer.concat([
                  Buffer.from([0, 1]),
                  cstring("?column?"),
                  int32(0),
                  Buffer.from([0, 0]),
                  int32(23),
                  Buffer.from([0, 4]),
                  int32(-1),
                  Buffer.from([0, 0]),
                ])
              ),
              message("D", Buffer.concat([Buffer.from([0, 1]), int32(1), Buffer.from("1")])),
              message("C", cstring("SELECT 1")),
              message("Z", Buffer.from("I")),
            ])
          );
        } else if (type === "X") {
          state.terminated += 1;
          socket.end();
        }
      }
    });
  };

  const tlsServer =
    options.tlsPsk === undefined
      ? undefined
      : tls.createServer({
          pskCallback: () => options.tlsPsk!,
          ciphers: "PSK-AES128-GCM-SHA256",
          maxVersion: "TLSv1.2",
        });
  tlsServer?.on("tlsClientError", () => {});

  const server = net.createServer((raw) => {
    state.connections += 1;
    const behavior = options.behavior?.(state.connections) ?? "ready";
    sockets.add(raw);
    raw.on("close", () => sockets.delete(raw));
    raw.on("error", () => {});

    const wantsTls = options.tlsPsk !== undefined || options.tlsAnswer !== undefined;
    if (!wantsTls) return serve(raw, behavior, false);

    raw.once("data", (first: Buffer) => {
      const isSslRequest = first.length === 8 && first.readInt32BE(4) === 80877103;
      if (!isSslRequest) {
        // A client that skips TLS: serve it, and let the test see that it did.
        serve(raw, behavior, false);
        raw.emit("data", first);
        return;
      }
      if (options.tlsAnswer !== undefined) return void raw.write(options.tlsAnswer);
      raw.write("S");
      // The TLS server never listens: it only upgrades this one socket.
      tlsServer!.once("secureConnection", (secure) => {
        secure.on("error", () => {});
        serve(secure, behavior, true);
      });
      tlsServer!.emit("connection", raw);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return Object.assign(state, {
    port,
    url: (url: { password?: string; sslmode?: string } = {}) =>
      `postgresql://${user}:${encodeURIComponent(url.password ?? password)}@127.0.0.1:${port}/postgres` +
      (url.sslmode === undefined ? "" : `?sslmode=${url.sslmode}`),
    openSockets: () => sockets.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  });
}
