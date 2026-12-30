package terminal

import (
	"context"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func TestCloseAllJoinsTerminalReaders(t *testing.T) {
	for _, count := range []int{1, 3} {
		t.Run(string(rune('0'+count)), func(t *testing.T) {
			m := NewManager(context.Background(), protocol.Assignment{WorkspaceFolder: t.TempDir()}, nil)
			defer m.CloseAll()
			sessions := make([]*terminalSession, 0, count)
			for i := range count {
				s, _, _, err := m.getOrStart(string(rune('a' + i)))
				if err != nil {
					t.Fatal(err)
				}
				sessions = append(sessions, s)
			}
			done := make(chan struct{})
			go func() { m.CloseAll(); close(done) }()
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("CloseAll did not join PTY readers and shell processes")
			}
			for _, s := range sessions {
				if s.command.ProcessState == nil {
					t.Fatal("CloseAll returned before shell Wait completed")
				}
				select {
				case <-s.writeExited:
				default:
					t.Fatal("CloseAll returned before terminal writer exited")
				}
			}
			if _, _, _, err := m.getOrStart("late"); err == nil {
				t.Fatal("terminal admitted after CloseAll")
			}
		})
	}
}
