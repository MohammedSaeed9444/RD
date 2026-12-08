package app

import (
	"context"
	"math"
	"net/http"
	"regexp"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"

	"rd/internal/core"
)

// Performance analytics read the hourly rollups (analytics_hourly), the events
// not folded into them yet, and the distinct "handled" rows. Nothing here reads
// messages in bulk, so a 30-day report costs the same with 3M messages as 3k.
//
// Credit rules (same as the Node service):
//   - First response: whoever sent the first reply, in the hour the conversation started.
//   - Later replies: whoever sent each, timed from the earliest customer message it answers.
//   - Handled: distinct conversations someone replied in.
//   - Resolved: whoever resolved it (the assignee when the system did); a resolution
//     the customer reopens is taken back and counted as reopened.
//   - Ratings: the person assigned when the customer rated.

// ------------------------------------------------------------------ aggregates

type agg struct {
	New, FR, FRSum, NR, NRSum, Res, ResSum, Resolves, Reopened             int64
	FSMet, FSMeas, RSMet, RSMeas, TIn, TOut, Ratings, RatingSum, Satisfied int64
	// Conversations handled (first replied): HA counts for an agent row, HT for
	// the team row. Agent events also reach the team aggregate, so the team
	// figure must come from HT, never HA.
	HA, HT         int64
	FRH, NRH, ResH []int64
}

func newAgg() *agg {
	return &agg{FRH: make([]int64, histSize), NRH: make([]int64, histSize), ResH: make([]int64, histSize)}
}

// apply adds one analytics event.
func (g *agg) apply(kind int, value int64, seconds *int64) {
	var s int64
	if seconds != nil {
		s = *seconds
	}
	switch kind {
	case evNew:
		g.New += value
	case evFirstResponse:
		g.FR += value
		g.FRSum += value * s
		g.FRH[histBucket(s)] += value
	case evNextResponse:
		g.NR += value
		g.NRSum += value * s
		g.NRH[histBucket(s)] += value
	case evResolved:
		g.Res += value
		g.ResSum += value * s
		g.ResH[histBucket(s)] += value
	case evResolve:
		g.Resolves += value
	case evReopened:
		g.Reopened += value
	case evTransferOut:
		g.TOut += value
	case evTransferIn:
		g.TIn += value
	case evRating:
		g.Ratings += value
		g.RatingSum += value * s
		if s >= 4 {
			g.Satisfied += value
		}
	case evFirstSLA:
		g.FSMeas += value
		g.FSMet += value * s
	case evResolutionSLA:
		g.RSMeas += value
		g.RSMet += value * s
	case evHandled:
		g.HA += value
	case evHandledTeam:
		g.HT += value
	}
}

// handled is the conversations handled for a rollup row of this agent.
func (g *agg) handled(agent string) int64 {
	if agent == zeroUUID {
		return g.HT
	}
	return g.HA
}

func addHist(dst, src []int64) {
	for i := 0; i < len(src) && i < len(dst); i++ {
		dst[i] += src[i]
	}
}

func (g *agg) merge(o *agg) {
	g.New += o.New
	g.FR += o.FR
	g.FRSum += o.FRSum
	g.NR += o.NR
	g.NRSum += o.NRSum
	g.Res += o.Res
	g.ResSum += o.ResSum
	g.Resolves += o.Resolves
	g.Reopened += o.Reopened
	g.FSMet += o.FSMet
	g.FSMeas += o.FSMeas
	g.RSMet += o.RSMet
	g.RSMeas += o.RSMeas
	g.TIn += o.TIn
	g.TOut += o.TOut
	g.Ratings += o.Ratings
	g.RatingSum += o.RatingSum
	g.Satisfied += o.Satisfied
	g.HA += o.HA
	g.HT += o.HT
	addHist(g.FRH, o.FRH)
	addHist(g.NRH, o.NRH)
	addHist(g.ResH, o.ResH)
}

func hist32(h []int64) []int32 {
	last := -1
	for i, v := range h {
		if v != 0 {
			last = i
		}
	}
	out := make([]int32, last+1)
	for i := 0; i <= last; i++ {
		out[i] = int32(h[i])
	}
	return out
}

func hist64(h []int32) []int64 {
	out := make([]int64, histSize)
	for i, v := range h {
		if i < histSize {
			out[i] = int64(v)
		}
	}
	return out
}

// ------------------------------------------------------------------ fold

type foldKey struct {
	ws, app, agent string
	hour           time.Time
}

// foldGroups sums events by rollup row: every event counts for the team row,
// and for its agent's row when it has one.
type foldGroups map[foldKey]*agg

func (fg foldGroups) add(ws string, hour time.Time, app string, agent *string, kind int, value int64, secs *int64) {
	k := foldKey{ws: ws, hour: hour, app: app, agent: zeroUUID}
	fg.get(k).apply(kind, value, secs)
	if agent != nil {
		k.agent = *agent
		fg.get(k).apply(kind, value, secs)
	}
}

func (fg foldGroups) get(k foldKey) *agg {
	g := fg[k]
	if g == nil {
		g = newAgg()
		fg[k] = g
	}
	return g
}

