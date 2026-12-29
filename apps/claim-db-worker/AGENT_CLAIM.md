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
2. The page says which agent asks and shows a code. The same code is in the terminal.
3. The user signs in or signs up on the existing Prisma page. A browser that is already signed in skips the login and goes straight to the consent screen, where the user can switch the account and choose the workspace.
4. Back on the page, the user sees the account's email, the workspace, the database and its deletion time. **Nothing has moved yet.** The database moves only when they press "Keep this database".
5. The command ends and prints the decision. If `.env` belongs to this database, it first runs one query with the connection string that is already there.

## What the agent gets

One JSON object with `status`, `nextStep` and, after a query, `databaseAnswers`. Exit code 0 for every decision, so that an agent doesn't repeat the command after a "no".

| `status` | Meaning |
|---|---|
| `kept` | The user approved and the database moved |
| `cancelled` | The user said no, on the page or on the consent screen |
| `expired` | No decision in 10 minutes, and the database is still temporary |
| `already_claimed` | Claimed another way. The answer is the same whoever claimed it |
| `deleted` | Deleted at the end of its lifetime |
| `gone` | Claimed or deleted, with no record of which |
| `interrupted` | The command was stopped or lost the service. The user can still finish; `create-db status` tells the outcome |
| `use_claim_link` | The user can't be asked from here. Comes with the ordinary `claimUrl` |

`use_claim_link` is the fallback for a service that has this switched off or can't be reached, a browser that doesn't open, CI, SSH, and Linux without a display.

A failed transfer or sign-in isn't a decision: the page says so and the user can try again, or choose another workspace, until the request expires.

## What protects the decision

- **The agent can't consent.** The command only opens a request. The approval is a form on the page, and it needs a sign-in in the same browser.
- **The agent gets no secret.** The access token never leaves the server except inside an encrypted, `HttpOnly` cookie in the user's browser. The email, the workspace and the claim link aren't in the decision. The poll token stays in the command's memory and reads one status.
- **The page can't be pressed from elsewhere.** It has no script, allows none, can't be framed, and takes a form only from its own origin.
- **What the user saw is what they approve.** The form carries a value from the sign-in the page showed. After a sign-in with another account in a second tab, the page asks again.
- **One attempt at a time.** A request is a Durable Object. It is locked for up to a minute before the transfer, so a double click or a second tab does nothing. When the answer to a transfer is lost, the page looks where the database is before it reports anything.
- **A sign-in belongs to one request and one browser.** `state` is compared with the one in the cookie, and the cookie is bound to the request's id.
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
3. **The right person.** The page is reached with a random address that works for 10 minutes, and the user compares a code. Is that enough to tie the browser to the terminal, or should the user type the code?
4. **Agents that control a browser.** Do we accept that such an agent can press the buttons, or ask for something only a person can do?
5. **The agent's name.** The caller says which agent it is, from a fixed list. Is it right to show that name on the page?
6. **What the agent learns.** Is anything in the statuses above more than it should know?

## Not verified

- A claim with the real sign-in and the real API. The checks ran against local stand-ins.
- That the connection string works after a real claim.
- A run by an actual agent, and a real Mac or Windows machine.
