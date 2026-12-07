package terminal

import (
	"context"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/writergate"
)

func TestTerminalCommandUsesExistingPTYWithoutStealingBrowserAttachment(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	manager := NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(protocol.Message) error { return nil })
	t.Cleanup(func() { cancel(); manager.CloseAll() })
	id := "20000000-0000-4000-8000-000000000001"
	input := protocol.CommandRequest{ID: id, Digest: strings.Repeat("a", 64)}
	opened, err := manager.OpenCommand(input)
	if err != nil || opened.State != "running" || opened.PID <= 0 {
		t.Fatal("PTY did not open", err)
	}
	manager.Attach(protocol.Message{StreamID: "owned-browser", Path: "/" + id})
	if _, err := manager.InputCommand(CommandInput{ID: id, Input: []byte("V=retained; printf '__begin__%s__end__\\n' \"$V\"\n")}, false); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	var observed protocol.CommandView
	for time.Now().Before(deadline) {
		observed, err = manager.ReadCommand(protocol.CommandRead{ID: id})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(observed.Stdout), "__begin__retained__end__") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !strings.Contains(string(observed.Stdout), "__begin__retained__end__") {
		t.Fatal("same PTY shell state was not observed")
	}
	manager.mutex.Lock()
	attachment := manager.sessions[id].attachment
	manager.mutex.Unlock()
	if attachment != "owned-browser" {
		t.Fatal("MCP reading stole the browser attachment")
	}
	if _, err := manager.InputCommand(CommandInput{ID: id, Columns: 90, Rows: 25}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.InputCommand(CommandInput{ID: id, Columns: 1, Rows: 25}, true); err == nil {
		t.Fatal("invalid PTY size was accepted")
	}
	closed, err := manager.CloseCommand(protocol.CommandRead{ID: id})
	if err != nil || closed.State != "cancelled" || closed.PID != opened.PID {
		t.Fatal("wrong PTY close", err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		observed, err = manager.ReadCommand(protocol.CommandRead{ID: id})
		if err == nil && observed.State == "cancelled" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err != nil || observed.State != "cancelled" {
		t.Fatal("closed PTY outcome was not retained", err)
	}
	repeated, err := manager.OpenCommand(input)
	if err != nil || repeated.State != "cancelled" || repeated.PID != opened.PID {
		t.Fatal("repeated open replaced an exited PTY", err)
	}
}

func TestTerminalCommandScrollbackPagesReportMissingHistory(t *testing.T) {
	manager := NewManager(context.Background(), protocol.Assignment{}, func(protocol.Message) error { return nil })
	id := "20000000-0000-4000-8000-000000000002"
	manager.completed[id] = protocol.CommandView{ID: id, Digest: strings.Repeat("b", 64), State: "exited",
		Stdout: []byte(strings.Repeat("x", maxTerminalScrollback)), StdoutFrom: 100, StdoutNext: 100 + maxTerminalScrollback}
	first, err := manager.ReadCommand(protocol.CommandRead{ID: id})
	if err != nil || !first.OutputLost || first.StdoutFrom != 100 || len(first.Stdout) != 16384 {
		t.Fatal("terminal page lost its bounds", err)
	}
	next, err := manager.ReadCommand(protocol.CommandRead{ID: id, Stdout: first.StdoutNext})
	if err != nil || next.OutputLost || next.StdoutFrom != first.StdoutNext || len(next.Stdout) != 16384 {
		t.Fatal("terminal cursor replayed output", err)
	}
}

func TestTerminalAttachReleasesMutexBeforeClosingReplacedStream(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	inCloseSend := make(chan struct{})
	releaseCloseSend := make(chan struct{})
	manager := NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(message protocol.Message) error {
		if message.Type == "stream-close" && message.StreamID == "stream-1" {
			close(inCloseSend)
			<-releaseCloseSend
		}
		return nil
	})
	t.Cleanup(func() { cancel(); manager.CloseAll() })
	manager.Attach(protocol.Message{StreamID: "stream-1", Path: "/terminal-replace"})
	attachDone := make(chan struct{})
	go func() {
		defer close(attachDone)
		manager.Attach(protocol.Message{StreamID: "stream-2", Path: "/terminal-replace"})
	}()
	select {
	case <-inCloseSend:
	case <-time.After(3 * time.Second):
		t.Fatal("replacement Attach did not send stream-close for replaced stream")
	}
	countDone := make(chan int, 1)
	go func() { countDone <- manager.SessionCount() }()
	select {
	case count := <-countDone:
		if count != 1 {
			t.Fatalf("expected 1 terminal session, got %d", count)
		}
	case <-time.After(time.Second):
		close(releaseCloseSend)
		t.Fatal("Attach held manager.mutex across stream-close control write")
	}
	close(releaseCloseSend)
	select {
	case <-attachDone:
	case <-time.After(3 * time.Second):
		t.Fatal("replacement Attach did not finish")
	}
}

func TestTerminalStartReleasesMutexDuringStartNativeWriter(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	gate := writergate.NewGate(nil)
	assignment := protocol.Assignment{WorkspaceFolder: t.TempDir()}
	assignment.SetNativeWriters(gate)
	manager := NewManager(ctx, assignment, func(protocol.Message) error { return nil })
	t.Cleanup(func() { cancel(); manager.CloseAll() })

	held := make(chan struct{})
	release := make(chan struct{})
	gateDone := make(chan struct{})
	go func() {
		defer close(gateDone)
		_ = gate.Start(func() error {
			close(held)
			<-release
			return nil
		})
	}()
	<-held

	id := "20000000-0000-4000-8000-000000000099"
	openDone := make(chan error, 1)
	go func() {
		_, err := manager.OpenCommand(protocol.CommandRequest{ID: id, Digest: strings.Repeat("f", 64)})
		openDone <- err
	}()

	// Wait until OpenCommand registers the starting slot and releases manager.mutex.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		manager.mutex.Lock()
		_, isStarting := manager.starting[id]
		manager.mutex.Unlock()
		if isStarting {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	countDone := make(chan int, 1)
	go func() { countDone <- manager.SessionCount() }()
	select {
	case count := <-countDone:
		if count != 0 {
			close(release)
			t.Fatalf("expected 0 started sessions while blocked in StartNativeWriter, got %d", count)
		}
	case <-time.After(time.Second):
		close(release)
		t.Fatal("OpenCommand held manager.mutex across StartNativeWriter")
	}
	close(release)
	<-gateDone
	if err := <-openDone; err != nil {
		t.Fatalf("OpenCommand failed after writer gate released: %v", err)
	}
}