// upsertHourly adds the groups to analytics_hourly, in key order: concurrent
// writers (several instances folding, the backfill's workers) then lock shared
// rows in the same order and cannot deadlock.
func upsertHourly(tx *core.Tx, groups foldGroups) error {
	if len(groups) == 0 {
		return nil
	}
	keys := make([]foldKey, 0, len(groups))
	for k := range groups {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		a, b := keys[i], keys[j]
		if a.ws != b.ws {
			return a.ws < b.ws
		}
		if !a.hour.Equal(b.hour) {
			return a.hour.Before(b.hour)
		}
		if a.app != b.app {
			return a.app < b.app
		}
		return a.agent < b.agent
	})
	b := &pgx.Batch{}
	for _, k := range keys {
		g := groups[k]
		b.Queue(`insert into analytics_hourly (workspace_id, hour, app_id, agent_id, new_conversations,
		    first_responses, first_response_sum, first_response_hist, next_responses, next_response_sum, next_response_hist,
		    resolved, resolution_sum, resolution_hist, resolves, reopened, first_sla_met, first_sla_measured,
		    resolution_sla_met, resolution_sla_measured, transfers_in, transfers_out, ratings, rating_sum, satisfied, handled)
		  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
		  on conflict (workspace_id, hour, app_id, agent_id) do update set
		    new_conversations = analytics_hourly.new_conversations + excluded.new_conversations,
		    first_responses = analytics_hourly.first_responses + excluded.first_responses,
		    first_response_sum = analytics_hourly.first_response_sum + excluded.first_response_sum,
		    first_response_hist = int_array_add(analytics_hourly.first_response_hist, excluded.first_response_hist),
		    next_responses = analytics_hourly.next_responses + excluded.next_responses,
		    next_response_sum = analytics_hourly.next_response_sum + excluded.next_response_sum,
		    next_response_hist = int_array_add(analytics_hourly.next_response_hist, excluded.next_response_hist),
		    resolved = analytics_hourly.resolved + excluded.resolved,
		    resolution_sum = analytics_hourly.resolution_sum + excluded.resolution_sum,
		    resolution_hist = int_array_add(analytics_hourly.resolution_hist, excluded.resolution_hist),
		    resolves = analytics_hourly.resolves + excluded.resolves,
		    reopened = analytics_hourly.reopened + excluded.reopened,
		    first_sla_met = analytics_hourly.first_sla_met + excluded.first_sla_met,
		    first_sla_measured = analytics_hourly.first_sla_measured + excluded.first_sla_measured,
		    resolution_sla_met = analytics_hourly.resolution_sla_met + excluded.resolution_sla_met,
		    resolution_sla_measured = analytics_hourly.resolution_sla_measured + excluded.resolution_sla_measured,
		    transfers_in = analytics_hourly.transfers_in + excluded.transfers_in,
		    transfers_out = analytics_hourly.transfers_out + excluded.transfers_out,
		    ratings = analytics_hourly.ratings + excluded.ratings,
		    rating_sum = analytics_hourly.rating_sum + excluded.rating_sum,
		    satisfied = analytics_hourly.satisfied + excluded.satisfied,
		    handled = analytics_hourly.handled + excluded.handled`,
			k.ws, k.hour, k.app, k.agent, g.New, g.FR, g.FRSum, hist32(g.FRH), g.NR, g.NRSum, hist32(g.NRH),
			g.Res, g.ResSum, hist32(g.ResH), g.Resolves, g.Reopened, g.FSMet, g.FSMeas, g.RSMet, g.RSMeas,
			g.TIn, g.TOut, g.Ratings, g.RatingSum, g.Satisfied, g.handled(k.agent))
	}
	return tx.SendBatch(b).Close()
}

