//go:build linux

package procutil

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReadProcStatSummaryHandlesSpacesAndParensInComm(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "stat")
	// Format matches Linux /proc/<pid>/stat with spaces and ')' inside (comm).
	sample := "42 (node (worker) 1) Z 1 42 42 0 -1 4194304 10 0 0 0 0 0 0 0 20 0 1 0 987654 0 0\n"
	if err := os.WriteFile(path, []byte(sample), 0o600); err != nil {
		t.Fatal(err)
	}
	state, ppid, startTime, ok := readProcStatSummary(path)
	if !ok {
		t.Fatalf("expected ok=true")
	}
	if state != 'Z' || ppid != 1 || startTime != "987654" {
		t.Fatalf("got state=%q ppid=%d startTime=%q", state, ppid, startTime)
	}
}
