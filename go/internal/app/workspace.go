package app

import (
	"encoding/json"
	"net/http"
	"regexp"

	"rd/internal/core"
)

// Workspace settings, saved replies, labels, contact reasons and the satisfaction report.

func (a *App) routesWorkspace(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/workspace", a.agent(200, a.getWorkspace))
	mux.HandleFunc("PATCH /v1/workspace", a.agent(200, a.updateWorkspace))

	mux.HandleFunc("GET /v1/canned-responses", a.agent(200, a.listReplies))
	mux.HandleFunc("POST /v1/canned-responses", a.agent(201, a.createReply))
	mux.HandleFunc("PATCH /v1/canned-responses/{id}", a.agent(200, a.updateReply))
	mux.HandleFunc("DELETE /v1/canned-responses/{id}", a.agent(200, a.deleteReply))

	mux.HandleFunc("GET /v1/labels", a.agent(200, a.listLabels))
	mux.HandleFunc("POST /v1/labels", a.agent(201, a.createLabel))
	mux.HandleFunc("DELETE /v1/labels/{id}", a.agent(200, a.deleteLabel))
	mux.HandleFunc("PUT /v1/conversations/{id}/labels/{labelId}", a.agent(200, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
		return a.setConversationLabel(r, ag, true)
	}))
	mux.HandleFunc("DELETE /v1/conversations/{id}/labels/{labelId}", a.agent(200, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
		return a.setConversationLabel(r, ag, false)
	}))

	mux.HandleFunc("GET /v1/contact-reasons", a.agent(200, a.listReasons))
	mux.HandleFunc("POST /v1/contact-reasons", a.agent(201, a.createReason))
	mux.HandleFunc("PATCH /v1/contact-reasons/{id}", a.agent(200, a.renameReason))
	mux.HandleFunc("DELETE /v1/contact-reasons/{id}", a.agent(200, a.archiveReason))

	mux.HandleFunc("GET /v1/reports/csat", a.agent(200, a.csatSummary))
}

const workspaceCols = `id, name, timezone, business_hours, away_message, greeting, csat_enabled, auto_assign, max_open_per_agent,
  sla_first_response_minutes, sla_resolution_minutes, agent_analytics_enabled`

func toSettings(w map[string]any) map[string]any {
	return map[string]any{
		"id": w["id"], "name": w["name"], "timezone": w["timezone"],
		"businessHours": w["business_hours"], "awayMessage": w["away_message"], "greeting": w["greeting"], "csatEnabled": w["csat_enabled"],
		"autoAssign": w["auto_assign"], "maxOpenPerAgent": w["max_open_per_agent"],
		"slaFirstResponseMinutes": w["sla_first_response_minutes"], "slaResolutionMinutes": w["sla_resolution_minutes"],
		"agentAnalyticsEnabled": w["agent_analytics_enabled"],
	}
}

func (a *App) getWorkspace(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	var out map[string]any
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		row, err := core.Row(tx, `select `+workspaceCols+` from workspaces`)
		out = toSettings(row)
		return err
	})
	return out, err
}

