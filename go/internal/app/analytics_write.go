package app

import (
	"math"
	"time"

	"rd/internal/core"
)

// Analytics event kinds (analytics_events.kind). The write path appends them;
// foldAnalytics adds them into analytics_hourly.
const (
	evNew           = 1 // a conversation started (team)
	evFirstResponse = 2 // first reply: seconds; counted in the hour the conversation started (or was reopened by the customer)
	evNextResponse  = 3 // a later reply: seconds since the customer started waiting
	evResolved      = 4 // a resolution that stands: seconds since start; -1 when reopened
	evResolve       = 5 // every resolve action
	evReopened      = 6 // a resolution the customer reopened (in the hour it was resolved)
	evTransferOut   = 7
	evTransferIn    = 8
	evRating        = 9  // seconds holds the rating
	evFirstSLA      = 10 // measured; value 1, seconds 1 when met
	evResolutionSLA = 11 // measured; value ±1, seconds 1 when met
	evHandled       = 12 // the agent's first reply in a conversation (agent row only)
	evHandledTeam   = 13 // anyone's first reply in a conversation (team row only)
)

// zeroUUID stands for "the team" in analytics_hourly.agent_id.
const zeroUUID = "00000000-0000-0000-0000-000000000000"

// histBounds: lower bounds in seconds of the histogram buckets, growing by ~17%.
var histBounds = func() []int64 {
	b := []int64{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10}
	for len(b) < histSize {
		next := int64(math.Ceil(float64(b[len(b)-1]) * 1.17))
		b = append(b, next)
	}
	return b
}()

const histSize = 96

func histBucket(seconds int64) int {
	lo, hi := 0, histSize-1
	for lo < hi {
		mid := (lo + hi + 1) / 2
		if histBounds[mid] <= seconds {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	return lo
}

// histMedian reads the median from a histogram, interpolating inside the bucket.
func histMedian(h []int64) *int64 {
	var total int64
	for _, n := range h {
		total += n
	}
	if total <= 0 {
		return nil
	}
	half := float64(total) / 2
	var seen float64
	for i, n := range h {
		if n <= 0 {
			continue
		}
		if seen+float64(n) >= half {
			lo := float64(histBounds[i])
			hi := lo + 1
			if i+1 < histSize {
				hi = float64(histBounds[i+1])
			} else {
				hi = lo * 1.17
			}
			frac := (half - seen) / float64(n)
			v := int64(math.Round(lo + frac*(hi-lo)))
			if hi-lo <= 1 {
				v = int64(lo)
			}
			return &v
		}
		seen += float64(n)
	}
	return nil
}

type anEvent struct {
	ws, app string
	agent   *string
	conv    string
	at      time.Time
	kind    int
	value   int
	seconds *int64
}

// anBatch collects a transaction's analytics events and writes them in one insert.
type anBatch struct {
	events  []anEvent
	handled []anEvent
	// sink, when set, receives the events instead of analytics_events (the
	// backfill sums them in memory and writes rollup rows directly).
	sink foldGroups
}

func (b *anBatch) add(ws, app string, agent *string, conv string, at time.Time, kind, value int, seconds *int64) {
	b.events = append(b.events, anEvent{ws: ws, app: app, agent: agent, conv: conv, at: at, kind: kind, value: value, seconds: seconds})
}

// handledBy records that agent replied in conv. Only the first reply per
// agent (and per conversation, for the team) counts, in the hour it was sent.
func (b *anBatch) handledBy(ws, app, agent, conv string, at time.Time) {
	team := zeroUUID
	b.handled = append(b.handled, anEvent{ws: ws, app: app, agent: &agent, conv: conv, at: at},
		anEvent{ws: ws, app: app, agent: &team, conv: conv, at: at})
}

func (b *anBatch) flush(tx *core.Tx) error {
	// First replies first: each new analytics_handled row becomes a "handled"
	// event, so the count lands in the hourly rollup like everything else.
	if n := len(b.handled); n > 0 {
		ws, agent, conv, app := make([]string, n), make([]string, n), make([]string, n), make([]string, n)
		at := make([]time.Time, n)
		for i, h := range b.handled {
			ws[i], agent[i], conv[i], app[i], at[i] = h.ws, *h.agent, h.conv, h.app, h.at
		}
		rows, err := tx.Query(`insert into analytics_handled (workspace_id, hour, agent_id, conversation_id, app_id)
		  select distinct on (w, g, c) w, date_trunc('hour', t), g, c, p
		  from unnest($1::uuid[], $2::timestamptz[], $3::uuid[], $4::uuid[], $5::uuid[]) as x(w, t, g, c, p)
		  order by w, g, c, t
		  on conflict do nothing
		  returning workspace_id::text, hour, agent_id::text, conversation_id::text, app_id::text`, ws, at, agent, conv, app)
		if err != nil {
			return err
		}
		for rows.Next() {
			var w, g, c, p string
			var hour time.Time
			if err := rows.Scan(&w, &hour, &g, &c, &p); err != nil {
				rows.Close()
				return err
			}
			if g == zeroUUID {
				b.add(w, p, nil, c, hour, evHandledTeam, 1, nil)
			} else {
				who := g
				b.add(w, p, &who, c, hour, evHandled, 1, nil)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		b.handled = nil
	}
	if b.sink != nil {
		for _, e := range b.events {
			b.sink.add(e.ws, e.at.UTC().Truncate(time.Hour), e.app, e.agent, e.kind, int64(e.value), e.seconds)
		}
		b.events = nil
	}
	if n := len(b.events); n > 0 {
		ws, app, agent, conv := make([]string, n), make([]string, n), make([]*string, n), make([]*string, n)
		at, kind, value, secs := make([]time.Time, n), make([]int16, n), make([]int32, n), make([]*int32, n)
		for i, e := range b.events {
			ws[i], app[i], agent[i], at[i], kind[i], value[i] = e.ws, e.app, e.agent, e.at, int16(e.kind), int32(e.value)
			if e.conv != "" {
				c := e.conv
				conv[i] = &c
			}
			if e.seconds != nil {
				v := int32(min(*e.seconds, math.MaxInt32))
				secs[i] = &v
			}
		}
		if _, err := tx.Exec(`insert into analytics_events (workspace_id, app_id, agent_id, conversation_id, at, kind, value, seconds)
		  select * from unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::timestamptz[], $6::smallint[], $7::int[], $8::int[])`,
			ws, app, agent, conv, at, kind, value, secs); err != nil {
			return err
		}
		b.events = nil
	}
	return nil
}

func itoa(n int) string {
	if n < 10 {
		return string(rune('0' + n))
	}
	return itoa(n/10) + string(rune('0'+n%10))
}

func i64(v int64) *int64 { return &v }

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}
