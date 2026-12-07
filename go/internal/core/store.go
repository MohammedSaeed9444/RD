package core

import (
	"context"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Store keeps short-lived keys: used identity-token IDs (replay protection)
// and rate-limit counters. Redis when configured, so every instance shares
// them; otherwise memory, which is right for a single instance.
type Store struct {
	Redis *redis.Client

	mu        sync.Mutex
	mem       map[string]*entry
	lastSweep time.Time
}

type entry struct {
	value   int64
	expires time.Time
}

// NewStore connects to Redis when url is set.
func NewStore(url string) (*Store, error) {
	s := &Store{mem: map[string]*entry{}}
	if url != "" {
		opt, err := redis.ParseURL(url)
		if err != nil {
			return nil, err
		}
		s.Redis = redis.NewClient(opt)
	}
	return s, nil
}

// Claim sets key only if absent. False if it already existed.
func (s *Store) Claim(ctx context.Context, key string, ttl time.Duration) (bool, error) {
	if ttl < time.Second {
		ttl = time.Second
	}
	if s.Redis != nil {
		return s.Redis.SetNX(ctx, key, "1", ttl).Result()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep()
	if e, ok := s.mem[key]; ok && e.expires.After(time.Now()) {
		return false, nil
	}
	s.mem[key] = &entry{value: 1, expires: time.Now().Add(ttl)}
	return true, nil
}

// Incr increments a counter that expires ttl after it is first created.
func (s *Store) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	if s.Redis != nil {
		n, err := s.Redis.Incr(ctx, key).Result()
		if err == nil && n == 1 {
			s.Redis.Expire(ctx, key, ttl)
		}
		return n, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep()
	if e, ok := s.mem[key]; ok && e.expires.After(time.Now()) {
		e.value++
		return e.value, nil
	}
	s.mem[key] = &entry{value: 1, expires: time.Now().Add(ttl)}
	return 1, nil
}

func (s *Store) sweep() {
	now := time.Now()
	if now.Sub(s.lastSweep) < 10*time.Second {
		return
	}
	s.lastSweep = now
	for k, e := range s.mem {
		if !e.expires.After(now) {
			delete(s.mem, k)
		}
	}
}

func (s *Store) Close() {
	if s.Redis != nil {
		_ = s.Redis.Close()
	}
}