func (a *App) updateWorkspace(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	name := in.Str("name", core.StrOpt{Trim: true, Min: 1, Max: 200})
	var hours *BusinessHours
	hoursSet := in.Has("businessHours")
	if hoursSet && !in.IsNull("businessHours") {
		hours = parseBusinessHours(in.Raw("businessHours"), in)
	}
	away := in.Str("awayMessage", core.StrOpt{Trim: true, Min: 1, Max: 1000})
	greeting := in.Str("greeting", core.StrOpt{Trim: true, Min: 1, Max: 500})
	csat := in.Bool("csatEnabled", false)
	auto := in.Bool("autoAssign", false)
	maxOpen := in.Int("maxOpenPerAgent", 1, 100, false, true, false)
	frSLA := in.Int("slaFirstResponseMinutes", 1, 10080, false, false, false)
	resSLA := in.Int("slaResolutionMinutes", 1, 43200, false, false, false)
	anOn := in.Bool("agentAnalyticsEnabled", false)
	if err := in.Err(); err != nil {
		return nil, err
	}
	var hoursJSON any
	if hours != nil {
		b, _ := json.Marshal(hours)
		hoursJSON = string(b)
	}
	fields := []string{}
	for _, k := range []string{"name", "businessHours", "awayMessage", "greeting", "csatEnabled", "autoAssign", "maxOpenPerAgent",
		"slaFirstResponseMinutes", "slaResolutionMinutes", "agentAnalyticsEnabled"} {
		if in.Has(k) {
			fields = append(fields, k)
		}
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		row, err := core.Row(tx, `update workspaces set
		    name = coalesce($1, name),
		    business_hours = case when $2 then $3::jsonb else business_hours end,
		    away_message = coalesce($4, away_message),
		    greeting = coalesce($5, greeting),
		    csat_enabled = coalesce($6, csat_enabled),
		    auto_assign = coalesce($7, auto_assign),
		    max_open_per_agent = case when $8 then $9::int else max_open_per_agent end,
		    sla_first_response_minutes = coalesce($10, sla_first_response_minutes),
		    sla_resolution_minutes = coalesce($11, sla_resolution_minutes),
		    agent_analytics_enabled = coalesce($12, agent_analytics_enabled),
		    updated_at = now()
		  returning `+workspaceCols,
			name, hoursSet, hoursJSON, away, greeting, csat, auto, in.Has("maxOpenPerAgent"), maxOpen, frSLA, resSLA, anOn)
		if err != nil {
			return err
		}
		// The fill below must see the new settings.
		a.forgetSettings(ag.WorkspaceID)
		tx.After(func() { a.forgetSettings(ag.WorkspaceID) })
		if err := a.fillQueue(tx, ag.WorkspaceID); err != nil {
			return err
		}
		if err := audit(tx, AuditEntry{WorkspaceID: ag.WorkspaceID, ActorUserID: ag.UserID, Action: "workspace.settings_updated",
			TargetType: "workspace", TargetID: ag.WorkspaceID, IP: a.ip(r), Data: map[string]any{"fields": fields}}); err != nil {
			return err
		}
		out = toSettings(row)
		return nil
	})
	return out, err
}

// ------------------------------------------------------------------ saved replies

var shortcutRe = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)

func shortcutOpt(required bool) core.StrOpt {
	return core.StrOpt{Required: required, Pattern: shortcutRe, PatMsg: "lowercase letters, digits, - and _ only"}
}

const replyCols = `id, title, shortcut, body, created_by, updated_at`

func toReply(r map[string]any) map[string]any {
	return map[string]any{"id": r["id"], "title": r["title"], "shortcut": r["shortcut"], "body": r["body"], "createdBy": r["created_by"], "updatedAt": r["updated_at"]}
}

func (a *App) listReplies(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	out := []map[string]any{}
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		rows, err := core.Rows(tx, `select `+replyCols+` from canned_responses order by shortcut`)
		for _, x := range rows {
			out = append(out, toReply(x))
		}
		return err
	})
	return out, err
}

func exists(tx *core.Tx, sql string, args ...any) (bool, error) {
	var one int
	err := tx.QueryRow(sql, args...).Scan(&one)
	if core.NoRows(err) {
		return false, nil
	}
	return err == nil, err
}

func (a *App) createReply(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	title := in.Str("title", core.StrOpt{Required: true, Trim: true, Min: 1, Max: 200})
	sc := in.Str("shortcut", shortcutOpt(true))
	body := in.Str("body", core.StrOpt{Required: true, Trim: true, Min: 1, Max: 10_000})
	if err := in.Err(); err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		dup, err := exists(tx, `select 1 from canned_responses where shortcut = $1`, *sc)
		if err != nil {
			return err
		}
		if dup {
			return core.Fail(409, "shortcut_taken")
		}
		row, err := core.Row(tx, `insert into canned_responses (id, workspace_id, title, shortcut, body, created_by) values ($1, $2, $3, $4, $5, $6) returning `+replyCols,
			core.UUIDv7(), ag.WorkspaceID, *title, *sc, *body, ag.UserID)
		out = toReply(row)
		return err
	})
	return out, err
}

// ownReply: the author or an admin can change or delete a saved reply.
func ownReply(tx *core.Tx, ag *Agent, id string) error {
	var by *string
	err := tx.QueryRow(`select created_by::text from canned_responses where id = $1`, id).Scan(&by)
	if core.NoRows(err) {
		return core.Fail(404, "not_found")
	}
	if err != nil {
		return err
	}
	if (by == nil || *by != ag.UserID) && ag.Role == "agent" {
		return core.Fail(403, "forbidden")
	}
	return nil
}

