# Go-live plan: switching RD from Node to Go

> **Switched on 2026-12-08 at about 02:03 UTC.**
> - Live runs Go: commit b48d0b0, Docker on the same Render service and URL.
> - Migrations 017–019 are applied. The pre-switch backup is in schema `backup_20261208` in the live database.
> - Auto-Deploy is Off.
> - Automatic checks passed:
>   - `/health`, `/inbox` and both scripts are served;
>   - an existing ATaxi agent token is accepted;
>   - old chats, tickets, counts and analytics show;
>   - the first-start backfill ran.
> - Checks by hand passed too:
>   - a message from the Mirsal test website;
>   - a message from the ATaxi driver app on a phone;
>   - a reply from the inbox reaching the phone.

Written 2026-12-08. The Go code is on branch `claude/go-backend-4c02a1` (pushed, latest commit 2e80dcd).
- It runs on the staging service.
- It is not merged into `master`, and live is untouched.
- The rollback script `ops/rollback-go-to-node.sql` is written and tested, but not committed yet.

## Where things stand

- **Go meets every load-test target:** 800 messages/s, about 17 KB per connected driver, and a 30-day report in under 1 s.
- **The switch was rehearsed locally:** the current Node server wrote real data, then Go took over the same database with the same secrets. All 18 checks passed:
  - signed-in agents stay signed in, and passwords Node hashed still work;
  - driver and guest sessions carry over, and the signing keys Node encrypted still verify drivers;
  - old chats, labels, tickets and contact reasons all show, and running counts and analytics are correct;
  - live sockets work, and `/inbox`, `/static/widget.js` and `/static/inbox.js` are served.

  The inbox page itself also worked against Go in a browser (chat history, label, ticket, Analytics), with no console errors.
- **The live database is tiny:** 13 MB, 6 workspaces, 9 chats, 59 messages, last migration 016. Migrating it takes seconds.

## Going back is possible

Migrations 017–019 change the database in ways the Node server cannot read: `messages` becomes partitioned, and new triggers and tables are added. **`ops/rollback-go-to-node.sql` (Go branch) undoes them and keeps every chat, message and event, including those Go wrote after the switch.** It drops only what Go added: running counts, analytics rollups, message keys, and extra indexes and grants.

Tested on staging on 2026-12-08:
- Test rows were dated January 2027, so they sat in Go's new month partitions.
- The script ran in one transaction.
- All 64 messages and 60 events were back in the plain tables, including the January ones.
- The layout matched live at 016 on columns, indexes, constraints, policies, functions, triggers and row security.
- Grants matched too, apart from one grant that was added only on staging.
- Then 017–019 were applied again to put staging back in the Go layout.

## Still to do before the switch

1. **Container build for Render: done in a54f67e.**
   - A `Dockerfile` with three stages: Node builds `dist/web`, Go builds a static `rd`, and a small non-root distroless image holds both.
   - `.dockerignore` keeps out `.env*`, `.git`, `node_modules`.
   - `render.yaml` now says `runtime: docker`.
   - Render lets an existing service change runtime (Settings → Build → Edit Source → Runtime, or a Blueprint sync). So **the same service and URL stay**, and Mirsal's site and the ATaxi app need no change.
   - Not built yet (no Docker on this PC). Render's build in step 3 is its first real test.
2. **First-start backfill: done in a54f67e.**
   - `rd serve` builds the analytics rollups by itself when they are empty, under a lock so only one instance does it.
   - Rehearsed: Node data, then Go migrations only, then `rd serve` in production mode with the Render pool settings. The log said "first-start backfill rebuilt 2 conversations in 195ms", and all 18 checks passed.
3. **Staging run on real hosting.** Before touching live, run the Go container on:
   - a second free Render service (e.g. `support-platform-go`);
   - a staging Supabase project holding a copy of the live data.

   This tests the Docker build, the Supabase pooler and the secrets on real hosting. The copy also serves as the backup for the switch.

   **Done (2026-12-08): 21 of 21 checks pass on `https://support-platform-go.onrender.com`.**
   - Set-up:
     - `RD Staging` (Supabase) holds an exact copy of live: 23 tables, with row counts and checksums matching.
     - Migrations 017–019 are applied to staging.
     - The Render service `support-platform-go` is created; its Docker image built in about 1 minute.
     - On its first start it rebuilt the analytics by itself and uses 4 database connections.
   - What the checks covered:
     - Copied data: the ATaxi agent sees the old chats, messages, tickets #1 and #2, the counts and the analytics.
     - A new flow: sign-up and sign-in, then an app with a signing key and a driver signed in with an identity token. The driver's chat is auto-assigned; the reply reaches the driver's socket live in about 0.3 s; the chat is resolved and analytics count it.
     - `/inbox` and both scripts are served.
   - Two bugs found on staging, both fixed and tested on the Go branch:
     - **Go would not start with live's database address.** The address ends in `sslmode=no-verify`, a setting only Node understands. Go now reads it as encrypted without a certificate check, which is what Node does.
     - **A first start stopped halfway left analytics without their history for good.** New migration 019 records when the rebuild finished. A start without that record clears any partial rows and rebuilds.
