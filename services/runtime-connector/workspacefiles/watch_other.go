//go:build !linux

package workspacefiles

import (
	"context"
	"os"
)

type Change struct {
	Path  string `json:"path"`
	Kind  string `json:"kind"`
	IsDir bool   `json:"isDir,omitempty"`
}

func (s *Source) Watch(ctx context.Context) (<-chan Change, error) {
	if s.ctx.Err() != nil {
		return nil, os.ErrClosed
	}
	s.watchers.Add(1)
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