func (a *App) updateReply(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	title := in.Str("title", core.StrOpt{Trim: true, Min: 1, Max: 200})
	sc := in.Str("shortcut", shortcutOpt(false))
	body := in.Str("body", core.StrOpt{Trim: true, Min: 1, Max: 10_000})
	if err := in.Err(); err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		if err := ownReply(tx, ag, id); err != nil {
			return err
		}
		if sc != nil {
			dup, err := exists(tx, `select 1 from canned_responses where shortcut = $1 and id <> $2`, *sc, id)
			if err != nil {
				return err
			}
			if dup {
				return core.Fail(409, "shortcut_taken")
			}
		}
		row, err := core.Row(tx, `update canned_responses set title = coalesce($2, title), shortcut = coalesce($3, shortcut), body = coalesce($4, body), updated_at = now()
		  where id = $1 returning `+replyCols, id, title, sc, body)
		out = toReply(row)
		return err
	})
	return out, err
}

func (a *App) deleteReply(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		if err := ownReply(tx, ag, id); err != nil {
			return err
		}
		_, err := tx.Exec(`delete from canned_responses where id = $1`, id)
		return err
	})
	return map[string]any{"deleted": id}, err
}

// ------------------------------------------------------------------ labels

var labelColors = []string{"gray", "blue", "green", "yellow", "orange", "red", "purple"}

func toLabel(r map[string]any) map[string]any {
	return map[string]any{"id": r["id"], "name": r["name"], "color": r["color"]}
}

func (a *App) listLabels(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	out := []map[string]any{}
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		rows, err := core.Rows(tx, `select id, name, color from labels order by name`)
		for _, x := range rows {
			out = append(out, toLabel(x))
		}
		return err
	})
	return out, err
}

func (a *App) createLabel(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	name := in.Str("name", core.StrOpt{Required: true, Trim: true, Min: 1, Max: 50})
	color := in.Str("color", core.StrOpt{Enum: labelColors, Default: core.Ptr("gray")})
	if err := in.Err(); err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		dup, err := exists(tx, `select 1 from labels where lower(name) = lower($1)`, *name)
		if err != nil {
			return err
		}
		if dup {
			return core.Fail(409, "label_exists")
		}
		row, err := core.Row(tx, `insert into labels (id, workspace_id, name, color) values ($1, $2, $3, $4) returning id, name, color`,
			core.UUIDv7(), ag.WorkspaceID, *name, *color)
		out = toLabel(row)
		return err
	})
	return out, err
}

func (a *App) deleteLabel(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		if _, err := tx.Exec(`delete from conversation_labels where label_id = $1`, id); err != nil {
			return err
		}
		tag, err := tx.Exec(`delete from labels where id = $1`, id)
		if err == nil && tag.RowsAffected() == 0 {
			return core.Fail(404, "not_found")
		}
		return err
	})
	return map[string]any{"deleted": id}, err
}