// foldAnalytics moves appended events into the hourly rollups. Several
// instances can run it at once: each takes a different batch (skip locked).
func (a *App) foldAnalytics(ctx context.Context) (int, error) {
	total := 0
	for {
		n := 0
		err := a.DB.SystemTx(ctx, func(tx *core.Tx) error {
			rows, err := tx.Query(`delete from analytics_events where id in (
			    select id from analytics_events order by id limit 5000 for update skip locked)
			  returning workspace_id::text, date_trunc('hour', at), app_id::text, agent_id::text, kind, value, seconds`)
			if err != nil {
				return err
			}
			groups := foldGroups{}
			for rows.Next() {
				var ws, app string
				var hour time.Time
				var agent *string
				var kind int16
				var value int32
				var secs *int32
				if err := rows.Scan(&ws, &hour, &app, &agent, &kind, &value, &secs); err != nil {
					rows.Close()
					return err
				}
				n++
				var s *int64
				if secs != nil {
					s = i64(int64(*secs))
				}
				groups.add(ws, hour, app, agent, int(kind), int64(value), s)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
			return upsertHourly(tx, groups)
		})
		if err != nil {
			return total, err
		}
		total += n
		if n < 5000 {
			return total, nil
		}
	}
}

// ------------------------------------------------------------------ period

var dayRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

type window struct {
	from, to time.Time
	days     []string
}

type period struct {
	FromDate, ToDate, TZ string
	loc                  *time.Location
	cur, prev            window
}

type anFilters struct{ agent, app *string }

const maxDays = 366

func validTZ(in *core.In, k string) (string, *time.Location) {
	tz := in.Str(k, core.StrOpt{Max: 64, Default: core.Ptr("UTC")})
	if tz == nil {
		return "UTC", time.UTC
	}
	loc, err := time.LoadLocation(*tz)
	if err != nil || *tz == "" || *tz == "Local" {
		in.Fail(k, "unknown time zone")
		return *tz, time.UTC
	}
	return *tz, loc
}

func parseDay(s string, loc *time.Location) (time.Time, bool) {
	t, err := time.ParseInLocation("2006-01-02", s, loc)
	return t, err == nil
}

// localMidnight is the start of the given local day; days are whole local days.
func localMidnight(d string, loc *time.Location) time.Time {
	t, _ := time.ParseInLocation("2006-01-02", d, loc)
	return t
}

func addDays(d string, n int) string {
	t, _ := time.Parse("2006-01-02", d)
	return t.AddDate(0, 0, n).Format("2006-01-02")
}

func analyticsQuery(r *http.Request) (*period, anFilters, error) {
	q := core.Query(r)
	dayOpt := core.StrOpt{Required: true, Pattern: dayRe, PatMsg: "use YYYY-MM-DD"}
	from := q.Str("from", dayOpt)
	to := q.Str("to", dayOpt)
	tz, loc := validTZ(q, "tz")
	agent := q.Str("agent", core.StrOpt{UUID: true})
	app := q.Str("app", core.StrOpt{UUID: true})
	if from != nil {
		if _, ok := parseDay(*from, time.UTC); !ok {
			q.Fail("from", "not a date")
		}
	}
	if to != nil {
		if _, ok := parseDay(*to, time.UTC); !ok {
			q.Fail("to", "not a date")
		}
	}
	if err := q.Err(); err != nil {
		return nil, anFilters{}, err
	}
	p := &period{FromDate: *from, ToDate: *to, TZ: tz, loc: loc}
	if p.ToDate < p.FromDate {
		return nil, anFilters{}, core.Fail(400, "bad_range")
	}
	var days []string
	for d := p.FromDate; d <= p.ToDate; d = addDays(d, 1) {
		days = append(days, d)
		if len(days) > maxDays {
			return nil, anFilters{}, core.Fail(400, "range_too_long")
		}
	}
	start := localMidnight(p.FromDate, loc)
	end := localMidnight(addDays(p.ToDate, 1), loc)
	now := time.Now()
	if start.After(now) {
		return nil, anFilters{}, core.Fail(400, "range_in_future")
	}
	if end.After(now) {
		end = now
	}
	p.cur = window{from: start, to: end, days: days}
	// The period just before, cut to the same elapsed time so a part-day compares fairly.
	prevFrom := localMidnight(addDays(p.FromDate, -len(days)), loc)
	prevDays := make([]string, len(days))
	for i := range days {
		prevDays[i] = addDays(p.FromDate, i-len(days))
	}
	p.prev = window{from: prevFrom, to: prevFrom.Add(end.Sub(start)), days: prevDays}
	return p, anFilters{agent: agent, app: app}, nil
}

// ------------------------------------------------------------------ context

type member struct {
	ID, Name, Role     string
	Available, Removed bool
	OpenCount          int64
}

type stamp struct {
	at time.Time
	on bool
}

type anContext struct {
	p             *period
	hours         *BusinessHours
	hoursTZ       any
	firstTarget   int64
	resTarget     int64
	agentEnabled  bool
	members       []member
	availability  map[string][]stamp
	presence      map[string][]stamp
	presenceSince any
}

func (a *App) anContext(tx *core.Tx, p *period) (*anContext, error) {
	c := &anContext{p: p, availability: map[string][]stamp{}, presence: map[string][]stamp{}}
	var hours []byte
	var fr, res int64
	if err := tx.QueryRow(`select business_hours, sla_first_response_minutes, sla_resolution_minutes, agent_analytics_enabled from workspaces`).
		Scan(&hours, &fr, &res, &c.agentEnabled); err != nil {
		return nil, err
	}
	c.hours = loadBusinessHours(hours)
	if c.hours != nil {
		c.hoursTZ = c.hours.Timezone
	}
	c.firstTarget, c.resTarget = fr*60, res*60
	rows, err := tx.Query(`select u.id::text, u.name, wm.role::text, wm.is_available, wm.deleted_at is not null, wm.open_count
	  from workspace_members wm join users u on u.id = wm.user_id order by lower(u.name)`)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var m member
		var oc int32
		if err := rows.Scan(&m.ID, &m.Name, &m.Role, &m.Available, &m.Removed, &oc); err != nil {
			rows.Close()
			return nil, err
		}
		m.OpenCount = int64(oc)
		c.members = append(c.members, m)
	}
	rows.Close()
	load := func(sql string, into map[string][]stamp) error {
		rows, err := tx.Query(sql, p.cur.to)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var u string
			var s stamp
			if err := rows.Scan(&u, &s.on, &s.at); err != nil {
				return err
			}
			into[u] = append(into[u], s)
		}
		return rows.Err()
	}
	if err := load(`select user_id::text, available, created_at from member_availability_events where created_at < $1 order by user_id, created_at, id`, c.availability); err != nil {
		return nil, err
	}
	if err := load(`select user_id::text, online, created_at from member_presence_events where created_at < $1 order by user_id, created_at, id`, c.presence); err != nil {
		return nil, err
	}
	var since *time.Time
	if err := tx.QueryRow(`select min(created_at) from member_presence_events`).Scan(&since); err != nil {
		return nil, err
	}
	c.presenceSince = core.T(since)
	return c, nil
}

func iso(t time.Time) string { return core.JSTime(t) }

