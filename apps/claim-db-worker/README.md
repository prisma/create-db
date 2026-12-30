# Claim DB

A Next.js app for claiming and managing Prisma databases, deployed on Cloudflare Workers via OpenNext.

## Features

- Claim Prisma databases with one click
- Monaco-based Prisma schema editor
- Deployed globally on Cloudflare's edge network
- Prisma Studio embed
- Built with Next.js and React

## Keeping a database by email

`/keep/<token>` is the page behind the button in the email "Keep this database?". The create-db worker does the work, through the `CREATE_DB_WORKER` binding. The page shows what it answers and sends it a click.

- Opening the page decides nothing, because some mail systems open every link. Only its two buttons do: "Keep it" and "This wasn't me".
- `KEEP_PAGE_RATE_LIMITER` in `wrangler.jsonc` allows 20 calls a minute per IPv4 address or IPv6 network. Above that, or when this limiter does not answer, the page only says "Please try again in a minute".
- A database that somebody asked to keep lives longer, but its public claim link ends on its first deletion date. From then on, only the code or the button in our email can keep it. [`lib/claim-link.ts`](lib/claim-link.ts) checks that before every claim. Once a deletion time has moved, never go back to a version without this check: links that have ended would work again.