// setConversationLabel adds or removes one label.
func (a *App) setConversationLabel(r *http.Request, ag *Agent, on bool) (any, error) {
	convID, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	labelID, err := core.UUIDParam(r, "labelId")
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		conv, err := getConv(tx, convID)
		if err != nil {
			return err
		}
		var name string
		err = tx.QueryRow(`select name from labels where id = $1`, labelID).Scan(&name)
		if core.NoRows(err) {
			return core.Fail(404, "label_not_found")
		}
		if err != nil {
			return err
		}
		var n int64
		if on {
			tag, err := tx.Exec(`insert into conversation_labels (workspace_id, conversation_id, label_id, added_by) values ($1, $2, $3, $4) on conflict do nothing`,
				ag.WorkspaceID, convID, labelID, ag.UserID)
			if err != nil {
				return err
			}
			n = tag.RowsAffected()
		} else {
			tag, err := tx.Exec(`delete from conversation_labels where conversation_id = $1 and label_id = $2`, convID, labelID)
			if err != nil {
				return err
			}
			n = tag.RowsAffected()
		}
		if n > 0 {
			kind := "label_removed"
			if on {
				kind = "label_added"
			}
			b, _ := json.Marshal(map[string]any{"labelId": labelID, "name": name})
			if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, data)
			  values ($1, $2, $3, 'agent', $4, $5, $6)`, core.UUIDv7(), ag.WorkspaceID, convID, ag.UserID, kind, string(b)); err != nil {
				return err
			}
		}
		rows, err := core.Rows(tx, `select l.id, l.name, l.color from conversation_labels cl join labels l on l.id = cl.label_id where cl.conversation_id = $1 order by l.name`, convID)
		if err != nil {
			return err
		}
		labels := make([]map[string]any, len(rows))
		for i, x := range rows {
			labels[i] = toLabel(x)
		}
		out = map[string]any{"conversationId": convID, "labels": labels}
		res := out
		// Rare and small: the whole workspace sees it so list rows stay right.
		_ = conv
		tx.After(func() { a.RT.To([]string{roomWS(ag.WorkspaceID)}, "conversation.labels", res) })
		return nil
	})
	return out, err
}

// ------------------------------------------------------------------ contact reasons

func (a *App) listReasons(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	out := []map[string]any{}
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		rows, err := core.Rows(tx, `select r.id, r.name,
		    (select count(*)::int from conversations c where c.contact_reason_id = r.id and c.resolved_at > now() - interval '30 days') as used
		  from contact_reasons r where r.archived_at is null order by lower(r.name)`)
		for _, x := range rows {
			out = append(out, map[string]any{"id": x["id"], "name": x["name"], "usedLast30Days": x["used"]})
		}
		return err
	})
	return out, err
}

func reasonName(r *http.Request) (string, error) {
	in, err := core.Body(r)
	if err != nil {
		return "", err
	}
	name := in.Str("name", core.StrOpt{Required: true, Trim: true, Min: 1, Max: 100})
	if err := in.Err(); err != nil {
		return "", err
	}
	return *name, nil
}

func (a *App) createReason(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	name, err := reasonName(r)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		dup, err := exists(tx, `select 1 from contact_reasons where archived_at is null and lower(name) = lower($1)`, name)
		if err != nil {
			return err
		}
		if dup {
			return core.Fail(409, "reason_exists")
		}
		id := core.UUIDv7()
		if _, err := tx.Exec(`insert into contact_reasons (id, workspace_id, name) values ($1, $2, $3)`, id, ag.WorkspaceID, name); err != nil {
			return err
		}
		out = map[string]any{"id": id, "name": name, "usedLast30Days": 0}
		return nil
	})
	return out, err
}

func (a *App) renameReason(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	name, err := reasonName(r)
	if err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		dup, err := exists(tx, `select 1 from contact_reasons where archived_at is null and lower(name) = lower($1) and id <> $2`, name, id)
		if err != nil {
			return err
		}
		if dup {
			return core.Fail(409, "reason_exists")
		}
		tag, err := tx.Exec(`update contact_reasons set name = $2 where id = $1 and archived_at is null`, id, name)
		if err == nil && tag.RowsAffected() == 0 {
			return core.Fail(404, "not_found")
		}
		return err
	})
	return map[string]any{"id": id, "name": name}, err
}

func (a *App) archiveReason(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		tag, err := tx.Exec(`update contact_reasons set archived_at = now() where id = $1 and archived_at is null`, id)
		if err == nil && tag.RowsAffected() == 0 {
			return core.Fail(404, "not_found")
		}
		return err
	})
	return map[string]any{"removed": id}, err
}

// ------------------------------------------------------------------ satisfaction report

func (a *App) csatSummary(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	q := core.Query(r)
	days := q.Int("days", 1, 365, false, false, true)
	if err := q.Err(); err != nil {
		return nil, err
	}
	d := int64(30)
	if days != nil {
		d = *days
	}
	var out map[string]any
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		var responses, satisfied int64
		var avg *float64
		if err := tx.QueryRow(`select count(*), round(avg(rating)::numeric, 2)::float, count(*) filter (where rating >= 4)
		  from csat_responses where created_at > now() - make_interval(days => $1)`, d).Scan(&responses, &avg, &satisfied); err != nil {
			return err
		}
		rows, err := core.Rows(tx, `select s.rating, s.comment, s.created_at, s.conversation_id, s.assignee_id, c.name as customer_name
		  from csat_responses s join customers c on c.id = s.customer_id
		  where s.created_at > now() - make_interval(days => $1) order by s.created_at desc limit 20`, d)
		if err != nil {
			return err
		}
		recent := make([]map[string]any, len(rows))
		for i, x := range rows {
			recent[i] = map[string]any{"rating": x["rating"], "comment": x["comment"], "createdAt": x["created_at"],
				"conversationId": x["conversation_id"], "assigneeId": x["assignee_id"], "customerName": x["customer_name"]}
		}
		var pct any
		if responses > 0 {
			pct = (200*satisfied + responses) / (2 * responses) // Math.round
		}
		var average any
		if avg != nil {
			average = *avg
		}
		out = map[string]any{"days": d, "responses": responses, "average": average, "satisfiedPercent": pct, "recent": recent}
		return nil
	})
	return out, err
}
