# Keeping a database from the agent session

> Prototype, switched off. It opens only when `AGENT_CLAIM` is `on` in the claim worker, and that waits for a security review.

An agent creates a temporary database and gives its user a claim link. After that it doesn't know whether the user kept the database. With this prototype the agent asks, the user decides in the browser, and the agent gets the decision back and goes on.

## The flow

```mermaid
sequenceDiagram
  participant A as Agent
  participant C as create-db CLI
  participant W as Claim worker
  participant B as User's browser
  participant P as Prisma sign-in and API
  A->>C: create-db claim <id> --wait --json
  C->>W: open a request
  W-->>C: approval page, code, poll token
  C->>B: open the approval page
  B->>W: Sign in to go on
  W->>P: the existing sign-in and consent screen
  P-->>W: back, with a code
  W-->>B: account, workspace, database, deletion time
  B->>W: Keep this database
  W->>P: move the database
  C->>W: poll
  W-->>C: "kept"
  C->>A: status and next step
```

1. The user tells the agent they want to keep the database. The agent runs the command.
2. The page says which agent the request names and shows a code and the database's project ID. Both are in the terminal too. From then on the request works only in this browser.
3. The user signs in or signs up on the existing Prisma page. A browser that is already signed in skips the login and goes straight to the consent screen, where the user can switch the account and choose the workspace.
4. Back on the page, the user sees the account's email, the workspace, the project ID, when the database was created and when it is deleted. **Nothing has moved yet.** The database moves only when they press "Keep this database".
5. The command ends and prints the decision. If `.env` belongs to this database, it first runs one query with the connection string that is already there. If it belongs to another one, the result says so.

## What the agent gets

One JSON object with `status` and `nextStep`. After `kept` it can also have `databaseAnswers`, the result of the query, or `envFileIsForThisDatabase: false`. Exit code 0 for every decision, so that an agent doesn't repeat the command after a "no".

| `status` | Meaning |
|---|---|
| `kept` | The user approved and the database moved |
| `cancelled` | The user said no, on the page or on the consent screen |
| `expired` | No decision in 10 minutes, and the database is still temporary |
| `already_claimed` | Claimed another way. The answer is the same whoever claimed it |
| `deleted` | Deleted at the end of its lifetime |
| `gone` | Claimed or deleted, with no record of which |
| `uncertain` | The answer to an attempt to move the database was lost, and it may or may not have moved. `create-db status` tells more after about 5 minutes |
| `interrupted` | The command was stopped or lost the service. The user can still finish; `create-db status` tells the outcome |
| `use_claim_link` | The user can't be asked from here. Comes with the ordinary `claimUrl` |

`use_claim_link` is the fallback for a service that has this switched off or can't be reached, a browser that doesn't open, CI, SSH, and Linux without a display.

A failed transfer or sign-in isn't a decision: the page says so and the user can try again, or choose another workspace, until the request expires.

## What protects the decision

- **The command can't approve.** It only opens a request. The approval is a form on the page, and it needs a sign-in in the same browser. An agent that controls that browser is another matter; see below.
- **A request belongs to one browser.** The first browser that opens the page gets a random value in a cookie, and the request stores a hash of it. Sign-in, Keep and Cancel work only there. The command opens the browser before it prints the address.
- **The agent gets no secret.** The access token never leaves the server except inside an encrypted, `HttpOnly` cookie in the user's browser. The email, the workspace and the claim link aren't in the decision. The poll token stays in the command's memory and reads one status.
- **The page is for a person looking at it.** It has no script, allows none and can't be framed. It answers only a visit in a tab of its own and takes a form only from its own origin. Browsers say which it is in the `Sec-Fetch-*` headers; for one that sends none, the origin of the form decides.
- **The page shows only what the service knows.** The project ID and the times come from Prisma. The database's name isn't shown.
- **What the user saw is what they approve.** The form carries a value from the sign-in the page showed. After a sign-in with another account in a second tab, the page asks again.
- **One attempt at a time.** A request is a Durable Object. It is locked for up to a minute before the transfer, so a double click or a second tab does nothing. When there is no clear answer to a transfer, `cancelled` and `expired` are reported only after a fresh look at the database, at least 5 minutes after the attempt began. Before that the status is `uncertain`. The 5 minutes are a guess, because the API gives no limit.
- **A sign-in belongs to one request and one browser.** `state` is compared with the one in the cookie, and the cookie is bound to the request's id. It is removed when the request has ended.
- **Events carry no credentials, addresses or emails.** The same allowlist as for the other claim events applies.

