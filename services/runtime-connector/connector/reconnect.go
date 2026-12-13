package connector

import (
	"context"
	"time"
)

const (
	wakeDetectStep          = 150 * time.Millisecond
	wakeDetectJumpThreshold = 2 * time.Second
)

// sleepWithWakeDetection waits up to delay in bounded 150ms steps while checking
// ctx, cancelCh, and wall-clock jumps. Stripping the monotonic reading via
// Round(0) lets gVisor / Substrate Memory-Restore wall-clock leaps wake the
// reconnect loop immediately instead of burning backoff time.
func sleepWithWakeDetection(ctx context.Context, delay time.Duration, cancelCh <-chan error) (wakeDetected bool, fatalErr error) {
	return sleepWithWakeDetectionClock(ctx, delay, cancelCh, time.Now)
}

func sleepWithWakeDetectionClock(ctx context.Context, delay time.Duration, cancelCh <-chan error, now func() time.Time) (wakeDetected bool, fatalErr error) {
	if ctx.Err() != nil {
		return false, nil
	}
	if cancelCh != nil {
		select {
		case err := <-cancelCh:
			return false, err
		default:
		}
	}
	if delay <= 0 {
		return false, nil
	}
	startWall := now().Round(0)
	prevStepWall := startWall
	remaining := delay
	for remaining > 0 {
		step := min(remaining, wakeDetectStep)
		timer := time.NewTimer(step)
		select {
		case <-ctx.Done():
			timer.Stop()
			return false, nil
		case err := <-cancelCh:
			timer.Stop()
			return false, err
		case <-timer.C:
		}
		currentWall := now().Round(0)
		if currentWall.Sub(prevStepWall) > wakeDetectJumpThreshold || currentWall.Sub(startWall) > delay+wakeDetectJumpThreshold {
			return true, nil
		}
		prevStepWall = currentWall
		remaining -= step
	}
	return false, nil
}
