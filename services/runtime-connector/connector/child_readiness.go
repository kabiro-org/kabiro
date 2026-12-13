package connector

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func waitForChannels(ctx context.Context, assignment protocol.Assignment, procs *processes.Manager) error {
	return waitForChannelsWithClient(ctx, assignment, procs, &http.Client{Timeout: 2 * time.Second})
}

func waitForChannelsWithClient(ctx context.Context, assignment protocol.Assignment, procs *processes.Manager, client *http.Client) error {
	for _, channel := range assignment.Channels {
		if channel.Kind == "ide" {
			// This child owns real PTYs. No editor lives in execution, and App
			// or Agent health must not gate its authenticated connection.
			return nil
		}
	}
	// A refused TCP connection is fast, not evidence that an App exhausted its
	// startup window. Share one elapsed lifecycle window across all required
	// channels; caller cancellation and real process failures still end it early.
	ctx, cancel := context.WithTimeout(ctx, procutil.ChannelReadinessTimeout)
	defer cancel()
	for _, channel := range assignment.Channels {
		if proc, ok := assignment.Process(channel.Name); ok && !proc.ShouldAutoStart() {
			continue
		}
		if err := waitForSingleChannelWithClient(ctx, assignment, channel, procs, client, true); err != nil {
			return err
		}
	}
	return nil
}

func waitForSingleChannel(ctx context.Context, assignment protocol.Assignment, channel protocol.Channel, procs *processes.Manager) error {
	waitCtx, cancel := context.WithTimeout(ctx, procutil.OnDemandChannelReadinessTimeout)
	defer cancel()
	return waitForSingleChannelWithClient(waitCtx, assignment, channel, procs, &http.Client{Timeout: 2 * time.Second}, false)
}

func waitForSingleChannelWithClient(ctx context.Context, assignment protocol.Assignment, channel protocol.Channel, procs *processes.Manager, client *http.Client, checkAllChannels bool) error {
	healthPath := channel.HealthPath
	if healthPath == "" {
		healthPath = "/"
	}
	healthURL := strings.TrimSuffix(channel.Target, "/") + healthPath
	lastFailure := "health endpoint has not responded"
	readinessFailure := func(cause error) error {
		detail := lastFailure
		if procs != nil {
			if output := procs.StartupDiagnostic(channel.Name, assignment); output != "" {
				detail += "; " + output
			}
		}
		if cause != nil {
			return fmt.Errorf("channel %q did not become ready: %s: %w", channel.Name, detail, cause)
		}
		return fmt.Errorf("channel %q did not become ready: %s", channel.Name, detail)
	}
	failureAssignment := assignment
	if !checkAllChannels {
		failureAssignment.Channels = []protocol.Channel{channel}
	}
	for {
		if procs != nil {
			if err := procs.StartupFailure(failureAssignment); err != nil {
				return err
			}
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, healthURL, nil)
		if err != nil {
			return fmt.Errorf("create health request for channel %q: %w", channel.Name, err)
		}
		authorizeAgentRequest(request, channel, assignment)
		response, err := client.Do(request)
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64<<10))
			response.Body.Close()
			if response.StatusCode >= 200 && response.StatusCode < 400 {
				return nil
			}
			lastFailure = fmt.Sprintf("last health response was HTTP %d", response.StatusCode)
		} else if ctx.Err() == nil {
			// Do not retain response bodies or a URL-bearing transport error.
			// Either may contain Project credentials. Preserve any earlier
			// failure detail when this probe ended because the window expired.
			lastFailure = "health connection failed"
		}
		select {
		case <-ctx.Done():
			return readinessFailure(ctx.Err())
		case <-time.After(procutil.ChannelReadinessPollInterval):
		}
	}
}
