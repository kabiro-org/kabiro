package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	browserAuthorityPath         = "/kabiro/browser/config/authority.json"
	browserAuthorityPollInterval = 500 * time.Millisecond
)

type browserAuthority struct {
	SessionID string    `json:"sessionId"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func readBrowserAuthority(path string) (browserAuthority, error) {
	authority, _, err := readBrowserAuthorityWithInfo(path)
	return authority, err
}

func readBrowserAuthorityWithInfo(path string) (browserAuthority, os.FileInfo, error) {
	invalid := errors.New("browser execution authority is unavailable or expired")
	file, err := os.Open(path)
	if err != nil {
		return browserAuthority{}, nil, invalid
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1024 {
		return browserAuthority{}, nil, invalid
	}
	content, err := io.ReadAll(io.LimitReader(file, 1025))
	if err != nil {
		return browserAuthority{}, nil, invalid
	}
	var authority browserAuthority
	decoder := json.NewDecoder(bytes.NewReader(content))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&authority) != nil || decoder.Decode(new(any)) != io.EOF ||
		!protocol.IdentityPattern.MatchString(authority.SessionID) || time.Until(authority.ExpiresAt) <= 0 ||
		time.Until(authority.ExpiresAt) > 30*time.Second {
		return browserAuthority{}, nil, invalid
	}
	return authority, info, nil
}

// Both the gateway and unprivileged worker enforce this lease independently.
// A lost controller cannot leave background page requests alive.
// The gateway atomically replaces this ephemeral lease file, never a database log.
func browserAuthorityContext(parent context.Context, path string) (context.Context, context.CancelFunc, error) {
	authority, lastInfo, err := readBrowserAuthorityWithInfo(path)
	if err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	go func() {
		defer cancel()
		timer := time.NewTimer(time.Until(authority.ExpiresAt))
		defer timer.Stop()
		ticker := time.NewTicker(browserAuthorityPollInterval)
		defer ticker.Stop()
		refresh := func(forceRead bool) bool {
			if !forceRead {
				info, err := os.Stat(path)
				if err != nil || !info.Mode().IsRegular() {
					return false
				}
				if os.SameFile(lastInfo, info) && info.ModTime().Equal(lastInfo.ModTime()) && info.Size() == lastInfo.Size() {
					return true
				}
			}
			current, info, err := readBrowserAuthorityWithInfo(path)
			if err != nil || current.SessionID != authority.SessionID {
				return false
			}
			lastInfo = info
			if !current.ExpiresAt.Equal(authority.ExpiresAt) {
				authority = current
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(time.Until(authority.ExpiresAt))
			} else if forceRead {
				return false
			}
			return true
		}
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				if !refresh(true) {
					return
				}
			case <-ticker.C:
				if !refresh(false) {
					return
				}
			}
		}
	}()
	return ctx, cancel, nil
}
