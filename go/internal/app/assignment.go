package app

import (
	"encoding/json"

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

// pickMember locks and returns the best member with room, or "".
func pickMember(tx *core.Tx, maxOpen *int32) (string, error) {
	var cap any
	if maxOpen != nil {
		cap = *maxOpen
	}
	var id string
	err := tx.QueryRow(`select user_id::text from workspace_members
	  where is_available and deleted_at is null and ($1::int is null or open_count < $1::int)
	  order by open_count, last_assigned_at nulls first, user_id
	  limit 1 for update skip locked`, cap).Scan(&id)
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
	member, err := pickMember(tx, s.MaxOpen)
	if err != nil || member == "" {
		return nil, err
	}
	return a.assignTo(tx, ws, convID, member)
}

// fillQueue runs when capacity may have appeared (someone became Available,
// resolved, was unassigned, or the cap rose): waiting conversations, oldest
// first, while someone has room.
func (a *App) fillQueue(tx *core.Tx, ws string) error {
	s, err := a.settings(tx, ws)
	if err != nil || !s.AutoAssign {
		return err
	}
	for i := 0; i < 100; i++ {
		var convID string
		err := tx.QueryRow(`select id::text from conversations where status = 'open' and assignee_id is null
		  order by created_at limit 1 for update skip locked`).Scan(&convID)
		if core.NoRows(err) {
			return nil
		}
		if err != nil {
			return err
		}
		member, err := pickMember(tx, s.MaxOpen)
		if err != nil || member == "" {
			return err
		}
		if _, err := a.assignTo(tx, ws, convID, member); err != nil {
			return err
		}
	}
	return nil
}
