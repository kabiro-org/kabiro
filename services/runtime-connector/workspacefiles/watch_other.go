//go:build !linux

package workspacefiles

import (
	"context"
	"os"
)

type Change struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
}

func (s *Source) Watch(ctx context.Context) (<-chan Change, error) {
	s.life.RLock()
	if s.root == nil {
		s.life.RUnlock()
		return nil, os.ErrClosed
	}
	s.watchers.Add(1)
	s.life.RUnlock()
	ch := make(chan Change)
	go func() {
		defer s.watchers.Done()
		defer close(ch)
		select {
		case <-ctx.Done():
		case <-s.ctx.Done():
		}
	}()
	return ch, nil
}
