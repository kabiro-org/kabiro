package connector

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func waitForChannels(ctx context.Context, a protocol.Assignment, procs *processes.Manager) error {
	return waitForChannelsWithClient(ctx, a, procs, &http.Client{Timeout: 2 * time.Second})
}

func waitForChannelsWithClient(ctx context.Context, a protocol.Assignment, procs *processes.Manager, client *http.Client) error {
	required := make([]protocol.Channel, 0, len(a.Channels))
	for _, ch := range a.Channels {
		if ch.Kind == "ide" {
			return nil
		}
		if proc, ok := a.Process(ch.Name); ok && !proc.ShouldAutoStart() {
			continue
		}
		required = append(required, ch)
	}
	if len(required) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, procutil.ChannelReadinessTimeout)
	defer cancel()
	if len(required) == 1 {
		return waitForSingleChannelWithClient(ctx, a, required[0], procs, client, true)
	}
	probeCtx, cancelProbes := context.WithCancel(ctx)
	defer cancelProbes()
	var (
		wg           sync.WaitGroup
		firstErrOnce sync.Once
		firstErr     error
	)
	for _, ch := range required {
		wg.Go(func() {
			if err := waitForSingleChannelWithClient(probeCtx, a, ch, procs, client, true); err != nil {
				firstErrOnce.Do(func() { firstErr = err; cancelProbes() })
			}
		})
	}
	wg.Wait()
	return firstErr
}

func waitForSingleChannel(ctx context.Context, a protocol.Assignment, ch protocol.Channel, procs *processes.Manager) error {
	wCtx, cancel := context.WithTimeout(ctx, procutil.OnDemandChannelReadinessTimeout)
	defer cancel()
	return waitForSingleChannelWithClient(wCtx, a, ch, procs, &http.Client{Timeout: 2 * time.Second}, false)
}

func waitForSingleChannelWithClient(ctx context.Context, a protocol.Assignment, ch protocol.Channel, procs *processes.Manager, client *http.Client, checkAll bool) error {
	hp := ch.HealthPath
	if hp == "" {
		hp = "/"
	}
	healthURL, lastFailure, failA := strings.TrimSuffix(ch.Target, "/")+hp, "health endpoint has not responded", a
	if !checkAll {
		failA.Channels = []protocol.Channel{ch}
	}
	for attempt := 0; ; attempt++ {
		if procs != nil {
			if err := procs.StartupFailure(failA); err != nil {
				return err
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, healthURL, nil)
		if err != nil {
			return fmt.Errorf("create health request for channel %q: %w", ch.Name, err)
		}
		authorizeAgentRequest(req, ch, a)
		if resp, err := client.Do(req); err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
			resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 400 {
				return nil
			}
			lastFailure = fmt.Sprintf("last health response was HTTP %d", resp.StatusCode)
		} else if ctx.Err() == nil {
			lastFailure = "health connection failed"
		}
		delay := procutil.ChannelReadinessPollInterval
		if attempt == 0 {
			delay = 20 * time.Millisecond
		} else if attempt == 1 {
			delay = 50 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			detail := lastFailure
			if procs != nil {
				if out := procs.StartupDiagnostic(ch.Name, a); out != "" {
					detail += "; " + out
				}
			}
			return fmt.Errorf("channel %q did not become ready: %s: %w", ch.Name, detail, ctx.Err())
		case <-time.After(delay):
		}
	}
}
