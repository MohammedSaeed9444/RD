package core

import (
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// SignHS256 signs claims with HS256, adding iat/exp/iss/sub like jsonwebtoken does.
func SignHS256(secret []byte, issuer, subject string, ttl time.Duration, extra map[string]any) string {
	now := time.Now()
	claims := jwt.MapClaims{"iat": now.Unix(), "exp": now.Add(ttl).Unix(), "iss": issuer, "sub": subject}
	for k, v := range extra {
		claims[k] = v
	}
	s, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(secret)
	return s
}

// VerifyHS256 checks signature, expiry and issuer and returns the claims.
func VerifyHS256(secret []byte, token, issuer string) (jwt.MapClaims, bool) {
	claims := jwt.MapClaims{}
	t, err := jwt.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) { return secret, nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithIssuer(issuer), jwt.WithExpirationRequired())
	if err != nil || !t.Valid {
		return nil, false
	}
	return claims, true
}