## Limits of the agents

The pilot is **Claude Code**, because it lets a command wait. Read in the documentation on 2026-12-29; no agent has run this command yet.

| Agent | What matters here |
|---|---|
| Claude Code | A command ends after 2 minutes by default. The agent can ask for up to 10, or run it in the background ([docs](https://code.claude.com/docs/en/tools-reference)). At the shorter limit the command reports `interrupted` |
| Codex | In the default sandbox a command has no network until the user approves it ([docs](https://learn.chatgpt.com/docs/agent-approvals-security)). Without it the command returns `use_claim_link` |
| Cloud and remote agents | No browser in front of the user, so they get the ordinary link |
| Clients with MCP only | Not covered. MCP has a request for this, [elicitation in URL mode](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation): the client shows the address and asks the user before it opens it. It could open the same page later |

An agent that controls the user's own signed-in browser can press the buttons there. This page can't tell it from the user.

The move changes who owns the database, not who can use it: whoever has the connection string, the agent included, still has access. The page says so.

## Counting

| Event | When |
|---|---|
| `create_db:claim_approval_started` | An agent opened a request |
| `create_db:claim_approval_viewed` | The page was shown before sign-in |
| `create_db:claim_approval_finished` | Someone decided, or the database was gone, with `approval-result`. An expired request has none |
| `create_db:claim_connection_checked` | The query after the claim, with `database-answers` |

The existing `claim_sign_in_started`, `claim_callback_received`, `claim_failed` and `claim_successful` are sent too, so the claim rate keeps its definition. All of them carry `claim-route: approval` and `approval-client`. Sign-ups have `utm_content=approval`.

To compare with the link alone, split new databases by project id before the agent asks, as the question test does, and count claims within 72 hours of creation in both groups. Requests that were started say nothing about the databases whose agent never asked.

## Questions for the security review

1. **Account access.** The consent screen gives the claim worker full access to the workspace, as for every claim. Is that right for a request an agent started, or do we need a permission that can only receive one database?
2. **The access token between sign-in and "Keep".** It waits up to 10 minutes in an encrypted cookie, with a key derived from `CLIENT_SECRET`. Is that acceptable, or should it be stored on the server? Should it be revoked afterwards?
3. **The right person.** The page is reached with a random address that works for 10 minutes and in one browser, and the user compares a code and the project ID. Is that enough to tie the browser to the terminal, or should the user type the code?
4. **Agents that control a browser.** Do we accept that such an agent can press the buttons, or ask for something only a person can do?
5. **The agent's name.** The caller says which agent it is, from a fixed list. The page says "a tool that says it is Claude Code". Is that right, or should it show no name?
6. **What the agent learns.** Is anything in the statuses above more than it should know?

## Before it is switched on

- Give the cookie a sealing key of its own, as a new secret, instead of one derived from `CLIENT_SECRET`.
- Add `--no-telemetry` to `claim`, as `create` and `status` have it. `DO_NOT_TRACK` already works.
- Ask the owners of the Management API how long a transfer can still go through after its request was cut off, and set `SETTLE_MS` to that.

## Not verified

- A claim with the real sign-in and the real API. The checks ran against local stand-ins.
- That the connection string works after a real claim.
- A run by an actual agent, and a real Mac or Windows machine.
