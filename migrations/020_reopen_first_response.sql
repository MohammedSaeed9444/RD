-- A customer who writes after a conversation was resolved starts a new cycle:
-- the conversation shows as not answered, and the team's next reply counts as a
-- first response, timed from that message. reopened_at is that message's time
-- (null: never reopened, the cycle started with the conversation).
alter table conversations add column reopened_at timestamptz;
