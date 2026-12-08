package app

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"

	"rd/internal/core"
)

// Chat groups: admins keep the list, choose which agents work each group and
// which apps' new chats start in it. Agents move a chat to another group, and
// it then goes to that group's agents (see assignment.go).

func (a *App) routesGroups(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/groups", a.agent(200, a.listGroups))
	mux.HandleFunc("POST /v1/groups", a.agent(201, a.createGroup))
	mux.HandleFunc("PATCH /v1/groups/{id}", a.agent(200, a.updateGroup))
	mux.HandleFunc("DELETE /v1/groups/{id}", a.agent(200, a.deleteGroup))
	mux.HandleFunc("POST /v1/conversations/{id}/group", a.agent(200, a.moveToGroup))
}

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// uuidList reads an optional array of ids.
func uuidList(in *core.In, k string) ([]string, bool) {
	if !in.Has(k) {
		return nil, false
	}
	list, ok := in.Raw(k).([]any)
	if !ok {
		in.Fail(k, "Expected array")
		return nil, false
	}
	if len(list) > 500 {
		in.Fail(k, "Array must contain at most 500 element(s)")
	}
	out := []string{}
	for _, v := range list {
		s, ok := v.(string)
		if !ok || !uuidRe.MatchString(s) {
			in.Fail(k, "Expected ids")
			continue
		}
		out = append(out, s)
	}
	return out, true
}

func (a *App) listGroups(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	out := []map[string]any{}
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		rows, err := core.Rows(tx, `select g.id, g.name,
		    coalesce((select json_agg(m.user_id order by m.user_id) from chat_group_members m where m.group_id = g.id), '[]') as members,
		    coalesce((select json_agg(p.id order by p.name) from apps p where p.default_group_id = g.id), '[]') as apps
		  from chat_groups g order by g.created_at, lower(g.name)`)
		for _, x := range rows {
			out = append(out, map[string]any{"id": x["id"], "name": x["name"], "memberIds": x["members"], "appIds": x["apps"]})
		}
		return err
	})
	return out, err
}

var driverAppRe = regexp.MustCompile(`(?i)(captain|driver|كابتن|سائق)`)

// isDriverApp says whether an app is the drivers' app, from its name.
func isDriverApp(name string) bool { return driverAppRe.MatchString(name) }

// isSide says whether a group is Captain or Customer, the two that a chat cannot switch between.
func isSide(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	return n == "captain" || n == "customer"
}

func groupName(in *core.In, required bool) *string {
	return in.Str("name", core.StrOpt{Required: required, Trim: true, Min: 1, Max: 60})
}

func (a *App) createGroup(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	name := groupName(in, true)
	if err := in.Err(); err != nil {
		return nil, err
	}
	id := core.UUIDv7()
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		dup, err := exists(tx, `select 1 from chat_groups where lower(name) = lower($1)`, *name)
		if err != nil {
			return err
		}
		if dup {
			return core.Fail(409, "group_exists")
		}
		_, err = tx.Exec(`insert into chat_groups (id, workspace_id, name) values ($1, $2, $3)`, id, ag.WorkspaceID, *name)
		return err
	})
	return map[string]any{"id": id, "name": *name, "memberIds": []string{}, "appIds": []string{}}, err
}

// updateGroup renames a group, and replaces its agents and the apps whose new chats start in it.
func (a *App) updateGroup(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	name := groupName(in, false)
	members, setMembers := uuidList(in, "memberIds")
	apps, setApps := uuidList(in, "appIds")
	if err := in.Err(); err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		found, err := exists(tx, `select 1 from chat_groups where id = $1`, id)
		if err != nil {
			return err
		}
		if !found {
			return core.Fail(404, "not_found")
		}
		if name != nil {
			dup, err := exists(tx, `select 1 from chat_groups where lower(name) = lower($1) and id <> $2`, *name, id)
			if err != nil {
				return err
			}
			if dup {
				return core.Fail(409, "group_exists")
			}
			if _, err := tx.Exec(`update chat_groups set name = $2 where id = $1`, id, *name); err != nil {
				return err
			}
		}
		if setMembers {
			if _, err := tx.Exec(`delete from chat_group_members where group_id = $1`, id); err != nil {
				return err
			}
			tag, err := tx.Exec(`insert into chat_group_members (workspace_id, group_id, user_id)
			  select $1, $2, m.user_id from workspace_members m where m.user_id = any($3::uuid[]) and m.deleted_at is null`,
				ag.WorkspaceID, id, members)
			if err != nil {
				return err
			}
			if int(tag.RowsAffected()) != len(dedupe(members)) {
				return core.Fail(400, "not_a_member")
			}
		}
		if setApps {
			if _, err := tx.Exec(`update apps set default_group_id = null where default_group_id = $1 and not (id = any($2::uuid[]))`, id, apps); err != nil {
				return err
			}
			if _, err := tx.Exec(`update apps set default_group_id = $1 where id = any($2::uuid[])`, id, apps); err != nil {
				return err
			}
		}
		// Who may take which chat changed: waiting chats may now fit someone.
		return a.fillQueue(tx, ag.WorkspaceID)
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": id, "updated": true}, nil
}

