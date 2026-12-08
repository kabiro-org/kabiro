//go:build linux || darwin

package browser

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func TestBrowserConfigurationWithBootstrapUmask(t *testing.T) {
	if os.Getenv("KABIRO_BROWSER_CONFIG_FIXTURE") != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestBrowserConfigurationWithBootstrapUmask$", "-test.v")
		cmd.Env = append(os.Environ(), "KABIRO_BROWSER_CONFIG_FIXTURE=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("production umask fixture failed: %v: %s", err, out)
		}
		return
	}
	syscall.Umask(0077)
	root := os.Getenv("KABIRO_BROWSER_CONFIG_ROOT")
	native := root != ""
	if !native {
		root = t.TempDir()
	}
	mustOK(t, os.Chmod(root, 0700))
	apps, err := json.Marshal([]protocol.Channel{
		{Name: "app", Kind: "app", Target: "http://127.0.0.1:4321"},
		{Name: "app-forms-api", Kind: "app", Target: "http://127.0.0.1:3001"},
		{Name: "app-forms-admin", Kind: "app", Target: "http://127.0.0.1:3002"},
		{Name: "app-forms-web", Kind: "app", Target: "http://127.0.0.1:4323"},
	})
	mustOK(t, err)
	mustOK(t, writeBrowserConfig(root, "apps.json", apps))
	mustOK(t, writeBrowserAuthority(root, browserRuntimeRequest{SessionID: "owned-browser-config", ExpiresAt: time.Now().Add(25 * time.Second)}))
	for path, mode := range map[string]os.FileMode{
		root: 0700, filepath.Join(root, "config"): 0755,
		filepath.Join(root, "config", "apps.json"): 0444, filepath.Join(root, "config", "authority.json"): 0444,
	} {
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != mode {
			t.Fatalf("browser configuration mode differs: %s want %o: %v", path, mode, err)
		}
	}
	if _, err := readBrowserAuthority(filepath.Join(root, "config", "authority.json")); err != nil {
		t.Fatal("configured browser lease is unreadable", err)
	}
	if native {
		socket := filepath.Join(root, "socket")
		mustOK(t, os.MkdirAll(filepath.Join(socket, "config"), 0755))
		mustOK(t, os.Chown(socket, 1000, 1000))
	}
}
