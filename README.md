# Support Platform: Phase 1 pilot MVP

An embeddable customer-support platform: a chat widget for your customers' apps,
an agent inbox, and tickets linked to conversations. Built from the design docs
(roadmap, database schema, state machine, identity token flow, build plan).

## Features

- **Widget:** chat from inside the host app, as a guest or as a signed-in customer; online or away status; typing indicator; "Seen" receipts; a 1–5 star rating after a conversation is resolved.
- **Agent inbox:** three-pane layout (conversation list, thread, contact panel); views for my open, unassigned, all open, waiting, resolved and closed conversations, with counts; sort by latest activity or longest wait; filter by app and label; activity lines in the thread (resolved, reopened, assigned, labelled); delivery and "Seen" ticks; Reply and Private note tabs, Enter to send and Shift+Enter for a new line; contact details agents can edit, plus the customer's language and time zone; previous conversations; right-to-left text for Arabic and other scripts;
  conversations with status, assignment and internal notes; saved replies (type `/shortcut` then Tab, with `{{customer.name}}`, `{{customer.email}}` and `{{agent.name}}` filled in); labels with a label filter; typing indicators and read receipts; tickets linked to conversations.
- **Settings:** greeting, away message, business hours in the workspace's time zone, ratings on or off, saved replies, labels, apps and signing keys, team invites, audit log, and a satisfaction report (percent satisfied, average, recent comments).
- **Automatic away reply:** outside business hours or when no agent is available, the customer gets the away message, at most once every 12 hours per conversation.

## Run it locally

Requires Node.js 22 or later. No Docker or database install is needed: a real
PostgreSQL 17 runs from an npm package.

```
npm install
npm run db:start          # terminal 1: PostgreSQL on port 54329, data in .pgdata/
npm run dev               # terminal 2: build, migrate, start the API on port 3000
npm run demo:seed         # once: creates a demo workspace and app
npm run demo:host         # terminal 3: a demo customer website on port 4000
```

Then open:

- **Agent inbox:** http://localhost:3000/inbox (sign in as `owner@demo.test` / `demo-password-123`)
- **Demo website with the widget:** http://localhost:4000 (sign in as Alice or Bob, or chat as a guest)

## Tests

```
npm test
```

Each test file starts its own throwaway PostgreSQL. The suite covers:

- **Tenant isolation:** every table with a `workspace_id` has forced row-level security; the app's database role cannot read or write another workspace; agents cannot open other workspaces' conversations.
- **Identity checks:** unknown app, disallowed origin (with the detail in the audit log), `alg: none`, wrong secret, wrong audience, missing `jti`, expired tokens, lifetimes over 10 minutes, token reuse, guest merge (once only), logout, key rotation and revocation, require-identity apps, rate limiting.
- **Messaging:** idempotent retries, real-time delivery over WebSockets, internal notes never reaching customers, offline email.
- **State machine:** customer replies reopen, disallowed moves are refused, ticket notes in conversations, the "resolve the conversation too?" prompt, timers, and linked conversations after closing.
- **Agent essentials:** business-hours time zones, away replies, saved replies and their permissions, labels across workspaces, rating rules and the report, read receipts, and typing that only reaches people allowed to see the conversation.

## Layout

| Path | What it is |
| --- | --- |
| `migrations/` | SQL migrations: schema, row-level security policies, lookup functions, grants |
| `src/api/` | NestJS modular monolith: `auth`, `apps`, `identity`, `conversations`, `tickets`, `realtime`, `common`, `db` |
| `src/api/conversations/state-machine.ts` | The only list of allowed status moves |
| `src/web/widget/` | Embeddable widget (shadow DOM, about 16 KB gzipped) |
| `src/web/inbox/` | Agent inbox (plain TypeScript, no framework) |
| `examples/host-app/` | Demo customer website that signs identity tokens |
| `src/test/` | Integration tests |

The database must use UTF-8 so messages in any language can be stored; migrations refuse to run otherwise. The local database script creates it that way.

## Configuration

Development uses safe defaults. With `NODE_ENV=production`, these are required:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Connection as `app_user` (row-level security applies) |
| `DATABASE_URL_SYSTEM` | Connection for timer sweeps; bypasses row-level security (on Supabase, the limited `app_jobs` role) |
| `DATABASE_URL_MIGRATE` | Optional: owner connection for migrations; defaults to `DATABASE_URL_SYSTEM` |
| `APP_DB_PASSWORD` | Password set on `app_user` by the migration runner |
| `AGENT_JWT_SECRET` | Signs agent login tokens |
| `SECRET_ENCRYPTION_KEY` | 32 bytes, base64; encrypts app signing secrets at rest |
| `REDIS_URL` | Optional: shares WebSocket events and replay protection across instances |
| `PUBLIC_URL`, `PORT` | Links in emails; listening port |
| `DATABASE_CA_FILE` | Optional: CA certificate for the database; when set, TLS is required and verified |

## Run against Supabase

The same schema runs on a hosted Supabase project. Supabase publishes the `public` schema through its automatic REST API; migration `004_close_hosted_api_roles.sql` removes every grant from its `anon`, `authenticated` and `service_role` roles, so the database is reachable only through this API as `app_user`. Supabase's table list will still say `users` and `schema_migrations` have no row-level security. That is expected: no API role can read them.

1. Copy `.env.example` to `.env` and fill it in. Use the **session pooler** (port 5432); the user name is `app_user.<project-ref>` or `postgres.<project-ref>`.
2. For certificate checking, download the CA from Supabase (Project Settings > Database > SSL Configuration) and set `DATABASE_CA_FILE`. Without it, `sslmode=no-verify` still encrypts the connection but does not check the server.
3. Run:

```
npm run build
npm run migrate:env
npm run start:env
```

`migrate:env` applies any new migrations with `DATABASE_URL_MIGRATE` (the `postgres` owner) and sets the `app_user` password from `APP_DB_PASSWORD`. The running app never needs the owner's password: background sweeps use the `app_jobs` role (migration 006), which can see every workspace but only update conversations and tickets and record their events.

On Render the service runs `npm start` only; apply new migrations from your machine with `npm run migrate:env` before deploying code that needs them. Plain `npm run dev`, `npm start` and `npm test` ignore `.env` and keep using the local database.

## Not built yet

These are in the Phase 1 plan but not in this code:

- **Email provider:** emails (verification, invites, offline replies) print to the console until one is chosen.
- **Attachments:** the table exists; upload and storage endpoints do not.
- **Operator console:** the access-log table exists; the super-admin screens do not.
- **Mobile SDKs:** the API supports mobile apps; the iOS and Android SDKs are Phase 2.
- **Background job queue:** side effects run in-process after commit; BullMQ comes with Phase 2 webhooks.
- **Production deployment:** no Dockerfile, CI pipeline or hosting setup yet (cloud provider is undecided).