func (c *anContext) header() map[string]any {
	p := c.p
	return map[string]any{
		"range": map[string]any{
			"fromDate": p.FromDate, "toDate": p.ToDate, "timeZone": p.TZ, "days": len(p.cur.days),
			"from": iso(p.cur.from), "to": iso(p.cur.to), "previousFrom": iso(p.prev.from), "previousTo": iso(p.prev.to),
		},
		"targets": map[string]any{
			"firstResponseMinutes": c.firstTarget / 60, "resolutionMinutes": c.resTarget / 60, "businessHours": c.hoursTZ,
		},
		"agentAnalyticsEnabled": c.agentEnabled,
		"presenceTrackedSince":  c.presenceSince,
		"generatedAt":           iso(time.Now()),
	}
}

func appsList(tx *core.Tx) ([]map[string]any, error) {
	rows, err := core.Rows(tx, `select id, name from apps order by lower(name)`)
	if rows == nil {
		rows = []map[string]any{}
	}
	return rows, err
}

// ------------------------------------------------------------------ reading the rollups

// figures holds one window's rollups: by local day and agent (zeroUUID = team).
type figures struct {
	byDay   map[string]map[string]*agg
	total   map[string]*agg
	handled map[string]int64            // agent -> distinct conversations ("" = team)
	hDay    map[string]map[string]int64 // day -> agent -> distinct conversations
	// Conversations started in the window that are past a target with no reply / not resolved.
	firstBreach, resBreach map[string]int64 // agent -> count (zeroUUID = team)
	firstBreachDay         map[string]map[string]int64
}

func (f *figures) at(day, agent string) *agg {
	m := f.byDay[day]
	if m == nil {
		m = map[string]*agg{}
		f.byDay[day] = m
	}
	g := m[agent]
	if g == nil {
		g = newAgg()
		m[agent] = g
	}
	return g
}

func (f *figures) sum(agent string) *agg {
	if g := f.total[agent]; g != nil {
		return g
	}
	return newAgg()
}

