# Deal Brief

A short, current brief for every open deal: where it stands, what each side owes next and what is at risk. It reads HubSpot and the team's Gmail, and every line links to the email or call note it came from.

![deal-brief demo](docs/demo.gif)

## Features

- **Sync:** open deals, contacts, stages and owners from HubSpot, and email from any number of Gmail mailboxes, every two minutes. Only mail with a deal's contacts is stored. For other new mail it reads the headers and drops them. A mail that two colleagues received is stored once.
- **Call notes:** paste notes or a transcript in the app, or let a call recorder post them to the API.
- **Summaries you can check:** Claude writes the brief and must quote the source of every statement. A statement whose quote is not in that source is left out and counted. This proves the words were written, not that Claude read them correctly, so the link is there to check.
- **Next steps:** who owes what and by when, from both sides. A step ticked off stays ticked off when the brief is rewritten.
- **Risks from words:** a contact leaving, budget, a competitor, a pending sign-off, a delay, a concern. Each shows its quote and can be dismissed.
- **Risks from dates and counts:** no answer from us or from the buyer, only one person writing, a close date that passed or keeps moving, a stuck stage, an overdue promise. These need no AI and are worked out when you look.
- **Without Claude:** with no `ANTHROPIC_API_KEY`, or when Claude keeps failing, word rules pick the sentences instead. Every brief says which of the two wrote it.

| Endpoint                                             | Auth    | Purpose                                                          |
| ---------------------------------------------------- | ------- | ---------------------------------------------------------------- |
| `PUT /v1/connections/hubspot`                        | API key | Connect HubSpot with a private app token                         |
| `PUT /v1/connections/gmail`                          | API key | Connect a mailbox with a Google refresh token                    |
| `GET /v1/connections`                                | API key | Accounts, status and last sync. Credentials are never returned   |
| `POST /v1/connections/:id/sync`                      | API key | Sync now                                                         |
| `DELETE /v1/connections/:id`                         | API key | Disconnect, and delete what was read from it                     |
| `GET /v1/deals?limit&offset`                         | API key | Open deals with their briefs, largest first                      |
| `GET /v1/deals/:id`                                  | API key | One deal with its contacts, emails and notes                     |
| `POST /v1/deals/:id/brief`                           | API key | Rewrite the brief now                                            |
| `POST /v1/deals/:id/notes` (`Idempotency-Key` works) | API key | Add call notes                                                   |
| `DELETE /v1/deals/:id/notes/:noteId`                 | API key | Delete call notes                                                |
| `PUT /v1/deals/:id/decisions`                        | API key | Mark a step done or dismiss a risk, or undo it                   |
| `GET /healthz`, `/readyz`, `/metrics`                | no      | Liveness, readiness (Postgres; fails while draining), Prometheus |

Each API key is one team and sees only its own data. Another team's records return 404.

**Frontend:** built, because reading the brief is the product. `/` lists the deals, `/deals/:id` is the brief with its emails and calls, and `/connections` connects the accounts. The Next.js app calls the API server-side with one API key, which never reaches the browser. It has no login of its own: deploy it behind SSO or a VPN.

## Run

```bash
cp .env.example .env                          # set POSTGRES_PASSWORD, and SECRET_KEY (openssl rand -base64 32)
docker compose up -d --build --wait           # postgres, api on :3000, worker, web on :3001
docker compose exec api node dist/keys.js web # prints an API key once: put it in .env as WEB_API_KEY
docker compose up -d --wait web
```

**With your accounts:** create a HubSpot private app that can read deals, contacts and owners. For Gmail, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and get a refresh token for each mailbox with the `gmail.readonly` scope. Paste both on `/connections`.

**Without them:** uncomment the demo lines in `.env.example`, run `docker compose --profile demo up -d --wait`, and connect with the tokens `demo-hubspot-token`, `demo-maya-token` and `demo-jon-token`. A bundled stand-in plays Google and HubSpot with a made-up sales team.

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install && pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test  # integration tests skip without it
scripts/smoke.sh http://localhost:3000 dbk_... http://localhost:4100         # against the demo stack
cd apps/web && pnpm e2e                                                      # Playwright, against the demo stack
```

## Tech

```
apps/api/   Express 5: TypeScript (ESM, strict), Postgres 17 via pg, zod, pino, prom-client, Sentry, Anthropic SDK
  src/modules/sync/         Gmail and HubSpot clients, mail parsing, what to store
  src/modules/briefs/       brief.ts (the quote check), rules.ts (word rules), facts.ts (dates and counts), write.ts
  src/modules/deals/, connections/, auth/, health/, llm/
  src/worker.ts             syncs accounts and writes briefs
  src/dev/                  the Google and HubSpot stand-in for tests, demos and CI
