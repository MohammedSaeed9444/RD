# RD backend in Go: design

This is the Go replacement for the NestJS API in `src/api/`. It keeps the
public contract (HTTP `/v1/...`, socket.io at `/rt`, the same Postgres database
with row-level security) so the existing inbox (`src/web/inbox`), admin page and
widget keep working unchanged. It does **not** copy the parts of the Node design
that the load test showed to break (see `REQUIREMENTS.md`).

## Layout

```
go/
  cmd/rd/                 main: `rd serve` (default), `rd migrate`, `rd platform-admin`, `rd backfill-analytics`
  internal/core/          config, Postgres pools and tenant transactions, migrations runner,
                          crypto (uuidv7, scrypt, AES-GCM, tokens), JWT, HTTP helpers and
                          validation, ephemeral store (memory or Redis), rate limiter, JSON times
  internal/rt/            socket.io v4 / Engine.IO v4 server (polling + websocket + upgrade),
                          rooms, cross-instance broker (in-memory or Redis pub/sub)
  internal/app/           the domain: one file per Node module (below)
  internal/app/*_test.go  tests against the local Postgres (port 54329)
```

One module, one binary. `internal/app` is a modular monolith like the Node
version: files map one-to-one to Node modules so the two can be compared.

## Node module → Go

| Node (`src/api/...`) | Go | Notes |
|---|---|---|
| `main.ts`, `app.module.ts` | `cmd/rd/main.go`, `app/server.go` | net/http ServeMux (Go 1.22 patterns), static files `/static`, `/inbox`, `/admin`, CORS open (bearer tokens) |
| `config.ts` | `core/config.go` | same env vars; adds `DB_POOL_MAX`, `DB_SYSTEM_POOL_MAX`, `WIDGET_IP_SESSIONS_PER_MINUTE`, `WIDGET_SUB_SESSIONS_PER_MINUTE`, `WIDGET_APP_SESSIONS_PER_MINUTE`, `ANALYTICS_FOLD_INTERVAL_MS`, `MAINTENANCE_INTERVAL_MS` |
| `db/db.service.ts` | `core/db.go` | pgx pools: app (`app_user`, RLS) and system (`app_jobs`). `Tenant()` starts the transaction and sets `app.workspace_id` in one round trip; after-commit hooks |
| `db/migrate.ts` | `core/migrate.go`, `rd migrate` | same `schema_migrations` table and file order; same UTF-8 check and `app_user` password |
| `db/platform-admin.ts` | `rd platform-admin grant/revoke/list` | |
| `common/crypto.ts` | `core/crypto.go` | byte-compatible: scrypt N=16384 r=8 p=1, AES-256-GCM `iv|tag|ct`, uuidv7 |
| `common/http.ts` | `core/httpx.go` | `{error: code}` failures, `invalid_request` with `issues` |
| `common/stores.ts` | `core/store.go` | `Claim`/`Incr`, Redis when `REDIS_URL` is set |
| `common/audit.service.ts`, `audit.controller.ts` | `app/audit.go` | |
| `common/mailer.service.ts` | `app/mailer.go` | console + in-memory, as before |
| `health.controller.ts` | `app/server.go` | `GET /health` |
| `auth/agent-token.ts` | `app/agent.go` | same HS256 token (`iss`, `sub`, `ws`, `role`), so existing browser sessions keep working; role read from DB per request |
| `auth/auth.controller.ts`, `auth.service.ts` | `app/auth.go` | |
| `apps/*` | `app/apps.go` | |
| `identity/identity.service.ts`, `origin.ts`, `widget.controller.ts` | `app/identity.go`, `app/widget.go` | per-identity rate limits (below) |
| `conversations/conversations.service.ts`, `controller`, `mappers.ts` | `app/conversations.go`, `app/inbox.go` | stored last message / reply state, keyset pages |
| `conversations/assignment.service.ts` | `app/assignment.go` | no workspace-wide lock |
| `conversations/state-machine.ts` | `app/statemachine.go` | same tables |
| `conversations/sweeper.service.ts` | `app/jobs.go` | plus session clean-up, partitions, analytics fold |
| `customers/customers.controller.ts` | `app/customers.go` | |
| `tickets/*` | `app/tickets.go` | |
| `workspace/workspace.*`, `business-hours.ts`, `default-reasons.ts` | `app/workspace.go`, `app/businesshours.go` | |
| `workspace/analytics.service.ts`, `dashboard.service.ts` | `app/analytics*.go`, `app/dashboard.go` | read hourly rollups, not raw rows |
| `platform/*` | `app/platform.go` | |
| `realtime/realtime.gateway.ts` | `internal/rt` + `app/realtime.go` | targeted rooms, Redis broker |