func (a *App) figures(tx *core.Tx, c *anContext, w window, app *string) (*figures, error) {
	f := &figures{byDay: map[string]map[string]*agg{}, total: map[string]*agg{}, handled: map[string]int64{}, hDay: map[string]map[string]int64{},
		firstBreach: map[string]int64{}, resBreach: map[string]int64{}, firstBreachDay: map[string]map[string]int64{}}
	tz := c.p.TZ
	b := &pgx.Batch{}
	b.Queue(`select ((hour at time zone $3)::date)::text, agent_id::text,
	    sum(new_conversations)::bigint, sum(first_responses)::bigint, sum(first_response_sum)::bigint,
	    sum(next_responses)::bigint, sum(next_response_sum)::bigint,
	    sum(resolved)::bigint, sum(resolution_sum)::bigint,
	    sum(resolves)::bigint, sum(reopened)::bigint, sum(first_sla_met)::bigint, sum(first_sla_measured)::bigint,
	    sum(resolution_sla_met)::bigint, sum(resolution_sla_measured)::bigint, sum(transfers_in)::bigint, sum(transfers_out)::bigint,
	    sum(ratings)::bigint, sum(rating_sum)::bigint, sum(satisfied)::bigint, sum(handled)::bigint
	  from analytics_hourly
	  where hour >= date_trunc('hour', $1::timestamptz) and hour < $2 and ($4::uuid is null or app_id = $4)
	  group by 1, 2`, w.from, w.to, tz, app)
	// Histograms summed bucket by bucket (unnest is several times faster than
	// an aggregate over the arrays). h: 1 first response, 2 next, 3 resolution.
	b.Queue(`select ((hour at time zone $3)::date)::text, agent_id::text, h, i::int, sum(v)::bigint
	  from analytics_hourly,
	    lateral (values (1, first_response_hist), (2, next_response_hist), (3, resolution_hist)) as x(h, a),
	    unnest(x.a) with ordinality as u(v, i)
	  where hour >= date_trunc('hour', $1::timestamptz) and hour < $2 and ($4::uuid is null or app_id = $4) and v <> 0
	  group by 1, 2, 3, 4`, w.from, w.to, tz, app)
	// Events appended since the last fold; the snapshot keeps them from counting twice.
	b.Queue(`select ((date_trunc('hour', at) at time zone $3)::date)::text, agent_id::text, kind, value, seconds
	  from analytics_events
	  where at >= date_trunc('hour', $1::timestamptz) and at < date_trunc('hour', $2::timestamptz) + interval '1 hour' and ($4::uuid is null or app_id = $4)`, w.from, w.to, tz, app)
	if c.hours == nil {
		// Plain elapsed time: count breaches in SQL instead of shipping every open
		// conversation. Seconds round to the nearest second, so "took > target"
		// is "elapsed >= target + 0.5 s".
		b.Queue(`select ((created_at at time zone $3)::date)::text, assignee_id::text,
		    count(*) filter (where first_response_at is null and $2::timestamptz - coalesce(reopened_at, created_at) >= make_interval(secs => $5::float8 + 0.5)),
		    count(*) filter (where resolved_at is null and $2::timestamptz - created_at >= make_interval(secs => $6::float8 + 0.5))
		  from conversations
		  where created_at >= $1 and created_at < $2 and status in ('open', 'pending') and ($4::uuid is null or app_id = $4)
		    and created_at < now() - make_interval(secs => $7::float8)
		  group by 1, 2`, w.from, w.to, tz, app, float64(c.firstTarget), float64(c.resTarget), float64(min(c.firstTarget, c.resTarget)))
	} else {
		b.Queue(`select ((created_at at time zone $3)::date)::text, created_at, coalesce(reopened_at, created_at), assignee_id::text, first_response_at is null, resolved_at is null
		  from conversations
		  where created_at >= $1 and created_at < $2 and status in ('open', 'pending') and ($4::uuid is null or app_id = $4)
		    and created_at < now() - make_interval(secs => $5::float8)`, w.from, w.to, tz, app, float64(min(c.firstTarget, c.resTarget)))
	}
	br := tx.SendBatch(b)
	defer br.Close()

	rows, err := br.Query()
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var day, agent string
		g := newAgg()
		var handled int64
		if err := rows.Scan(&day, &agent, &g.New, &g.FR, &g.FRSum, &g.NR, &g.NRSum, &g.Res, &g.ResSum,
			&g.Resolves, &g.Reopened, &g.FSMet, &g.FSMeas, &g.RSMet, &g.RSMeas, &g.TIn, &g.TOut, &g.Ratings, &g.RatingSum, &g.Satisfied, &handled); err != nil {
			rows.Close()
			return nil, err
		}
		g.HA, g.HT = handled, handled // each row is either an agent's or the team's
		f.at(day, agent).merge(g)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows, err = br.Query()
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var day, agent string
		var h, i int32
		var v int64
		if err := rows.Scan(&day, &agent, &h, &i, &v); err != nil {
			rows.Close()
			return nil, err
		}
		if i < 1 || int(i) > histSize {
			continue
		}
		g := f.at(day, agent)
		switch h {
		case 1:
			g.FRH[i-1] += v
		case 2:
			g.NRH[i-1] += v
		case 3:
			g.ResH[i-1] += v
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows, err = br.Query()
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var day string
		var agent *string
		var kind int16
		var value int32
		var secs *int32
		if err := rows.Scan(&day, &agent, &kind, &value, &secs); err != nil {
			rows.Close()
			return nil, err
		}
		var s *int64
		if secs != nil {
			s = i64(int64(*secs))
		}
		f.at(day, zeroUUID).apply(int(kind), int64(value), s)
		if agent != nil {
			f.at(day, *agent).apply(int(kind), int64(value), s)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows, err = br.Query()
	if err != nil {
		return nil, err
	}
	breach := func(day string, assignee *string, first, res int64) {
		owners := []string{zeroUUID}
		if assignee != nil {
			owners = append(owners, *assignee)
		}
		for _, o := range owners {
			if first > 0 {
				f.firstBreach[o] += first
				if f.firstBreachDay[day] == nil {
					f.firstBreachDay[day] = map[string]int64{}
				}
				f.firstBreachDay[day][o] += first
			}
			f.resBreach[o] += res
		}
	}
	for rows.Next() {
		var day string
		var assignee *string
		if c.hours == nil {
			var first, res int64
			if err := rows.Scan(&day, &assignee, &first, &res); err != nil {
				rows.Close()
				return nil, err
			}
			breach(day, assignee, first, res)
			continue
		}
		var created, cycle time.Time
		var noReply, unresolved bool
		if err := rows.Scan(&day, &created, &cycle, &assignee, &noReply, &unresolved); err != nil {
			rows.Close()
			return nil, err
		}
		waited := c.hours.Seconds(cycle, w.to) // since the start, or since the customer reopened it
		took := c.hours.Seconds(created, w.to)
		breach(day, assignee, int64(boolInt(noReply && waited > c.firstTarget)), int64(boolInt(unresolved && took > c.resTarget)))
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	for _, m := range f.byDay {
		for agent, g := range m {
			t := f.total[agent]
			if t == nil {
				t = newAgg()
				f.total[agent] = t
			}
			t.merge(g)
		}
	}
	// Handled: first replies in the period, from the rollups ("" = the team).
	for day, m := range f.byDay {
		for agent, g := range m {
			if f.hDay[day] == nil {
				f.hDay[day] = map[string]int64{}
			}
			if agent == zeroUUID {
				f.hDay[day][""] = g.HT
			} else {
				f.hDay[day][agent] = g.HA
			}
		}
	}
	for agent, g := range f.total {
		if agent == zeroUUID {
			f.handled[""] = g.HT
		} else {
			f.handled[agent] = g.HA
		}
	}
	return f, nil
}

// ------------------------------------------------------------------ figures out

func percent(part, whole int64) any {
	if whole == 0 {
		return nil
	}
	return int64(math.Round(100 * float64(part) / float64(whole)))
}

func mean(sum, n int64) any {
	if n == 0 {
		return nil
	}
	return int64(math.Round(float64(sum) / float64(n)))
}

func median(h []int64) any {
	if v := histMedian(h); v != nil {
		return *v
	}
	return nil
}

func ratingAvg(sum, n int64) any {
	if n == 0 {
		return nil
	}
	return math.Round(float64(sum)/float64(n)*100) / 100
}

// totals for the team (agent "") or one person.
func (c *anContext) totals(f *figures, w window, agent string) map[string]any {
	key := agent
	if key == "" {
		key = zeroUUID
	}
	g := f.sum(key)
	team := f.sum(zeroUUID)
	handled := f.handled[agent]
	fsMet, fsMeas := g.FSMet, g.FSMeas+f.firstBreach[key]
	rsMet, rsMeas := g.RSMet, g.RSMeas+f.resBreach[key]
	transfers := g.TIn
	if agent != "" {
		transfers = g.TIn + g.TOut
	}
	return map[string]any{
		"newConversations": team.New, "handled": handled, "resolved": g.Res,
		"firstResponseSeconds": median(g.FRH), "firstResponses": g.FR, "firstResponseAverageSeconds": mean(g.FRSum, g.FR),
		"averageResponseSeconds": mean(g.FRSum+g.NRSum, g.FR+g.NR), "responses": g.FR + g.NR,
		"nextResponseSeconds": median(g.NRH), "nextResponses": g.NR,
		"resolutionSeconds": median(g.ResH),
		"sla": map[string]any{
			"percent": percent(fsMet+rsMet, fsMeas+rsMeas), "met": fsMet + rsMet, "measured": fsMeas + rsMeas,
			"firstResponse": map[string]any{"met": fsMet, "measured": fsMeas},
			"resolution":    map[string]any{"met": rsMet, "measured": rsMeas},
		},
		"csat":     map[string]any{"count": g.Ratings, "average": ratingAvg(g.RatingSum, g.Ratings), "satisfiedPercent": percent(g.Satisfied, g.Ratings)},
		"reopened": g.Reopened, "resolves": g.Resolves, "reopenRate": percent(g.Reopened, g.Resolves),
		"transfers": transfers, "transfersIn": g.TIn, "transfersOut": g.TOut,
		"availableSeconds": c.available(w, agent),
	}
}

func (c *anContext) daily(f *figures, agent string) []map[string]any {
	key := agent
	if key == "" {
		key = zeroUUID
	}
	out := make([]map[string]any, 0, len(c.p.cur.days))
	for _, d := range c.p.cur.days {
		g := newAgg()
		if m := f.byDay[d]; m != nil && m[key] != nil {
			g = m[key]
		}
		newConvs := g.New
		if agent != "" {
			newConvs = g.FR
		}
		breach := f.firstBreachDay[d][key]
		met, measured := g.FSMet+g.RSMet, g.FSMeas+g.RSMeas+breach
		out = append(out, map[string]any{
			"date": d, "newConversations": newConvs, "handled": f.hDay[d][agent], "resolved": g.Res,
			"firstResponseSeconds": median(g.FRH), "slaPercent": percent(met, measured), "slaMeasured": measured,
			"csatAverage": ratingAvg(g.RatingSum, g.Ratings), "csatCount": g.Ratings,
		})
	}
	return out
}

// available: seconds switched to Available inside the window (team: everyone).
func (c *anContext) available(w window, agent string) int64 {
	now := time.Now()
	var total time.Duration
	for user, rows := range c.availability {
		if agent != "" && user != agent {
			continue
		}
		for i, r := range rows {
			if !r.on {
				continue
			}
			end := now
			if i+1 < len(rows) {
				end = rows[i+1].at
			}
			s, e := maxTime(r.at, w.from), minTime(end, w.to)
			if e.After(s) {
				total += e.Sub(s)
			}
		}
	}
	return int64(math.Round(total.Seconds()))
}

// session: first log in and last log out touching the window, and time Away
// and Available while signed in.
func (c *anContext) session(w window, user string) map[string]any {
	now := time.Now()
	type span struct {
		a time.Time
		b *time.Time
	}
	var sessions []span
	for _, e := range c.presence[user] {
		n := len(sessions)
		if e.on && (n == 0 || sessions[n-1].b != nil) {
			sessions = append(sessions, span{a: e.at})
		} else if !e.on && n > 0 && sessions[n-1].b == nil {
			t := e.at
			sessions[n-1].b = &t
		}
	}
	end := func(s span) time.Time {
		if s.b == nil {
			return now
		}
		return *s.b
	}
	var touching []span
	for _, s := range sessions {
		if s.a.Before(w.to) && end(s).After(w.from) {
			touching = append(touching, s)
		}
	}
	av := c.availability[user]
	var away, avail time.Duration
	for _, s := range touching {
		s0, s1 := maxTime(s.a, w.from), minTime(end(s), w.to)
		for i, r := range av {
			y := now
			if i+1 < len(av) {
				y = av[i+1].at
			}
			o := minTime(s1, y).Sub(maxTime(s0, r.at))
			if o <= 0 {
				continue
			}
			if r.on {
				avail += o
			} else {
				away += o
			}
		}
	}
	out := map[string]any{"loggedInAt": nil, "loggedOutAt": nil, "signedInNow": false, "awaySeconds": nil, "availableSignedInSeconds": nil}
	if len(touching) > 0 {
		last := touching[len(touching)-1]
		out["loggedInAt"] = iso(touching[0].a)
		if last.b != nil {
			out["loggedOutAt"] = iso(*last.b)
		}
		out["signedInNow"] = last.b == nil
		out["awaySeconds"] = int64(math.Round(away.Seconds()))
		out["availableSignedInSeconds"] = int64(math.Round(avail.Seconds()))
	}
	return out
}

func ticketsCreated(tx *core.Tx, w window, app *string) (map[string]int64, error) {
	rows, err := tx.Query(`select t.created_by::text, count(*) from tickets t
	  where t.created_by is not null and t.created_at >= $1 and t.created_at < $2
	    and ($3::uuid is null or exists (select 1 from conversations c where c.id = t.conversation_id and c.app_id = $3))
	  group by t.created_by`, w.from, w.to, app)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var id string
		var n int64
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, rows.Err()
}

func analyticsReasons(tx *core.Tx, w window, app *string) ([]map[string]any, error) {
	rows, err := core.Rows(tx, `select r.name, r.archived_at is not null as archived, count(*)::int as count
	  from conversations c join contact_reasons r on r.id = c.contact_reason_id
	  where c.resolved_at >= $1 and c.resolved_at < $2 and ($3::uuid is null or c.app_id = $3)
	  group by r.id order by count desc, lower(r.name) limit 12`, w.from, w.to, app)
	if rows == nil {
		rows = []map[string]any{}
	}
	return rows, err
}

func merged(ms ...map[string]any) map[string]any {
	out := map[string]any{}
	for _, m := range ms {
		for k, v := range m {
			out[k] = v
		}
	}
	return out
}

// ------------------------------------------------------------------ routes

func (a *App) routesAnalytics(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/analytics/overview", a.agent(200, a.analyticsOverview))
	mux.HandleFunc("GET /v1/analytics/agents", a.agent(200, a.analyticsAgents))
	mux.HandleFunc("GET /v1/analytics/agents/{id}", a.agent(200, a.analyticsAgent))
	mux.HandleFunc("GET /v1/reports/dashboard", a.agent(200, a.dashboard))
}

func (a *App) analyticsOverview(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	p, flt, err := analyticsQuery(r)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.TenantSnapshot(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		c, err := a.anContext(tx, p)
		if err != nil {
			return err
		}
		cur, err := a.figures(tx, c, p.cur, flt.app)
		if err != nil {
			return err
		}
		prev, err := a.figures(tx, c, p.prev, flt.app)
		if err != nil {
			return err
		}
		now, err := a.dashNow(tx)
		if err != nil {
			return err
		}
		att, err := dashAttention(tx, len(p.cur.days))
		if err != nil {
			return err
		}
		reasons, err := analyticsReasons(tx, p.cur, flt.app)
		if err != nil {
			return err
		}
		apps, err := appsList(tx)
		if err != nil {
			return err
		}
		agents := []map[string]any{}
		for _, m := range c.members {
			if !m.Removed {
				agents = append(agents, map[string]any{"id": m.ID, "name": m.Name})
			}
		}
		agent := deref(flt.agent)
		out = merged(c.header(), map[string]any{
			"apps": apps, "agents": agents,
			"totals": c.totals(cur, p.cur, agent), "previous": c.totals(prev, p.prev, agent),
			"daily": c.daily(cur, agent), "now": now, "attention": att, "reasons": reasons,
		})
		return nil
	})
	return out, err
}

func (a *App) analyticsAgents(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	p, flt, err := analyticsQuery(r)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.TenantSnapshot(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		c, err := a.anContext(tx, p)
		if err != nil {
			return err
		}
		cur, err := a.figures(tx, c, p.cur, flt.app)
		if err != nil {
			return err
		}
		prev, err := a.figures(tx, c, p.prev, flt.app)
		if err != nil {
			return err
		}
		tickets, err := ticketsCreated(tx, p.cur, flt.app)
		if err != nil {
			return err
		}
		apps, err := appsList(tx)
		if err != nil {
			return err
		}
		rows := []map[string]any{}
		signedIn, current := 0, 0
		for _, m := range c.members {
			_, active := cur.total[m.ID]
			if m.Removed && !active && cur.handled[m.ID] == 0 {
				continue
			}
			sess := c.session(p.cur, m.ID)
			row := merged(map[string]any{"id": m.ID, "name": m.Name, "role": m.Role, "available": m.Available, "removed": m.Removed, "openNow": m.OpenCount},
				c.totals(cur, p.cur, m.ID), sess, map[string]any{"ticketsCreated": tickets[m.ID]})
			rows = append(rows, row)
			if !m.Removed {
				current++
				if sess["signedInNow"] == true {
					signedIn++
				}
			}
		}
		team := c.totals(cur, p.cur, "")
		before := c.totals(prev, p.prev, "")
		out = merged(c.header(), map[string]any{
			"apps": apps, "agents": rows,
			"team": map[string]any{
				"resolved": team["resolved"], "previousResolved": before["resolved"],
				"firstResponseAverageSeconds": team["firstResponseAverageSeconds"], "firstResponses": team["firstResponses"],
				"averageResponseSeconds": team["averageResponseSeconds"], "responses": team["responses"],
				"signedInNow": signedIn, "members": current,
			},
		})
		return nil
	})
	return out, err
}

func (a *App) analyticsAgent(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	userID, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	p, flt, err := analyticsQuery(r)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.TenantSnapshot(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		c, err := a.anContext(tx, p)
		if err != nil {
			return err
		}
		if ag.Role == "agent" && (ag.UserID != userID || !c.agentEnabled) {
			return core.Fail(403, "forbidden")
		}
		var m *member
		for i := range c.members {
			if c.members[i].ID == userID {
				m = &c.members[i]
			}
		}
		if m == nil {
			return core.Fail(404, "not_found")
		}
		cur, err := a.figures(tx, c, p.cur, flt.app)
		if err != nil {
			return err
		}
		prev, err := a.figures(tx, c, p.prev, flt.app)
		if err != nil {
			return err
		}
		tickets, err := ticketsCreated(tx, p.cur, flt.app)
		if err != nil {
			return err
		}
		apps, err := appsList(tx)
		if err != nil {
			return err
		}
		count, convs, err := c.agentConversations(tx, userID, flt.app)
		if err != nil {
			return err
		}
		out = merged(c.header(), map[string]any{
			"apps": apps,
			"agent": merged(map[string]any{"id": m.ID, "name": m.Name, "role": m.Role, "available": m.Available, "removed": m.Removed, "openNow": m.OpenCount},
				c.session(p.cur, userID), map[string]any{"ticketsCreated": tickets[userID]}),
			"totals": c.totals(cur, p.cur, userID), "previous": c.totals(prev, p.prev, userID),
			"daily": c.daily(cur, userID), "conversationCount": count, "conversations": convs,
		})
		return nil
	})
	return out, err
}