func dedupe(ids []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

// deleteGroup removes a group. Its chats and apps are left without a group.
func (a *App) deleteGroup(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		if _, err := tx.Exec(`update conversations set group_id = null where group_id = $1`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`update apps set default_group_id = null where default_group_id = $1`, id); err != nil {
			return err
		}
		tag, err := tx.Exec(`delete from chat_groups where id = $1`, id)
		if err == nil && tag.RowsAffected() == 0 {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		return a.fillQueue(tx, ag.WorkspaceID)
	})
	return map[string]any{"deleted": true}, err
}

// moveToGroup puts a chat in another group. If its agent does not work that
// group, the chat is handed back and goes to one of the group's agents.
// Agents may move their own and unassigned chats; admins any chat.
func (a *App) moveToGroup(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	convID, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	if !in.Has("groupId") {
		in.Fail("groupId", "Required")
	}
	group := in.Str("groupId", core.StrOpt{UUID: true, Nullable: true})
	if err := in.Err(); err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		before, err := lockConv(tx, convID)
		if err != nil {
			return err
		}
		if ag.Role == "agent" && before.AssigneeID != nil && *before.AssigneeID != ag.UserID {
			return core.Fail(403, "forbidden")
		}
		var fromName, toName *string
		if before.GroupID != nil {
			_ = tx.QueryRow(`select name from chat_groups where id = $1`, *before.GroupID).Scan(&fromName)
		}
		if group != nil {
			err := tx.QueryRow(`select name from chat_groups where id = $1`, *group).Scan(&toName)
			if core.NoRows(err) {
				return core.Fail(404, "group_not_found")
			}
			if err != nil {
				return err
			}
		}
		// A driver's chat never goes to Customer, and a customer's chat never to Captain.
		// Which one a chat is comes from its app.
		if toName != nil && isSide(*toName) {
			var app string
			if err := tx.QueryRow(`select name from apps where id = $1`, before.AppID).Scan(&app); err != nil {
				return err
			}
			if isDriverApp(app) != strings.EqualFold(strings.TrimSpace(*toName), "captain") {
				return core.Fail(409, "cannot_switch_captain_customer")
			}
		}
		if deref(before.GroupID) == deref(group) {
			out = before.JSON()
			return nil
		}
		current, err := scanConv(tx.QueryRow(`update conversations set group_id = $2, updated_at = now() where id = $1 returning `+convCols, convID, group))
		if err != nil {
			return err
		}
		data, _ := json.Marshal(map[string]any{"fromGroupId": before.GroupID, "toGroupId": group, "from": fromName, "to": toName})
		if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, data)
		  values ($1, $2, $3, 'agent', $4, 'group_changed', $5)`, core.UUIDv7(), ag.WorkspaceID, convID, ag.UserID, string(data)); err != nil {
			return err
		}
		// Its agent does not work the new group: hand it back so the group's agents get it.
		if current.AssigneeID != nil {
			ok, err := canTakeGroup(tx, *current.AssigneeID, group)
			if err != nil {
				return err
			}
			if !ok {
				prev := *current.AssigneeID
				current, err = scanConv(tx.QueryRow(`update conversations set assignee_id = null, updated_at = now() where id = $1 returning `+convCols, convID))
				if err != nil {
					return err
				}
				d, _ := json.Marshal(map[string]any{"assigneeId": nil, "previousAssigneeId": prev, "reason": "group"})
				if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, data)
				  values ($1, $2, $3, 'agent', $4, 'assigned', $5)`, core.UUIDv7(), ag.WorkspaceID, convID, ag.UserID, string(d)); err != nil {
					return err
				}
			}
		}
		if current.AssigneeID == nil && current.Status == "open" {
			if c, err := a.assignNew(tx, ag.WorkspaceID, convID); err != nil {
				return err
			} else if c != nil {
				current = c
			}
		}
		final := current
		tx.After(func() { a.conversationUpdated(final, true) })
		// The old agent has room now.
		if err := a.fillQueue(tx, ag.WorkspaceID); err != nil {
			return err
		}
		out = current.JSON()
		return nil
	})
	return out, err
}
