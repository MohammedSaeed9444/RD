package rt

import (
	"context"
	"encoding/json"
	"sync"

	"github.com/redis/go-redis/v9"
)

// Broker carries room operations to every instance (including this one).
type Broker interface {
	Publish(op Op)
	Subscribe(fn func(Op))
	Close()
}

// localBroker delivers in-process: one instance.
type localBroker struct {
	mu sync.RWMutex
	fn func(Op)
}

func (b *localBroker) Publish(op Op) {
	b.mu.RLock()
	fn := b.fn
	b.mu.RUnlock()
	if fn != nil {
		fn(op)
	}
}
func (b *localBroker) Subscribe(fn func(Op)) { b.mu.Lock(); b.fn = fn; b.mu.Unlock() }
func (b *localBroker) Close()                {}

// RedisBroker publishes on one channel. Each instance delivers its own ops at
// once and skips them when they come back from Redis.
type RedisBroker struct {
	rdb     *redis.Client
	channel string
	self    string
	fn      func(Op)
	cancel  context.CancelFunc
}

type envelope struct {
	From string `json:"from"`
	Op   Op     `json:"op"`
}

// NewRedisBroker subscribes to channel.
func NewRedisBroker(rdb *redis.Client, channel string) *RedisBroker {
	return &RedisBroker{rdb: rdb, channel: channel, self: sid()}
}

func (b *RedisBroker) Publish(op Op) {
	if b.fn != nil {
		b.fn(op)
	}
	data, _ := json.Marshal(envelope{From: b.self, Op: op})
	if err := b.rdb.Publish(context.Background(), b.channel, data).Err(); err != nil {
		logf("redis publish failed: %v", err)
	}
}

func (b *RedisBroker) Subscribe(fn func(Op)) {
	b.fn = fn
	ctx, cancel := context.WithCancel(context.Background())
	b.cancel = cancel
	sub := b.rdb.Subscribe(ctx, b.channel)
	go func() {
		defer sub.Close()
		ch := sub.Channel()
		for {
			select {
			case <-ctx.Done():
				return
			case m, ok := <-ch:
				if !ok {
					return
				}
				var e envelope
				if json.Unmarshal([]byte(m.Payload), &e) != nil || e.From == b.self {
					continue
				}
				fn(e.Op)
			}
		}
	}()
}

func (b *RedisBroker) Close() {
	if b.cancel != nil {
		b.cancel()
	}
}
