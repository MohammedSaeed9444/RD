package app

import (
	"context"
	"encoding/json"
	"regexp"
	"sync"
	"time"

	"rd/internal/core"
)

var dayKeys = []string{"mon", "tue", "wed", "thu", "fri", "sat", "sun"}

// BusinessHours: weekly opening hours in their own time zone. A missing or
// empty day is closed; nil means always open.
type BusinessHours struct {
	Timezone string                     `json:"timezone"`
	Days     map[string][]BusinessRange `json:"days"`
	loc      *time.Location
}

type BusinessRange struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

var hhmm = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

// parseBusinessHours validates the settings body (as zod did) into issues.
func parseBusinessHours(raw any, in *core.In) *BusinessHours {
	b, _ := json.Marshal(raw)
	var bh BusinessHours
	if err := json.Unmarshal(b, &bh); err != nil {
		in.Fail("businessHours", "Expected object")
		return nil
	}
	loc, err := time.LoadLocation(bh.Timezone)
	if bh.Timezone == "" || err != nil {
		in.Fail("businessHours.timezone", "unknown time zone")
		return nil
	}
	bh.loc = loc
	if bh.Days == nil {
		in.Fail("businessHours.days", "Required")
		return nil
	}
	for k, ranges := range bh.Days {
		known := false
		for _, d := range dayKeys {
			if d == k {
				known = true
			}
		}
		if !known {
			delete(bh.Days, k)
			continue
		}
		if len(ranges) > 4 {
			in.Fail("businessHours.days."+k, "Array must contain at most 4 element(s)")
		}
		for _, r := range ranges {
			if !hhmm.MatchString(r.Start) || !hhmm.MatchString(r.End) {
				in.Fail("businessHours.days."+k, "use 24-hour HH:MM")
			} else if r.Start >= r.End {
				in.Fail("businessHours.days."+k, "start must be before end")
			}
		}
	}
	return &bh
}

func loadBusinessHours(raw []byte) *BusinessHours {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var bh BusinessHours
	if json.Unmarshal(raw, &bh) != nil {
		return nil
	}
	loc, err := time.LoadLocation(bh.Timezone)
	if err != nil {
		return nil
	}
	bh.loc = loc
	return &bh
}

func weekdayKey(t time.Time) string { return dayKeys[(int(t.Weekday())+6)%7] }

// IsWithin reports whether at falls inside the opening hours.
func (bh *BusinessHours) IsWithin(at time.Time) bool {
	if bh == nil {
		return true
	}
	local := at.In(bh.loc)
	now := local.Format("15:04")
	for _, r := range bh.Days[weekdayKey(local)] {
		if r.Start <= now && now < r.End {
			return true
		}
	}
	return false
}

// Seconds counts the seconds between two instants that fall inside opening
// hours; with no hours it is plain elapsed time.
func (bh *BusinessHours) Seconds(from, to time.Time) int64 {
	if !to.After(from) {
		return 0
	}
	if bh == nil {
		return int64(to.Sub(from).Round(time.Second) / time.Second)
	}
	var total time.Duration
	d := from.In(bh.loc)
	day := time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, bh.loc)
	last := to.In(bh.loc)
	lastDay := time.Date(last.Year(), last.Month(), last.Day(), 0, 0, 0, 0, bh.loc)
	for guard := 0; guard < 800 && !day.After(lastDay); guard++ {
		for _, r := range bh.Days[weekdayKey(day)] {
			a := wallClock(day, r.Start, bh.loc)
			b := wallClock(day, r.End, bh.loc)
			lo, hi := maxTime(a, from), minTime(b, to)
			if hi.After(lo) {
				total += hi.Sub(lo)
			}
		}
		day = time.Date(day.Year(), day.Month(), day.Day()+1, 0, 0, 0, 0, bh.loc)
	}
	return int64(total.Round(time.Second) / time.Second)
}

func wallClock(day time.Time, hm string, loc *time.Location) time.Time {
	t, _ := time.Parse("15:04", hm)
	return time.Date(day.Year(), day.Month(), day.Day(), t.Hour(), t.Minute(), 0, 0, loc)
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

// ------------------------------------------------------------------ settings the write path needs, cached

type wsSettings struct {
	Hours            *BusinessHours
	AwayMessage      string
	Greeting         string
	CsatEnabled      bool
	AutoAssign       bool
	MaxOpen          *int32
	FirstResponseSLA int64 // seconds
	ResolutionSLA    int64
	at               time.Time
}

var wsCacheTTL = 15 * time.Second

func (a *App) settings(tx *core.Tx, ws string) (*wsSettings, error) {
	if v, ok := a.wsCache.Load(ws); ok {
		s := v.(*wsSettings)
		if time.Since(s.at) < wsCacheTTL {
			return s, nil
		}
	}
	s := &wsSettings{at: time.Now()}
	var hours []byte
	var frMin, resMin int64
	err := tx.QueryRow(`select business_hours, away_message, greeting, csat_enabled, auto_assign, max_open_per_agent,
	    sla_first_response_minutes, sla_resolution_minutes from workspaces where id = $1`, ws).
		Scan(&hours, &s.AwayMessage, &s.Greeting, &s.CsatEnabled, &s.AutoAssign, &s.MaxOpen, &frMin, &resMin)
	if err != nil {
		return nil, err
	}
	s.Hours = loadBusinessHours(hours)
	s.FirstResponseSLA, s.ResolutionSLA = frMin*60, resMin*60
	a.wsCache.Store(ws, s)
	return s, nil
}

func (a *App) forgetSettings(ws string) { a.wsCache.Delete(ws) }

// availability: online = inside business hours and someone is Available.
func (a *App) availability(tx *core.Tx, ws string) (online bool, s *wsSettings, err error) {
	s, err = a.settings(tx, ws)
	if err != nil {
		return false, nil, err
	}
	if !s.Hours.IsWithin(time.Now()) {
		return false, s, nil
	}
	var one int
	err = tx.QueryRow(`select 1 from workspace_members where is_available and deleted_at is null limit 1`).Scan(&one)
	if core.NoRows(err) {
		return false, s, nil
	}
	return err == nil, s, err
}

var _ = context.Background
var _ sync.Mutex
