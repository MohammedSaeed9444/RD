package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// HTTPError is what the client sees, e.g. {"error": "token_invalid"} with a status.
type HTTPError struct {
	Status int
	Body   any
}

func (e *HTTPError) Error() string { return fmt.Sprintf("%d %v", e.Status, e.Body) }

// Fail is an error the client sees only as a code.
func Fail(status int, code string) error {
	return &HTTPError{Status: status, Body: map[string]any{"error": code}}
}

// Issue is one validation problem, as zod reported them.
type Issue struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// Invalid answers 400 with the issues.
func Invalid(issues ...Issue) error {
	return &HTTPError{Status: 400, Body: map[string]any{"error": "invalid_request", "issues": issues}}
}

// Handler returns the JSON body or an error.
type Handler func(w http.ResponseWriter, r *http.Request) (any, error)

// WriteJSON sends v as JSON.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// Serve adapts a Handler: status is the success status (201 for creation, like Nest).
func Serve(status int, h Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		out, err := h(w, r)
		if err != nil {
			var he *HTTPError
			if errors.As(err, &he) {
				WriteJSON(w, he.Status, he.Body)
				return
			}
			log.Printf("%s %s: %v", r.Method, r.URL.Path, err)
			WriteJSON(w, 500, map[string]any{"statusCode": 500, "message": "Internal server error"})
			return
		}
		WriteJSON(w, status, out)
	}
}

// Bearer returns the token from "Authorization: Bearer ...".
func Bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, "Bearer ") {
		return ""
	}
	return strings.TrimSpace(h[7:])
}

// ClientIP follows Express "trust proxy 1": the address the nearest proxy saw.
func ClientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			if ip := strings.TrimSpace(parts[len(parts)-1]); net.ParseIP(ip) != nil {
				return ip
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// ------------------------------------------------------------------ input

// In validates one JSON object (a body or a query string).
type In struct {
	m      map[string]any
	issues []Issue
}

// Body reads a JSON object body (up to 1 MB). A missing body is an empty object.
func Body(r *http.Request) (*In, error) {
	data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return nil, Fail(400, "invalid_request")
	}
	in := &In{m: map[string]any{}}
	if len(strings.TrimSpace(string(data))) == 0 {
		return in, nil
	}
	var v any
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.UseNumber()
	if err := dec.Decode(&v); err != nil {
		return nil, &HTTPError{Status: 400, Body: map[string]any{"message": "Unexpected token in JSON", "error": "Bad Request", "statusCode": 400}}
	}
	obj, ok := v.(map[string]any)
	if !ok {
		in.issues = append(in.issues, Issue{"", "Expected object"})
		return in, nil
	}
	in.m = obj
	return in, nil
}

// Query reads the query string (first value of each key).
func Query(r *http.Request) *In { return FromValues(r.URL.Query()) }

// FromValues wraps url.Values.
func FromValues(q url.Values) *In {
	m := map[string]any{}
	for k, v := range q {
		if len(v) > 0 {
			m[k] = v[0]
		}
	}
	return &In{m: m}
}

// Has reports whether the key is present (even as null).
func (in *In) Has(k string) bool { _, ok := in.m[k]; return ok }

// IsNull reports a present null.
func (in *In) IsNull(k string) bool { v, ok := in.m[k]; return ok && v == nil }

// Raw returns the decoded value.
func (in *In) Raw(k string) any { return in.m[k] }

func (in *In) add(path, msg string) { in.issues = append(in.issues, Issue{path, msg}) }

// Fail adds an issue.
func (in *In) Fail(path, msg string) { in.add(path, msg) }

// Err returns the collected issues as a 400, or nil.
func (in *In) Err() error {
	if len(in.issues) == 0 {
		return nil
	}
	return Invalid(in.issues...)
}

// StrOpt describes a string field.
type StrOpt struct {
	Required bool
	Nullable bool
	Trim     bool
	Min, Max int // in UTF-16-ish characters; we count runes
	Pattern  *regexp.Regexp
	PatMsg   string
	Email    bool
	UUID     bool
	Enum     []string
	Default  *string
}

