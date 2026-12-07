package app

import (
	"context"
	"net/http"
	"time"

	"rd/internal/core"
)

const agentIssuer = "support-platform/agent"

// Agent is who is calling: the member, their workspace and current role.
type Agent struct {
	UserID      string `json:"userId"`
	WorkspaceID string `json:"workspaceId"`
	Role        string `json:"role"`
}

var rank = map[string]int{"agent": 1, "admin": 2, "owner": 3}

// SignAgentToken is the same HS256 token the Node server issued.
func (a *App) SignAgentToken(ag Agent) string {
	return core.SignHS256(a.Cfg.AgentJWTSecret, agentIssuer, ag.UserID, 12*time.Hour, map[string]any{"ws": ag.WorkspaceID, "role": ag.Role})
}

func (a *App) verifyAgentToken(token string) *Agent {
	c, ok := core.VerifyHS256(a.Cfg.AgentJWTSecret, token, agentIssuer)
	if !ok {
		return nil
	}
	sub, _ := c["sub"].(string)
	ws, _ := c["ws"].(string)
	role, _ := c["role"].(string)
	if sub == "" || !core.IsUUID(ws) {
		return nil
	}
	return &Agent{UserID: sub, WorkspaceID: ws, Role: role}
}

// currentMembership re-reads the role: a removal or role change applies at once.
func (a *App) currentMembership(ctx context.Context, claims *Agent) (*Agent, error) {
	var role string
	err := a.DB.Tenant(ctx, claims.WorkspaceID, func(tx *core.Tx) error {
		return tx.QueryRow(`select role::text from workspace_members where user_id = $1 and deleted_at is null`, claims.UserID).Scan(&role)
	})
	if core.NoRows(err) {
		return nil, nil // no longer a member: unauthorized
	}
	if err != nil {
		return nil, err // the database failed: a server error, not a sign-out
	}
	return &Agent{UserID: claims.UserID, WorkspaceID: claims.WorkspaceID, Role: role}, nil
}

func (a *App) authAgent(r *http.Request) (*Agent, error) {
	tok := core.Bearer(r)
	if tok == "" {
		return nil, core.Fail(401, "unauthorized")
	}
	claims := a.verifyAgentToken(tok)
	if claims == nil || !core.IsUUID(claims.UserID) {
		return nil, core.Fail(401, "unauthorized")
	}
	ag, err := a.currentMembership(r.Context(), claims)
	if err != nil {
		return nil, err
	}
	if ag == nil {
		return nil, core.Fail(401, "unauthorized")
	}
	return ag, nil
}

// AgentHandler is a handler for signed-in members.
type AgentHandler func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error)

func (a *App) agent(status int, h AgentHandler) http.HandlerFunc {
	return core.Serve(status, func(w http.ResponseWriter, r *http.Request) (any, error) {
		ag, err := a.authAgent(r)
		if err != nil {
			return nil, err
		}
		return h(w, r, ag)
	})
}

func requireRole(ag *Agent, min string) error {
	if rank[ag.Role] < rank[min] {
		return core.Fail(403, "forbidden")
	}
	return nil
}
