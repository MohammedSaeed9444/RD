package core

import "testing"

func TestPoolConfigAcceptsNodeNoVerify(t *testing.T) {
	for _, url := range []string{
		"postgres://u:p@db.example.com:5432/postgres?sslmode=no-verify",
		"postgres://u:p@db.example.com:5432/postgres?sslmode=no-verify&application_name=rd",
	} {
		pc, err := PoolConfig(url, "", 3)
		if err != nil {
			t.Fatalf("%s: %v", url, err)
		}
		tc := pc.ConnConfig.TLSConfig
		if tc == nil || !tc.InsecureSkipVerify {
			t.Fatalf("%s: want TLS without certificate check, got %+v", url, tc)
		}
		if len(pc.ConnConfig.Fallbacks) != 0 {
			t.Fatalf("%s: must not fall back to a plain connection", url)
		}
	}
	if got := NodeSSLMode("postgres://h/db?sslmode=verify-full"); got != "postgres://h/db?sslmode=verify-full" {
		t.Fatalf("other modes must stay as they are, got %s", got)
	}
}
