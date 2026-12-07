package app

import "testing"

// A database failure while checking membership is a server error, not a
// sign-out: the inbox must not log people out because the database hiccupped.
func TestMembershipDBErrorIs500(t *testing.T) {
	owner := signup(t, "DBError")
	expect(t, call(t, "GET", "/v1/me", opts{token: owner.token}), 200)
	sysExec(t, `revoke select on workspace_members from app_user`)
	r := call(t, "GET", "/v1/me", opts{token: owner.token})
	sysExec(t, `grant select on workspace_members to app_user`)
	expect(t, r, 500)
	expect(t, call(t, "GET", "/v1/me", opts{token: owner.token}), 200)
}
