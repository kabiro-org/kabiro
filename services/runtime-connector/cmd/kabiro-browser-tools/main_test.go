package main

import (
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

func TestResolveModeAndArgumentRejection(t *testing.T) {
	for _, tc := range []struct {
		argv     []string
		wantMode string
		wantArgs []string
		wantOK   bool
	}{
		{[]string{"/usr/local/bin/kabiro-native-browser"}, modeNativeBrowser, []string{}, true},
		{[]string{"kabiro-native-browser", "--unexpected"}, modeNativeBrowser, []string{"--unexpected"}, true},
		{[]string{"/usr/local/bin/kabiro-browser-worker"}, modeBrowserWorker, []string{}, true},
		{[]string{"/usr/local/bin/kabiro-browser-worker", "--preview"}, modeBrowserWorker, []string{"--preview"}, true},
		{[]string{"/usr/local/bin/kabiro-browser-tools", "native-browser"}, modeNativeBrowser, []string{}, true},
		{[]string{"kabiro-browser-tools", "browser-worker", "--preview"}, modeBrowserWorker, []string{"--preview"}, true},
		{nil, "", nil, false},
		{[]string{"/usr/local/bin/kabiro-browser-tools"}, "", nil, false},
		{[]string{"/usr/local/bin/kabiro-browser-tools", "unknown"}, "", nil, false},
	} {
		mode, args, ok := resolveMode(tc.argv)
		if ok != tc.wantOK || mode != tc.wantMode || !slices.Equal(args, tc.wantArgs) {
			t.Fatalf("resolveMode(%q) = (%q,%q,%v)", tc.argv, mode, args, ok)
		}
	}

	for _, tc := range []struct {
		argv     []string
		wantText string
	}{
		{[]string{"/usr/local/bin/kabiro-native-browser", "extra"}, "native Browser accepts only its fixed Kabiro bootstrap"},
		{[]string{"/usr/local/bin/kabiro-browser-tools", "native-browser", "extra"}, "native Browser accepts only its fixed Kabiro bootstrap"},
		{[]string{"/usr/local/bin/kabiro-browser-worker", "--invalid"}, "browser worker accepts no command arguments"},
		{[]string{"/usr/local/bin/kabiro-browser-tools", "browser-worker", "--preview", "extra"}, "browser worker accepts no command arguments"},
		{[]string{"/usr/local/bin/kabiro-browser-tools", "unknown"}, "usage: kabiro-browser-tools <native-browser|browser-worker> [args...]"},
	} {
		child := exec.Command(os.Args[0], "-test.run=^TestBrowserToolsCLISubprocess$")
		child.Env = append(os.Environ(), "KABIRO_BROWSER_TOOLS_TEST_ARGV="+strings.Join(tc.argv, "\x1f"))
		out, err := child.CombinedOutput()
		if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 1 || strings.TrimSpace(string(out)) != tc.wantText {
			t.Fatalf("argv=%q err=%v out=%q", tc.argv, err, strings.TrimSpace(string(out)))
		}
	}
}

func TestBrowserToolsCLISubprocess(t *testing.T) {
	raw := os.Getenv("KABIRO_BROWSER_TOOLS_TEST_ARGV")
	if raw == "" {
		t.Skip("owned CLI subprocess")
	}
	os.Args = strings.Split(raw, "\x1f")
	main()
}