## Routes

Every Node route is kept with the same method, path, status codes, body shape
and error codes. All routes below are implemented; every Node test suite has a Go counterpart
in `internal/app/*_test.go` (run `go test ./...` against a local Postgres; see
`env_test.go`).

| Route | Go handler |
|---|---|
| `GET /health` | server.go |
| `POST /v1/auth/signup`, `login`, `switch-workspace`, `verify-email`, `accept-invite` | auth.go |
| `GET /v1/me`, `GET /v1/me/workspaces`, `POST /v1/me/availability` | auth.go |
| `POST /v1/invitations`, `GET /v1/members`, `PATCH/DELETE /v1/members/:userId` | auth.go |
| `GET/POST /v1/apps`, `PATCH /v1/apps/:id`, `POST /v1/apps/:id/keys`, `DELETE /v1/apps/:id/keys/:kid` | apps.go |
| `POST /v1/widget/session`, `POST /v1/widget/logout`, `GET /v1/widget/config` | widget.go, identity.go |
| `GET/POST /v1/widget/conversations`, `GET/POST /v1/widget/conversations/:id/messages`, `POST .../read`, `POST .../rating` | widget.go |
| `GET /v1/conversations`, `GET /v1/conversations/counts`, `GET /v1/conversations/:id` | inbox.go |
| `POST /v1/conversations/:id/messages`, `/status`, `/assign` | conversations.go |
| `PUT/DELETE /v1/conversations/:id/labels/:labelId` | workspace.go |
| `POST/GET /v1/tickets`, `GET/PATCH /v1/tickets/:id`, `POST /v1/tickets/:id/status`, `/notify-customer` | tickets.go |
| `GET/PATCH /v1/customers/:id` | customers.go |
| `GET/PATCH /v1/workspace` | workspace.go |
| `GET/POST /v1/canned-responses`, `PATCH/DELETE /v1/canned-responses/:id` | workspace.go |
| `GET/POST /v1/labels`, `DELETE /v1/labels/:id` | workspace.go |
| `GET/POST /v1/contact-reasons`, `PATCH/DELETE /v1/contact-reasons/:id` | workspace.go |
| `GET /v1/reports/dashboard`, `GET /v1/reports/csat` | dashboard.go, workspace.go |
| `GET /v1/analytics/overview`, `/agents`, `/agents/:id` | analytics.go |
| `GET /v1/audit-logs`, `GET /v1/operator-access-log` | audit.go |
| `POST /v1/platform/login`, `GET /v1/platform/me`, `/accounts`, `DELETE /v1/platform/accounts/:userId` | platform.go |
| `GET/POST /v1/platform/workspaces`, `PATCH /v1/platform/workspaces/:id`, `/team`, `/activity`, invitations, members | platform.go |

Additions (backward compatible): `GET /v1/conversations` accepts `limit`
(1–200, default 200) and `cursor`; the next page's cursor comes back in the
`X-Next-Cursor` header. The body is still a plain array.

## Realtime contract

Path `/rt`, Engine.IO v4 (long-polling, websocket, and polling→websocket
upgrade), socket.io v5 packets on the default namespace. Handshake `auth`:
`sessionToken` (widget) or `agentToken` (agents). Rejected sockets get a
connect followed by a server disconnect, as with Nest. Events:
`message.created`, `conversation.updated`, `conversation.read`,
`conversation.labels`, `csat.created`, `typing`, `ticket.updated`,
`notification`, plus two new small signals: `counts.changed` and
`inbox.changed`. Clients that do not know them ignore them.

Rooms (per instance; the broker carries them across instances):

