package app

import (
	"encoding/json"
	"strings"

	"rd/internal/core"
)

// Automatic distribution, without a workspace-wide lock.
//
// Waiting conversations (open, unassigned) go, oldest first, to the available
// member with the fewest open conversations (workspace_members.open_count, kept
// by a trigger); ties go to whoever was assigned one longest ago. Members marked
// Away get nothing new; a member at the workspace's cap is skipped.
//
// The member is picked with "for update skip locked limit 1": a concurrent
// transaction assigning to that member makes this one take the next least-busy
// member instead of waiting in line.

// Chat groups narrow who may take a chat: a member put in the chat's group, or a
// member in no group at all. A chat with no group, or whose group nobody is in,
// may go to anyone.
const eligibleForGroup = `($G::uuid is null
	  or not exists (select 1 from chat_group_members g where g.group_id = $G::uuid)
	  or exists (select 1 from chat_group_members g where g.group_id = $G::uuid and g.user_id = m.user_id)
	  or not exists (select 1 from chat_group_members g where g.user_id = m.user_id))`

// pickMember locks and returns the best member with room for a chat in this group, or "".
func pickMember(tx *core.Tx, maxOpen *int32, group *string) (string, error) {
	var cap any
	if maxOpen != nil {
		cap = *maxOpen
	}
	var id string
	err := tx.QueryRow(`select m.user_id::text from workspace_members m
	  where m.is_available and m.deleted_at is null and ($1::int is null or m.open_count < $1::int)
	    and `+strings.ReplaceAll(eligibleForGroup, "$G", "$2")+`
	  order by m.open_count, m.last_assigned_at nulls first, m.user_id
	  limit 1 for update of m skip locked`, cap, group).Scan(&id)
	if core.NoRows(err) {
		return "", nil
	}
	return id, err
}

// assignTo gives an unassigned conversation to a member (system, reason auto).
func (a *App) assignTo(tx *core.Tx, ws, convID, member string) (*Conv, error) {
	c, err := scanConv(tx.QueryRow(`update conversations set assignee_id = $2, updated_at = now()
	  where id = $1 and assignee_id is null and status = 'open' returning `+convCols, convID, member))
	if core.NoRows(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	data, _ := json.Marshal(map[string]any{"assigneeId": member, "previousAssigneeId": nil, "reason": "auto"})
	if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, kind, data)
	  values ($1, $2, $3, 'system', 'assigned', $4)`, core.UUIDv7(), ws, convID, string(data)); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`update workspace_members set last_assigned_at = now() where user_id = $1`, member); err != nil {
		return nil, err
	}
	tx.After(func() {
		a.conversationUpdated(c, true)
		a.notifyAgents([]string{member}, map[string]any{"kind": "assigned", "conversationId": convID})
	})
	return c, nil
}

// assignNew places one new (or reopened, unassigned) conversation.
func (a *App) assignNew(tx *core.Tx, ws, convID string) (*Conv, error) {
	s, err := a.settings(tx, ws)
	if err != nil || !s.AutoAssign {
		return nil, err
	}
	var group *string
	if err := tx.QueryRow(`select group_id::text from conversations where id = $1`, convID).Scan(&group); err != nil {
		return nil, err
	}
	member, err := pickMember(tx, s.MaxOpen, group)
	if err != nil || member == "" {
		return nil, err
	}
	return a.assignTo(tx, ws, convID, member)
}

// canTakeGroup says whether a member may hold a chat in this group.
func canTakeGroup(tx *core.Tx, member string, group *string) (bool, error) {
	var ok bool
	err := tx.QueryRow(`select `+strings.ReplaceAll(eligibleForGroup, "$G", "$2")+` from (select $1::uuid as user_id) m`, member, group).Scan(&ok)
	return ok, err
}

// fillQueue runs when capacity may have appeared (someone became Available,
// resolved, was unassigned, or the cap rose): waiting conversations, oldest
// first, while someone has room.
func (a *App) fillQueue(tx *core.Tx, ws string) error {
	s, err := a.settings(tx, ws)
	if err != nil || !s.AutoAssign {
		return err
	}
	// Oldest first. A chat whose group has nobody free is skipped, so the chats
	// behind it in other groups still move.
	type waiting struct {
		id    string
		group *string
	}
	rows, err := tx.Query(`select id::text, group_id::text from conversations where status = 'open' and assignee_id is null
	  order by created_at limit 200`)
	if err != nil {
		return err
	}
	var queue []waiting
	for rows.Next() {
		var w waiting
		if err := rows.Scan(&w.id, &w.group); err != nil {
			rows.Close()
			return err
		}
		queue = append(queue, w)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	full := map[string]bool{} // groups with nobody free, "" for no group
	for _, w := range queue {
		key := deref(w.group)
		if full[key] {
			continue
		}
		member, err := pickMember(tx, s.MaxOpen, w.group)
		if err != nil {
			return err
		}
		if member == "" {
			full[key] = true
			continue
		}
		if _, err := a.assignTo(tx, ws, w.id, member); err != nil {
			return err
		}
	}
	return nil
}