apps/web/   Next.js 16 (App Router, React 19, Tailwind 4), server-rendered; writes via server actions
ops/prometheus/  scrape config, p95/p99 recording rules, alerts
scripts/    smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
```

**Type safety:** TypeScript strict with `noUncheckedIndexedAccess`, and typescript-eslint's type-checked rules. Every SQL query has a typed row. zod validates env, requests, Google's, HubSpot's and Claude's answers, and every API response the web app reads.

**Operations:**

- **Queues:** Postgres rows claimed with `SKIP LOCKED` and a lease, so workers can be added and a dead worker's job is picked up again. Slow syncs never take the last worker slot, so briefs keep moving.
- **Out-of-date briefs:** a brief is written 20 seconds after a deal's last change, so a burst of mail makes one brief. If newer mail arrives while it is being written, the older brief is not saved.
- **Failures:** calls to Google and HubSpot time out after 10 s and are tried 3 times, then retried later with backoff. A refused credential stops that connection until a new one is saved. If Gmail's change history has expired, the mailbox is read again without duplicates. Claude times out after 90 s, SQL statements after 10 s.
- **Database pool:** `DB_POOL_MAX` is 10 per process. Keep (API + worker replicas) × 10 below Postgres `max_connections` (100 by default, so up to 9 processes).
- **Shutdown:** SIGTERM fails readiness, drains requests, hands unfinished jobs back to the queue, then closes the pool under `SHUTDOWN_TIMEOUT_MS`. `docker compose stop` exits 0 for every service.
- **What to watch:** `ops/prometheus/alerts.yml` covers the API or worker down, 5xx rate, p99 latency, readiness, a stalled worker, queue backlog, failing syncs, refused credentials, failing Claude calls, and briefs that lose many statements to the quote check. `docker compose --profile monitoring up` starts Prometheus on :9090. Errors go to Sentry when `SENTRY_DSN` is set.
- **Rollback:** images are tagged with the git SHA, so a rollback redeploys the previous tag. Migrations only add (expand, then contract in a later release), so the previous image still runs.
- **Backups:** `backup.sh` and `restore.sh` use `pg_dump` and `pg_restore`. `backup-restore-test.sh` restores into a scratch database and compares row counts. Keep `SECRET_KEY` somewhere else: without it, a restored database cannot use its connections.

**Security:** Gmail and HubSpot credentials are encrypted with AES-256-GCM and tied to their team and account, so a value copied to another row does not decrypt. API keys are random, stored as SHA-256 hashes and shown once. Rate limits apply per IP, and per key for connecting accounts and for anything that can cost a model call. Email addresses and phone numbers are removed before text goes to Claude, and the text is treated as data, never as instructions. Email text is shown as text, never as HTML. Text patterns are bounded, so a crafted email cannot stall the worker. CORS allows only `CORS_ORIGINS` (none by default). Credential headers are redacted from logs, and clients never see 5xx details. Containers run as non-root, read-only, with all capabilities dropped. `.trivyignore` lists two busybox findings that had no published fix, with an expiry date.

**Measured** (API on the host, Postgres in Docker, MacBook, k6 for 45 s, one team with 5,000 open deals and 300,000 emails): 50 people reading the deal list and opening deals, while 10 call notes arrive per second. That is 12,246 requests at about 270 req/s with 0 failures. p95 was 90 ms for the list, 75 ms for a deal and 75 ms for adding a note.

## Tradeoffs

- **Not run live:** there was no Google, HubSpot or Anthropic account here. Both syncs were tested against the stand-in, and Claude's briefs against a stub, so their quality is not measured.
- **Word rules are a fallback:** English only. They pick sentences, they do not sum up, and they miss anything phrased in an unusual way.
- **HubSpot and Gmail only:** no Salesforce, Outlook or call-recorder integrations.
- **Refresh tokens are pasted:** there is no "Sign in with Google" button yet.
- **Polling, not push:** a new email shows up within about two and a half minutes.
- **Mail is matched by contact:** someone on two open deals puts their mail on both, and someone who is not a HubSpot contact is not seen.
- **A contact added in HubSpot without another change to the deal** may not be noticed, because the deal's modified date may not change.
- **Long deals are cut:** a brief reads the newest 60 emails and 10 notes, and says how many it read.
- **No retention limit:** emails stay until the mailbox or HubSpot is disconnected.
