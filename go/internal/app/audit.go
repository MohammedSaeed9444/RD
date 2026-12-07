package app

import (
	"encoding/json"
	"log"
	"net/http"
	"sync"

	"rd/internal/core"
)

// AuditEntry is one line in a workspace's activity log (insert only).
type AuditEntry struct {
	WorkspaceID string
	ActorUserID string
	Action      string
	TargetType  string
	TargetID    string
	IP          string
	Data        map[string]any
}

func audit(tx *core.Tx, e AuditEntry) error {
	data := e.Data
	if data == nil {
		data = map[string]any{}
	}
	b, _ := json.Marshal(data)
	_, err := tx.Exec(`insert into audit_logs (id, workspace_id, actor_user_id, action, target_type, target_id, ip_address, data)
	  values ($1, $2, $3, $4, $5, $6, $7::inet, $8)`,
		core.UUIDv7(), e.WorkspaceID, nilIfEmpty(e.ActorUserID), e.Action, nilIfEmpty(e.TargetType), nilIfEmpty(e.TargetID), nilIfEmpty(e.IP), string(b))
	return err
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (a *App) auditLogs(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	var out []map[string]any
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) (err error) {
		out, err = core.Rows(tx, `select id, actor_user_id, action, target_type, target_id, host(ip_address) as ip_address, data, created_at
		  from audit_logs order by created_at desc limit 200`)
		return
	})
	return out, err
}

func (a *App) operatorAccessLog(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "owner"); err != nil {
		return nil, err
	}
	var out []map[string]any
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) (err error) {
		out, err = core.Rows(tx, `select id, reason, scope, target_id, created_at from admin_access_log order by created_at desc limit 200`)
		return
	})
	return out, err
}

// Mail is one email.
type Mail struct {
	To, Subject, Text string
}

// Mailer: no provider is chosen yet, so mail is printed and kept for tests.
type Mailer struct {
	Quiet bool
	mu    sync.Mutex
	sent  []Mail
}

func (m *Mailer) Send(mail Mail) {
	m.mu.Lock()
	m.sent = append(m.sent, mail)
	if len(m.sent) > 200 {
		m.sent = m.sent[1:]
	}
	m.mu.Unlock()
	if !m.Quiet {
		log.Printf("[mail] to=%s subject=%q\n%s\n", mail.To, mail.Subject, mail.Text)
	}
}

// Sent returns a copy of recent mail.
func (m *Mailer) Sent() []Mail {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]Mail{}, m.sent...)
}
