package app

import "testing"

func TestHealth(t *testing.T) {
	expect(t, call(t, "GET", "/health", opts{}), 200)
	r := expect(t, call(t, "GET", "/nope", opts{}), 404)
	if str(r.Body, "message") != "Cannot GET /nope" {
		t.Fatal(r.Body)
	}
}
