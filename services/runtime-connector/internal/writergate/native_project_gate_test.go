package writergate

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestNativeWriterGateNeverReopensAfterUnconfirmedFreezeOrRevocation(t *testing.T) {
	if err := (*Gate)(nil).Start(func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	gate := &Gate{}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := gate.Freeze(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled freeze returned %v", err)
	}
	started := false
	if err := gate.Start(func() error { started = true; return nil }); err == nil || started {
		t.Fatal("unconfirmed freeze allowed a new Project writer")
	}
	revoked := errors.New("current authority revoked")
	gate.SetRefresh(func(context.Context) error { return revoked })
	if err := gate.Resume(t.Context()); !errors.Is(err, revoked) || !gate.Frozen() {
		t.Fatal("revocation resumed native writers")
	}
}

func TestNativeWriterGateFreezeAndResumeSerializeOperationsAndRefresh(t *testing.T) {
	refreshed := false
	gate := NewGate(func(context.Context) error {
		refreshed = true
		return nil
	})
	if gate.Frozen() {
		t.Fatal("new gate started frozen")
	}
	release, fenced := gate.EnterOperation()
	if fenced || release == nil {
		t.Fatal("unfrozen gate fenced operation")
	}
	freezeDone := make(chan error, 1)
	go func() {
		freezeDone <- gate.Freeze(t.Context())
	}()
	select {
	case err := <-freezeDone:
		t.Fatalf("Freeze completed while operation was in flight: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	release()
	if err := <-freezeDone; err != nil {
		t.Fatalf("Freeze failed: %v", err)
	}
	if !gate.Frozen() {
		t.Fatal("gate not frozen after Freeze")
	}
	if _, fenced := gate.EnterOperation(); !fenced {
		t.Fatal("frozen gate admitted operation")
	}
	if err := gate.Resume(t.Context()); err != nil {
		t.Fatalf("Resume failed: %v", err)
	}
	if !refreshed || gate.Frozen() {
		t.Fatalf("Resume did not refresh and thaw: refreshed=%v frozen=%v", refreshed, gate.Frozen())
	}
	if err := gate.Start(func() error { return nil }); err != nil {
		t.Fatalf("Start after Resume failed: %v", err)
	}
}