| Room | Members |
|---|---|
| `customer:<id>`, `session:<id>` | widget sockets (as before) |
| `agent:<userId>` | every inbox tab of that member |
| `conv:<conversationId>` | inbox tabs that opened that conversation (`GET /v1/conversations/:id` subscribes the caller's tabs; each tab keeps its last 20) |
| `ws:<workspaceId>` | all inbox tabs, used **only** for small signals and rare lifecycle events |

## How each requirement is met

### 1. Auto-assign without a workspace-wide lock

`workspace_members.open_count` (migration 017) holds each member's open
conversations. A trigger on `conversations` keeps it right on every insert,
status change and assignee change, whatever code path makes it (agents, timer,
member removal). Assignment picks **one** member:

```sql
select user_id from workspace_members
where is_available and deleted_at is null and ($cap is null or open_count < $cap)
order by open_count, last_assigned_at nulls first, user_id
limit 1 for update skip locked
```

Concurrent new chats skip a member another transaction is assigning to and take
the next least-busy one, so nothing queues behind one lock. A new conversation is
assigned directly (the queue is empty whenever someone has room). When capacity
appears (an agent becomes Available, resolves, is unassigned, the cap is
raised), `fillQueue` drains waiting conversations oldest first with
`for update skip locked` on both sides. Semantics are the same as Node: fewest
open first, ties to whoever got one longest ago, the cap respected, Away
members skipped.

### 2. Targeted live events

`message.created`, `conversation.read`, `typing`, `csat.created` and
`conversation.labels` go to the customer (when visible to them), the
assignee's tabs (`agent:<id>`) and tabs watching that conversation
(`conv:<id>`). Only an **unassigned** conversation's new message also produces a
one-line `inbox.changed` to the workspace. `conversation.updated` (with the full
list row) goes to the workspace only when list membership changes: a new
conversation, a status change or an assignment change; otherwise to assignee
and watchers. `counts.changed` is sent to the workspace when the open or
unassigned totals change.

### 3. Inbox updates in place, paginated, no per-request aggregation

Migration 017 adds to `conversations`: `last_message_body`, `last_sender`,
`last_customer_message_at`, `last_agent_message_at`, `awaiting_since`,
`first_response_by`, `resolved_by`. The write path keeps them current in the
same update that already set `last_message_at`. The list query reads columns
only, ordered by `(last_message_at desc, id desc)` with keyset pagination and
the index `conversations_list_idx (workspace_id, status, last_message_at desc, id desc)`;
"Longest wait" uses `conversations_waiting_idx`. Each event carries the changed
row so a client can patch its list.

### 4. Running counts

Open and unassigned totals live in `conversation_counts`, sharded 16 ways per
workspace so concurrent writers rarely touch the same row; the trigger from (1)
updates them. "Mine" is `workspace_members.open_count`. `GET /v1/conversations/counts`
reads 17 rows instead of counting.

### 5. Daily (hourly) analytics totals

The write path inserts small rows into `analytics_events` (insert only, no hot
rows): new conversation, first reply, later reply, resolve, reopen, transfer,
rating, handled. A job (every 10 s, `ANALYTICS_FOLD_INTERVAL_MS`) folds them
into `analytics_hourly (workspace, hour, agent, app)` with counts, sums and
32-bucket log histograms for response and resolution times, and deletes them;
several instances can fold at once (`for update skip locked`). Reports read the
rollup rows for the period plus the few not-yet-folded events, so a 30-day
report reads about 30×24×agents rows instead of millions of messages.
"Handled" is a rollup counter too: `analytics_handled` keeps one row per
agent and conversation (plus one per conversation for the team), and the
insert that creates it adds a handled event in that hour, so reports never
scan it. Histograms are summed in SQL bucket by bucket (`unnest`), and SLA
breaches of waiting conversations are counted in SQL over a partial index.
Hours make any whole-hour time zone exact (Baghdad UTC+3); medians are read
from the histograms (within one bucket, ≈9%).
Small tables stay live: availability, presence, tickets created, contact reasons.

`rd backfill-analytics` rebuilds rollups from raw history: pages of 2,000
conversations go to 4 workers; each replays its conversations through the same
Go rules as the live path (business-hours timing, SLAs, first replies), sums
the events in memory and upserts rollup rows directly, skipping
`analytics_events` and the fold. Upserts go in key order (as in the fold), so
concurrent writers cannot deadlock. A test checks that the rebuilt report is
identical to the live one. Run it once after migrating, before the server takes
traffic, or let the server do it: on start, `rd serve` runs it by itself in the
background when there are conversations but no analytics rows at all (as right
after migrating from Node; Render's free plan has no shell). An advisory lock
keeps it to one instance; history before the start time is replayed, later
activity is counted live (first replies are shared through `analytics_handled`,
so nothing counts twice). If it fails it logs and leaves the rest running; run
`rd backfill-analytics` then.

Measured on a laptop (local Postgres, `DB_POOL_MAX=20`), 30 days of 25,000
chats a day (750,000 chats, 3 million messages, 30 agents), `tz=Asia/Baghdad`:

| | before | now |
|---|---|---|
| `backfill-analytics` | 4 min 26 s (already in 4 workers; the load test measured 645 s for the old serial code) | 1 min 36 s |
| 30-day `/v1/analytics/overview` | 4.83 s | 0.80 s |
| 30-day `/v1/analytics/agents` | 3.50 s | 0.24 s |
| 7-day overview / agents | 1.87 s / 1.65 s | 0.34 s / 0.07 s |
| today overview / agents | 0.31 s / 0.02 s | 0.27 s / 0.01 s |

The overview's remaining fixed cost is the live "now" block and attention lists.

Benchmark: `RD_ANALYTICS_BENCH=30 go test ./internal/app/ -run AnalyticsAtScale -v -timeout 90m`
seeds that month, times the backfill and the 1/7/30-day reports
(`RD_KEEP_DB=1` keeps the database; `RD_TEST_DB=<name>` reuses it).

Differences from the Node figures, by design: "resolved" counts resolutions not
later reopened (a reopen removes the resolution and adds a reopen); a
conversation's "new" count goes to the agent who first replied; medians are
approximate as above; "handled" counts a conversation in the period of the
agent's first reply in it (a conversation first answered before the period and
answered again inside it is not counted again). The figures are the same for the usual case.

### 6. Rate limits per driver identity

`POST /v1/widget/session` limits, per minute, each identity (`sub` of the signed
token, per app) to `WIDGET_SUB_SESSIONS_PER_MINUTE` (30), each guest token
likewise, and each IP only to `WIDGET_IP_SESSIONS_PER_MINUTE` (default 1,000,
for carrier NAT). The per-app cap is `WIDGET_APP_SESSIONS_PER_MINUTE` (default
100,000). Identity is verified before the per-identity counter, so a forged
`sub` cannot use up a real driver's allowance.

### 7. Data growth

- A maintenance job deletes widget sessions that expired or were revoked more
  than a day ago (`widget_sessions_expiry_idx`).
- `messages` and `conversation_events` become monthly range partitions on
  `created_at` (migration 018). The existing table is attached as the first
  partition (no copy), and the job keeps the next three months created; each
  partition gets row-level security. Idempotency moves to `message_keys`,
  because a unique index on a partitioned table must include the partition key.
- `created_at` indexes on every table a report filters by time.

### 8. Several instances

The broker (`rt.Broker`) publishes every room emit, disconnect order and
"watch" subscription on Redis channel `rd:rt` when `REDIS_URL` is set; each
instance delivers to its local sockets. Online counts (presence, offline email)
use Redis counters. The rate-limit and replay store uses Redis too. Pool sizes are
set by `DB_POOL_MAX` (default 40) and `DB_SYSTEM_POOL_MAX` (default 4): keep
their sum × instances under the Postgres plan's connection limit (or use the
Supabase pooler in session mode).

