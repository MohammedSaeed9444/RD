# Requirements for the Go backend, from the load test (2026-12-07)

The current Node platform was load-tested locally (12-core PC, database on the same machine, so these are best-case numbers).
The target is 500,000 drivers and over 100,000 messages a day (about 1–2 a second on average, perhaps 20 at peak).
Raw speed is not the problem; the limits below come from the design, so the Go version must not copy it.

## What the test measured

| Area | Current behaviour |
|---|---|
| Message rate | Fine up to 200 messages/s (p95 under 30 ms). Collapses above that: 300/s gives about 160/s with 7 s delays, and 400/s or more gives about 100/s with 20–30 s delays. |
| Connected drivers | 10,000 sockets, no failures, about 12 KB each, 5% of one core when idle. Not a problem. |
| New sessions | Hard-coded cap of 3,000 new widget sessions per minute per app (`identity.service.ts`, `RATE_LIMIT_PER_MINUTE * 100`). |
| Shared mobile IP | 30 sessions per IP per minute: 30 of 60 drivers behind one carrier address were refused (429). |
| Open inboxes | Every event goes to every agent (room `ws:<workspaceId>`), and each one makes every open inbox reload the list and the counts. With 30 agents at 20 msg/s, driver messages slowed from 30 ms to 3 s (p95). The 150 ms debounce means the list never refreshes when events arrive faster than that. |
| Inbox list | "Mine": 7 ms. "All open" and "Unassigned": 200–290 ms at 22,000 open chats, because the last message and reply state are computed for every open chat before sorting. Grows linearly. |
| Storage | One month (773,000 chats, 3.07 million messages) = 2.56 GB, about 30 GB a year. `widget_sessions` gets a row per session and is never cleaned up. |
| Analytics | A one-day report on a month of data did not finish in 5 minutes. The "conversations active in the period" query ORs `IN` subqueries over unindexed `messages.created_at` / `conversation_events.created_at`, so the planner checks 773k conversations against 625k events one by one. Rewritten as a UNION it still takes 1–15 s, because every report is recalculated from raw messages. |

## Root causes

1. **Auto-assign takes a lock on every available agent.** `select ... from workspace_members where is_available ... for update` runs for each new chat, so all new chats wait in one line and the 20-connection pool fills with waiters. This is the 200/s ceiling and the collapse.
2. **Live updates go to the whole workspace**, not to the agent concerned.
3. **The inbox reloads the whole list** on every event instead of updating in place.
4. **Analytics recomputes from raw rows** on every request.
5. **Rate limits count by IP**, not by driver.

## What the Go version needs

1. **Auto-assign without a workspace-wide lock.** For example, a single round-robin pointer row per workspace, or `select ... for update skip locked limit 1` on the chosen agent, with open counts kept as a column instead of being recounted.
2. **Targeted live events.** Send each event to the assignee and to agents who have that chat open. Send only small "unassigned changed" and "counts changed" signals to the workspace.
3. **Inbox updates in place.** Events carry the changed conversation row, so the client patches its list without reloading. The list is paginated (keyset on `last_message_at, id`), and the last message and reply state are stored on the conversation row, not computed per request.
4. **Running counts** (mine / unassigned / all) maintained on write, not counted per request.
5. **Daily analytics totals.** A rollup table per workspace / agent / day, updated by the write path or a short job. Reports read the rollups, plus today's live rows only.
6. **Rate limits per driver identity** (the identity token's `sub` per app), with a much higher per-IP ceiling for carrier NAT. Make the per-app cap configurable.
7. **Data growth:** delete expired `widget_sessions`, index `created_at` where time ranges are queried, and partition `messages` and `conversation_events` by month.
8. **More than one instance:** a Redis (or equivalent) pub/sub for sockets, and enough database connections for the pool, sized to the Postgres plan.

## Target to beat

- At least 200 messages/s sustained with p95 under 100 ms, and slow down gracefully above that instead of collapsing.
- 10,000+ connected drivers per instance.
- 30 agents online at 50 msg/s without driver messages slowing.
- A 30-day analytics report in under 2 seconds on 3 million messages.

The load-test scripts (Node) are in the original session's scratchpad. The scenarios to repeat are setup, message ramp, sockets, open inboxes, shared IP, a 30-day seed, and analytics timing.