// agentConversations: the conversations behind one person's numbers (at most 300, latest first).
func (c *anContext) agentConversations(tx *core.Tx, user string, app *string) (int64, []map[string]any, error) {
	w := c.p.cur
	rows, err := tx.Query(`with ids as (
	    select conversation_id as id from analytics_handled where agent_id = $1 and hour >= date_trunc('hour', $2::timestamptz) and hour < $3
	    union select id from conversations where resolved_by = $1 and resolved_at >= $2 and resolved_at < $3
	    union select id from conversations where first_response_by = $1 and coalesce(reopened_at, created_at) >= $2 and coalesce(reopened_at, created_at) < $3
	    union select conversation_id from csat_responses where assignee_id = $1 and created_at >= $2 and created_at < $3
	    union select conversation_id from conversation_events where kind = 'assigned' and created_at >= $2 and created_at < $3
	      and (data->>'assigneeId' = $1::text or data->>'previousAssigneeId' = $1::text)
	  )
	  select count(*) over (), c.id::text, c.status::text, c.created_at, coalesce(c.last_message_at, c.created_at), c.assignee_id::text,
	    c.first_response_at, c.first_response_by::text, c.resolved_at, c.resolved_by::text, a.name, cu.name, cu.kind::text, s.rating,
	    coalesce(c.reopened_at, c.created_at),
	    (select count(*) from messages m where m.conversation_id = c.id and m.sender_user_id = $1 and m.sender_type = 'agent'
	       and not m.is_internal and m.deleted_at is null and m.created_at >= $2 and m.created_at < $3),
	    (select count(*) from conversation_events e where e.conversation_id = c.id and e.kind = 'assigned' and e.created_at >= $2 and e.created_at < $3
	       and e.data->>'assigneeId' is not null and e.data->>'previousAssigneeId' is not null
	       and (e.data->>'assigneeId' = $1::text or e.data->>'previousAssigneeId' = $1::text)),
	    exists (select 1 from conversation_events e where e.conversation_id = c.id and e.from_status = 'resolved' and e.to_status = 'open'
	       and e.created_at >= $2 and e.created_at < $3)
	  from conversations c join ids on ids.id = c.id
	  join apps a on a.id = c.app_id join customers cu on cu.id = c.customer_id
	  left join csat_responses s on s.conversation_id = c.id
	  where ($4::uuid is null or c.app_id = $4)
	  order by 5 desc limit 300`, user, w.from, w.to, app)
	if err != nil {
		return 0, nil, err
	}
	defer rows.Close()
	var total int64
	out := []map[string]any{}
	for rows.Next() {
		var id, status, appName, kind string
		var created, last, cycle time.Time
		var assignee, frBy, resBy, cuName *string
		var frAt, resAt *time.Time
		var rating *int16
		var replies, transfers int64
		var reopened bool
		if err := rows.Scan(&total, &id, &status, &created, &last, &assignee, &frAt, &frBy, &resAt, &resBy, &appName, &cuName, &kind, &rating,
			&cycle, &replies, &transfers, &reopened); err != nil {
			return 0, nil, err
		}
		var frSecs, resSecs any
		var slas []bool // met?
		if frAt != nil {
			// Timed from the start, or from the customer's message that reopened it.
			s := c.hours.Seconds(cycle, *frAt)
			frSecs = s
			if !cycle.Before(w.from) {
				slas = append(slas, s <= c.firstTarget)
			}
		}
		resolvedInRange := resAt != nil && !resAt.Before(w.from) && resAt.Before(w.to)
		if resolvedInRange {
			s := c.hours.Seconds(created, *resAt)
			resSecs = s
			slas = append(slas, s <= c.resTarget)
		}
		var sla any
		for _, met := range slas {
			if !met {
				sla = "breached"
				break
			}
			sla = "met"
		}
		var rt any
		if rating != nil {
			rt = *rating
		}
		out = append(out, map[string]any{
			"id": id, "customer": customerLabel(cuName, kind), "app": appName, "status": status,
			"createdAt": iso(created), "lastActivity": iso(last), "startedInPeriod": !created.Before(w.from),
			"firstResponseSeconds": frSecs, "firstResponseByThem": frBy != nil && *frBy == user,
			"replies": replies, "resolutionSeconds": resSecs, "resolvedByThem": resolvedInRange && resBy != nil && *resBy == user,
			"sla": sla, "rating": rt, "reopened": reopened && resBy != nil && *resBy == user,
			"transfers": transfers, "assignedToThem": assignee != nil && *assignee == user,
		})
	}
	return total, out, rows.Err()
}

func customerLabel(name *string, kind string) string {
	if name != nil {
		return *name
	}
	if kind == "guest" {
		return "Visitor"
	}
	return "Customer"
}

var _ = sort.Strings