## Compatibility notes

- Migrations 017+ change the schema in ways the Node server does not expect
  (partitioned `messages`, idempotency in `message_keys`). Once they are applied
  the database belongs to the Go server: do not run the Node server or its
  migrator against it again.
- `attachments` loses its foreign key to `messages` (a partitioned table can
  only be referenced through its partition key). Nothing writes attachments yet.
- Times are serialised like JavaScript `Date` (`2026-12-08T10:00:00.123Z`).
- `typing` goes to the tabs that opened the conversation and to its
  assignee, not to every inbox tab in the workspace (requirement 2). The inbox
  opens a conversation before showing its typing indicator, so nothing visible
  changes.
- Analytics read hourly rollups (`analytics_hourly`) plus events not yet folded,
  so figures are exact for counts and sums, while medians are approximate
  (histogram buckets) and ranges are cut at whole local hours. After migrating
  an existing database run `rd backfill-analytics` once to build the rollups
  from history.
- The dashboard's "awaiting reply" counts conversations with `awaiting_since`
  set, so an automatic away reply no longer hides a waiting customer.

## Deploying (Render)

`Dockerfile` (repository root) builds the web assets with Node (`npm run
build`, only `dist/web` is kept), builds a static `rd` with Go, and ships both
in `gcr.io/distroless/static-debian12:nonroot`: `/app/rd`, `/app/web`
(`WEB_DIR`), `/app/migrations` (`MIGRATIONS_DIR`, for `rd migrate`). It runs
`rd serve` on `$PORT`; Render checks `/health`. `.dockerignore` keeps `.env*`,
`.git`, `node_modules` and local data out of the build. `render.yaml` uses
`runtime: docker` with the same service, secrets and env vars as before, plus
`DB_POOL_MAX=15` and `DB_SYSTEM_POOL_MAX=3` (Supabase session pooler, 60
connections). `rd serve` does not migrate: apply migrations separately with the
owner's login (`rd migrate` with `DATABASE_URL_MIGRATE`).
