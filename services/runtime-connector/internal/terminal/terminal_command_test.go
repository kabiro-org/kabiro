package terminal

import (
	"context"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/writergate"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestTerminalCommandUsesExistingPTYWithoutStealingBrowserAttachment(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	mgr := NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(protocol.Message) error { return nil })
	t.Cleanup(func() { cancel(); mgr.CloseAll() })
	id := "20000000-0000-4000-8000-000000000001"
	in := protocol.CommandRequest{ID: id, Digest: strings.Repeat("a", 64)}
	opened, err := mgr.OpenCommand(in)
	if err != nil || opened.State != "running" || opened.PID <= 0 {
		t.Fatal("PTY did not open", err)
	}
	mgr.Attach(protocol.Message{StreamID: "owned-browser", Path: "/" + id})
	_, err = mgr.InputCommand(CommandInput{ID: id, Input: []byte("V=retained; printf '__begin__%s__end__\\n' \"$V\"\n")}, false)
	must(t, err)
	var obs protocol.CommandView
	for d := time.Now().Add(5 * time.Second); time.Now().Before(d); time.Sleep(10 * time.Millisecond) {
		obs, err = mgr.ReadCommand(protocol.CommandRead{ID: id})
		must(t, err)
		if strings.Contains(string(obs.Stdout), "__begin__retained__end__") {
			break
		}
	}
	if !strings.Contains(string(obs.Stdout), "__begin__retained__end__") {
		t.Fatal("same PTY shell state was not observed")
	}
	mgr.mutex.Lock()
	att := mgr.sessions[id].attachment
	mgr.mutex.Unlock()
	if att != "owned-browser" {
		t.Fatal("MCP reading stole the browser attachment")
	}
	_, err = mgr.InputCommand(CommandInput{ID: id, Columns: 90, Rows: 25}, true)
	must(t, err)
	if _, err := mgr.InputCommand(CommandInput{ID: id, Columns: 1, Rows: 25}, true); err == nil {
		t.Fatal("invalid PTY size was accepted")
	}
	if closed, err := mgr.CloseCommand(protocol.CommandRead{ID: id}); err != nil || closed.State != "cancelled" || closed.PID != opened.PID {
		t.Fatal("wrong PTY close", err)
	}
	for d := time.Now().Add(5 * time.Second); time.Now().Before(d); time.Sleep(10 * time.Millisecond) {
		if obs, err = mgr.ReadCommand(protocol.CommandRead{ID: id}); err == nil && obs.State == "cancelled" {
			break
		}
	}
	if err != nil || obs.State != "cancelled" {
		t.Fatal("closed PTY outcome was not retained", err)
	}
	if rep, err := mgr.OpenCommand(in); err != nil || rep.State != "cancelled" || rep.PID != opened.PID {
		t.Fatal("repeated open replaced an exited PTY", err)
	}
}

func TestTerminalCommandScrollbackPagesReportMissingHistory(t *testing.T) {
	mgr := NewManager(context.Background(), protocol.Assignment{}, func(protocol.Message) error { return nil })
	id := "20000000-0000-4000-8000-000000000002"
	mgr.completed[id] = protocol.CommandView{ID: id, Digest: strings.Repeat("b", 64), State: "exited", Stdout: []byte(strings.Repeat("x", maxTerminalScrollback)), StdoutFrom: 100, StdoutNext: 100 + maxTerminalScrollback}
	first, err := mgr.ReadCommand(protocol.CommandRead{ID: id})
	if err != nil || !first.OutputLost || first.StdoutFrom != 100 || len(first.Stdout) != 16384 {
		t.Fatal("terminal page lost its bounds", err)
	}
	if next, err := mgr.ReadCommand(protocol.CommandRead{ID: id, Stdout: first.StdoutNext}); err != nil || next.OutputLost || next.StdoutFrom != first.StdoutNext || len(next.Stdout) != 16384 {
		t.Fatal("terminal cursor replayed output", err)
	}
}

func TestTerminalAttachReleasesMutexBeforeClosingReplacedStream(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	inClose, release := make(chan struct{}), make(chan struct{})
	mgr := NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(m protocol.Message) error {
		if m.Type == "stream-close" && m.StreamID == "stream-1" {
			close(inClose)
			<-release
		}
		return nil
	})
	t.Cleanup(func() { cancel(); mgr.CloseAll() })
	mgr.Attach(protocol.Message{StreamID: "stream-1", Path: "/terminal-replace"})
	attachDone := make(chan struct{})
	go func() { defer close(attachDone); mgr.Attach(protocol.Message{StreamID: "stream-2", Path: "/terminal-replace"}) }()
	select {
	case <-inClose:
	case <-time.After(3 * time.Second):
		t.Fatal("replacement Attach did not send stream-close for replaced stream")
	}
	countDone := make(chan int, 1)
	go func() { countDone <- mgr.SessionCount() }()
	select {
	case c := <-countDone:
		if c != 1 {
			t.Fatalf("expected 1 terminal session, got %d", c)
		}
	case <-time.After(time.Second):
		close(release)
		t.Fatal("Attach held manager.mutex across stream-close control write")
	}
	close(release)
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
	a := protocol.Assignment{WorkspaceFolder: t.TempDir()}
	a.SetNativeWriters(gate)
	mgr := NewManager(ctx, a, func(protocol.Message) error { return nil })
	t.Cleanup(func() { cancel(); mgr.CloseAll() })
	held, release, gateDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() { defer close(gateDone); _ = gate.Start(func() error { close(held); <-release; return nil }) }()
	<-held
	id := "20000000-0000-4000-8000-000000000099"
	openDone := make(chan error, 1)
	go func() { _, err := mgr.OpenCommand(protocol.CommandRequest{ID: id, Digest: strings.Repeat("f", 64)}); openDone <- err }()
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d); time.Sleep(5 * time.Millisecond) {
		mgr.mutex.Lock()
		_, ok := mgr.starting[id]
		mgr.mutex.Unlock()
		if ok {
			break
		}
	}
	countDone := make(chan int, 1)
	go func() { countDone <- mgr.SessionCount() }()
	select {
	case c := <-countDone:
		if c != 0 {
			close(release)
			t.Fatalf("expected 0 started sessions while blocked in StartNativeWriter, got %d", c)
		}
	case <-time.After(time.Second):
		close(release)
		t.Fatal("OpenCommand held manager.mutex across StartNativeWriter")
	}
	close(release)
	<-gateDone
	must(t, <-openDone)
}
