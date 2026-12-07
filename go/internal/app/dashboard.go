package app

import (
	"fmt"
	"math"
	"net/http"
	"time"

	"rd/internal/core"
)

// The team leader's dashboard: right now, the period against the one before,
// contact reasons, each agent, and the chats that need attention. Period figures
// come from the hourly rollups; "right now" from running counts and stored columns.

const attentionMinutes = 5

func secondsOf(v *float64) any {
	if v == nil {
		return nil
	}
	return int64(math.Round(*v))
}

func (a *App) dashNow(tx *core.Tx) (map[string]any, error) {
	var open, unassigned, awaiting int64
	var longest *float64
	if err := tx.QueryRow(`select
	    coalesce((select sum(open_all) from conversation_counts), 0)::bigint,
	    coalesce((select sum(open_unassigned) from conversation_counts), 0)::bigint,
	    (select count(*) from conversations where status = 'open' and awaiting_since is not null),
	    (select extract(epoch from now() - min(last_customer_message_at))::float8 from conversations where status = 'open' and awaiting_since is not null)`).
		Scan(&open, &unassigned, &awaiting, &longest); err != nil {
		return nil, err
	}
	rows, err := core.Rows(tx, `select u.id, u.name, wm.role::text as role, wm.is_available, wm.open_count
	  from workspace_members wm join users u on u.id = wm.user_id
	  where wm.deleted_at is null order by wm.is_available desc, lower(u.name)`)
	if err != nil {
		return nil, err
	}
	team := make([]map[string]any, len(rows))
	for i, m := range rows {
		team[i] = map[string]any{"id": m["id"], "name": m["name"], "role": m["role"], "available": m["is_available"], "openNow": m["open_count"], "availableTodaySeconds": 0}
	}
	return map[string]any{"open": open, "unassigned": unassigned, "awaitingReply": awaiting, "longestWaitSeconds": secondsOf(longest), "team": team}, nil
}

func dashAttention(tx *core.Tx, days int) (map[string]any, error) {
	label := func(r map[string]any) string {
		name, _ := r["name"].(string)
		kind, _ := r["kind"].(string)
		if r["name"] == nil {
			return customerLabel(nil, kind)
		}
		return name
	}
	unassigned, err := core.Rows(tx, `select c.id, c.created_at, cu.name, cu.kind::text as kind,
	    (select m.body from messages m where m.conversation_id = c.id and m.sender_type = 'customer' and m.deleted_at is null order by m.created_at desc, m.id desc limit 1) as preview
	  from conversations c join customers cu on cu.id = c.customer_id
	  where c.status = 'open' and c.assignee_id is null and c.created_at < now() - make_interval(mins => $1)
	  order by c.created_at limit 10`, attentionMinutes)
	if err != nil {
		return nil, err
	}
	noReply, err := core.Rows(tx, `select c.id, c.assignee_id, cu.name, cu.kind::text as kind, c.last_customer_message_at as since,
	    (select m.body from messages m where m.conversation_id = c.id and m.sender_type = 'customer' and m.deleted_at is null order by m.created_at desc, m.id desc limit 1) as preview
	  from conversations c join customers cu on cu.id = c.customer_id
	  where c.status = 'open' and c.awaiting_since is not null and c.last_customer_message_at < now() - make_interval(mins => $1)
	  order by c.last_customer_message_at limit 10`, attentionMinutes)
	if err != nil {
		return nil, err
	}
	low, err := core.Rows(tx, `select s.conversation_id, s.rating, s.comment, s.assignee_id, s.created_at, cu.name, cu.kind::text as kind
	  from csat_responses s join customers cu on cu.id = s.customer_id
	  where s.rating <= 2 and s.created_at > now() - make_interval(days => $1)
	  order by s.created_at desc limit 10`, days)
	if err != nil {
		return nil, err
	}
	u := make([]map[string]any, len(unassigned))
	for i, r := range unassigned {
		u[i] = map[string]any{"conversationId": r["id"], "customer": label(r), "since": r["created_at"], "preview": r["preview"]}
	}
	n := make([]map[string]any, len(noReply))
	for i, r := range noReply {
		n[i] = map[string]any{"conversationId": r["id"], "customer": label(r), "assigneeId": r["assignee_id"], "since": r["since"], "preview": r["preview"]}
	}
	l := make([]map[string]any, len(low))
	for i, r := range low {
		l[i] = map[string]any{"conversationId": r["conversation_id"], "customer": label(r), "rating": r["rating"], "comment": r["comment"],
			"assigneeId": r["assignee_id"], "createdAt": r["created_at"]}
	}
	return map[string]any{"unassigned": u, "noReply": n, "lowRatings": l}, nil
}