var emailRe = regexp.MustCompile(`^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$`)

// IsEmail is a pragmatic email check, close to zod's.
func IsEmail(s string) bool {
	return len(s) <= 320 && emailRe.MatchString(s) && !strings.Contains(s, "..")
}

// Str reads a string. nil when absent (or null when Nullable).
func (in *In) Str(k string, o StrOpt) *string {
	v, ok := in.m[k]
	if !ok || (v == nil && o.Nullable) {
		if !ok && o.Default != nil {
			d := *o.Default
			return &d
		}
		if !ok && o.Required {
			in.add(k, "Required")
		}
		return nil
	}
	s, isStr := v.(string)
	if !isStr {
		in.add(k, "Expected string")
		return nil
	}
	if o.Trim {
		s = strings.TrimSpace(s)
	}
	n := utf8.RuneCountInString(s)
	if o.Min > 0 && n < o.Min {
		in.add(k, fmt.Sprintf("String must contain at least %d character(s)", o.Min))
		return nil
	}
	if o.Max > 0 && n > o.Max {
		in.add(k, fmt.Sprintf("String must contain at most %d character(s)", o.Max))
		return nil
	}
	if o.Email && !IsEmail(s) {
		in.add(k, "Invalid email")
		return nil
	}
	if o.UUID && !IsUUID(s) {
		in.add(k, "Invalid uuid")
		return nil
	}
	if o.Pattern != nil && !o.Pattern.MatchString(s) {
		msg := o.PatMsg
		if msg == "" {
			msg = "Invalid"
		}
		in.add(k, msg)
		return nil
	}
	if len(o.Enum) > 0 {
		found := false
		for _, e := range o.Enum {
			if e == s {
				found = true
			}
		}
		if !found {
			in.add(k, "Invalid enum value. Expected '"+strings.Join(o.Enum, "' | '")+"'")
			return nil
		}
	}
	return &s
}

// Bool reads a boolean.
func (in *In) Bool(k string, required bool) *bool {
	v, ok := in.m[k]
	if !ok {
		if required {
			in.add(k, "Required")
		}
		return nil
	}
	b, isBool := v.(bool)
	if !isBool {
		in.add(k, "Expected boolean")
		return nil
	}
	return &b
}

// Int reads an integer within [min, max]. Strings are accepted when coerce is set (query strings).
func (in *In) Int(k string, min, max int64, required, nullable, coerce bool) *int64 {
	v, ok := in.m[k]
	if !ok || (v == nil && nullable) {
		if !ok && required {
			in.add(k, "Required")
		}
		return nil
	}
	var n int64
	switch x := v.(type) {
	case json.Number:
		i, err := x.Int64()
		if err != nil {
			in.add(k, "Expected integer")
			return nil
		}
		n = i
	case string:
		if !coerce {
			in.add(k, "Expected number")
			return nil
		}
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err != nil || f != float64(int64(f)) {
			in.add(k, "Expected integer")
			return nil
		}
		n = int64(f)
	default:
		in.add(k, "Expected number")
		return nil
	}
	if n < min || n > max {
		in.add(k, fmt.Sprintf("Number must be between %d and %d", min, max))
		return nil
	}
	return &n
}

// Object reads a nested object.
func (in *In) Object(k string) *In {
	v, ok := in.m[k]
	if !ok || v == nil {
		return nil
	}
	o, isObj := v.(map[string]any)
	if !isObj {
		in.add(k, "Expected object")
		return nil
	}
	return &In{m: o}
}

// Merge copies a nested In's issues under a prefix.
func (in *In) Merge(prefix string, sub *In) {
	if sub == nil {
		return
	}
	for _, is := range sub.issues {
		in.add(prefix+"."+is.Path, is.Message)
	}
}

// UUIDParam validates a path parameter.
func UUIDParam(r *http.Request, name string) (string, error) {
	v := r.PathValue(name)
	if !IsUUID(v) {
		return "", Invalid(Issue{"", "Invalid uuid"})
	}
	return strings.ToLower(v), nil
}

// Ptr returns a pointer to v.
func Ptr[T any](v T) *T { return &v }