4. **Database connection settings.** Live Postgres allows 60 connections, and the app connects through the Supabase pooler in session mode (port 5432). Set `DB_POOL_MAX=15` and `DB_SYSTEM_POOL_MAX=3` on Render, so the app's 18 connections stay well within that limit.

## The switch (about 20 minutes, of which about 3 are a break)

**When:** any time you can watch for half an hour. Live has only test traffic (59 messages, the last on 6 December), so there is no busy hour to avoid. Agree a time with Mirsal and ATaxi.

**Who does what:**
- Claude does the database steps and the checks.
- Claude does the Render clicks in your Chrome, while you watch.
- You give the go-ahead at the start of the switch.

The live Render service is `support-platform`: Node, branch `master`, start command `npm start`, Auto-Deploy "On Commit".

**Before the break (nothing changes for users yet)**

1. **Render → support-platform → Settings → Auto-Deploy: Off.**
   - Otherwise pushing to `master` starts a Node build of the Go code straight away.
2. **Merge the Go branch into `master` and push.**
   - Nothing is deployed, because Auto-Deploy is off.
3. **Render → Settings, change the build:**
   - Runtime: **Docker**. Dockerfile path `./Dockerfile`, no build or start command.
   - Health Check Path: `/health`.
   - Environment: add `DB_POOL_MAX=15` and `DB_SYSTEM_POOL_MAX=3`. Everything else stays as it is: `DATABASE_URL` with `sslmode=no-verify` now works for Go too.
   - Save without deploying.
4. **Backup inside the live database:** copy all 23 tables into a schema called `backup_20261208` (or the switch date) and check the row counts. This takes seconds, needs no extra tools, and is a second safety net next to the rollback script.

**The break (about 3 minutes)**

5. Apply migrations **017, 018 and 019** to the live database in one go, recording them in `schema_migrations`.
   - From here Node can't save messages, until Go is up.
6. **Render → Manual Deploy → Deploy latest commit.**
   - The Docker build took about 1 minute on staging.
   - Render switches traffic only once `/health` answers. Then Go rebuilds the analytics history by itself; for live data that takes well under a second.

   The migrations run first on purpose: if Go started on a database that wasn't migrated, it would fail its health check and the deploy would stop.

**Checks (about 10 minutes)**

7. The staging check script, pointed at live:
   - `/health` answers;
   - the inbox loads and you can sign in;
   - old ATaxi chats, tickets #1 and #2, the counts and Analytics show;
   - `analytics_state` has its row.
8. By hand:
   - a test message from the Mirsal test website arrives;
   - a message from the ATaxi driver app on a phone arrives;
   - a reply from the inbox reaches the phone.

**If a check fails and can't be fixed within about 30 minutes: roll back (about 5 minutes)**

1. Run `ops/rollback-go-to-node.sql` on the live database. Everything written since the switch is kept.
2. Render → Settings: Runtime back to **Node**, start command `npm start`, then Manual Deploy of commit **750786b** (the last Node commit).
3. Check that the inbox and a driver message work on Node, then look at what failed on staging.

## After the switch

- Watch Render logs and Supabase for a day.
- Turn Auto-Deploy back on, if you want pushes to `master` to deploy by themselves.
- Once confident:
  - delete the staging service and project, and `Desktop\rd-staging-render.env`;
  - drop the `backup_…` schema from live.
- Before connecting the 500,000 ATaxi drivers, a few things are decisions for you, since they cost money:
  - Supabase Pro: 8 GB of storage and daily backups; a month of traffic is about 2.6 GB;
  - a paid Render instance: the free one sleeps and has little CPU;
  - Redis, only if more than one server instance is needed.

## Needs your OK

- The switch date and time.
- On the day:
  - committing the rollback script to the Go branch;
  - merging and pushing to `master`;
  - the Render changes;
  - applying the migrations to the live database.