// dashboard: ?days=1|7|30&tz=Area/City. Periods are whole hours ending now.
func (a *App) dashboard(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	q := core.Query(r)
	days := q.Int("days", 1, 30, false, false, true)
	if days != nil && *days != 1 && *days != 7 && *days != 30 {
		q.Fail("days", "use 1, 7 or 30")
	}
	tz, _ := validTZ(q, "tz")
	if err := q.Err(); err != nil {
		return nil, err
	}
	d := 7
	if days != nil {
		d = int(*days)
	}
	now := time.Now()
	span := time.Duration(d) * 24 * time.Hour
	cur := window{from: now.Add(-span), to: now}
	prev := window{from: now.Add(-2 * span), to: now.Add(-span)}
	var out map[string]any
	err := a.DB.TenantSnapshot(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		c := &anContext{p: &period{TZ: "UTC"}}
		var hours []byte
		var fr, res int64
		if err := tx.QueryRow(`select business_hours, sla_first_response_minutes, sla_resolution_minutes from workspaces`).Scan(&hours, &fr, &res); err != nil {
			return err
		}
		c.hours, c.firstTarget, c.resTarget = loadBusinessHours(hours), fr*60, res*60
		fc, err := a.figures(tx, c, cur, nil)
		if err != nil {
			return err
		}
		fp, err := a.figures(tx, c, prev, nil)
		if err != nil {
			return err
		}
		nowFig, err := a.dashNow(tx)
		if err != nil {
			return err
		}
		reasons, err := core.Rows(tx, `select r.id, r.name, r.archived_at is not null as archived,
		    count(c.id) filter (where c.resolved_at > now() - make_interval(days => $1))::int as current,
		    count(c.id) filter (where c.resolved_at <= now() - make_interval(days => $1))::int as previous
		  from contact_reasons r left join conversations c on c.contact_reason_id = r.id and c.resolved_at > now() - make_interval(days => $1 * 2)
		  group by r.id order by current desc, lower(r.name)`, d)
		if err != nil {
			return err
		}
		rs := []map[string]any{}
		for _, x := range reasons {
			if x["archived"] == true && fmt.Sprint(x["current"]) == "0" && fmt.Sprint(x["previous"]) == "0" {
				continue
			}
			rs = append(rs, map[string]any{"id": x["id"], "name": x["name"], "archived": x["archived"], "count": x["current"], "previousCount": x["previous"]})
		}
		att, err := dashAttention(tx, d)
		if err != nil {
			return err
		}
		// Time switched to Available, today (local midnight) and in the period.
		avRows, err := tx.Query(`with bounds as (
		    select (date_trunc('day', now() at time zone $2) at time zone $2) as today, now() - make_interval(days => $1) as period),
		  stretches as (
		    select user_id, available, created_at as starts,
		      lead(created_at, 1, now()) over (partition by user_id order by created_at, id) as ends
		    from member_availability_events)
		  select s.user_id::text,
		    coalesce(sum(extract(epoch from s.ends - greatest(s.starts, b.today))) filter (where s.available and s.ends > b.today), 0)::float8,
		    coalesce(sum(extract(epoch from s.ends - greatest(s.starts, b.period))) filter (where s.available and s.ends > b.period), 0)::float8
		  from stretches s, bounds b group by s.user_id`, d, tz)
		if err != nil {
			return err
		}
		today, inPeriod := map[string]int64{}, map[string]int64{}
		for avRows.Next() {
			var u string
			var t, p float64
			if err := avRows.Scan(&u, &t, &p); err != nil {
				avRows.Close()
				return err
			}
			today[u], inPeriod[u] = int64(math.Round(t)), int64(math.Round(p))
		}
		avRows.Close()
		var todayStart time.Time
		var since *time.Time
		if err := tx.QueryRow(`select (date_trunc('day', now() at time zone $1) at time zone $1), (select min(created_at) from member_availability_events)`, tz).
			Scan(&todayStart, &since); err != nil {
			return err
		}
		for _, m := range nowFig["team"].([]map[string]any) {
			m["availableTodaySeconds"] = today[m["id"].(string)]
		}
		members, err := core.Rows(tx, `select u.id, u.name, wm.role::text as role, wm.is_available, wm.open_count
		  from workspace_members wm join users u on u.id = wm.user_id where wm.deleted_at is null order by lower(u.name)`)
		if err != nil {
			return err
		}
		agents := make([]map[string]any, len(members))
		for i, m := range members {
			id := m["id"].(string)
			g := fc.sum(id)
			agents[i] = map[string]any{"id": id, "name": m["name"], "role": m["role"], "available": m["is_available"],
				"handled": fc.handled[id], "resolved": g.Resolves, "firstResponseSeconds": median(g.FRH),
				"ratingAverage": ratingAvg(g.RatingSum, g.Ratings), "ratings": g.Ratings, "openNow": m["open_count"],
				"availableSeconds": inPeriod[id]}
		}
		period := func(f *figures) map[string]any {
			g := f.sum(zeroUUID)
			return map[string]any{"newConversations": g.New, "resolved": g.Resolves, "firstResponseSeconds": median(g.FRH),
				"resolutionSeconds": median(g.ResH), "ratings": g.Ratings, "ratingAverage": ratingAvg(g.RatingSum, g.Ratings),
				"satisfiedPercent": percent(g.Satisfied, g.Ratings)}
		}
		out = map[string]any{
			"days": d, "generatedAt": iso(time.Now()), "attentionMinutes": attentionMinutes,
			"todayStartedAt": iso(todayStart), "availabilityTrackedSince": core.T(since),
			"now": nowFig, "current": period(fc), "previous": period(fp), "reasons": rs, "agents": agents, "attention": att,
		}
		return nil
	})
	return out, err
}
