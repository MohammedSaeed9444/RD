package core

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"golang.org/x/crypto/scrypt"
)

// UUIDv7 is a time-ordered UUID, so primary keys sort by creation time.
func UUIDv7() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	ms := uint64(time.Now().UnixMilli())
	var t [8]byte
	binary.BigEndian.PutUint64(t[:], ms)
	copy(b[0:6], t[2:8])
	b[6] = (b[6] & 0x0f) | 0x70
	b[8] = (b[8] & 0x3f) | 0x80
	return UUIDString(b)
}

// SHA256 returns the hex digest, as stored for tokens.
func SHA256(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

// RandomToken is a random token with a recognisable prefix, e.g. sk_live_...
func RandomToken(prefix string, n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return prefix + base64.RawURLEncoding.EncodeToString(b)
}

// HashPassword uses the same scrypt parameters and format as the Node server.
func HashPassword(pw string) (string, error) {
	salt := make([]byte, 16)
	_, _ = rand.Read(salt)
	h, err := scrypt.Key([]byte(pw), salt, 16384, 8, 1, 64)
	if err != nil {
		return "", err
	}
	return "scrypt$" + base64.StdEncoding.EncodeToString(salt) + "$" + base64.StdEncoding.EncodeToString(h), nil
}

// VerifyPassword checks a password against a stored hash (nil-safe).
func VerifyPassword(pw string, stored *string) bool {
	if stored == nil {
		return false
	}
	parts := strings.Split(*stored, "$")
	if len(parts) != 3 || parts[0] != "scrypt" {
		return false
	}
	salt, err1 := base64.StdEncoding.DecodeString(parts[1])
	want, err2 := base64.StdEncoding.DecodeString(parts[2])
	if err1 != nil || err2 != nil || len(want) == 0 {
		return false
	}
	got, err := scrypt.Key([]byte(pw), salt, 16384, 8, 1, len(want))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(got, want) == 1
}

// EncryptSecret: AES-256-GCM, stored as iv (12) | tag (16) | ciphertext, like Node.
func EncryptSecret(key []byte, plain string) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	iv := make([]byte, 12)
	_, _ = rand.Read(iv)
	sealed := gcm.Seal(nil, iv, []byte(plain), nil) // ciphertext | tag
	ct, tag := sealed[:len(sealed)-16], sealed[len(sealed)-16:]
	out := make([]byte, 0, 28+len(ct))
	out = append(out, iv...)
	out = append(out, tag...)
	return append(out, ct...), nil
}

// DecryptSecret reverses EncryptSecret.
func DecryptSecret(key []byte, blob []byte) (string, error) {
	if len(blob) < 28 {
		return "", errors.New("short secret")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	sealed := append(append([]byte{}, blob[28:]...), blob[12:28]...)
	plain, err := gcm.Open(nil, blob[:12], sealed, nil)
	return string(plain), err
}

// HMACEqual compares two strings in constant time.
func HMACEqual(a, b string) bool { return hmac.Equal([]byte(a), []byte(b)) }
