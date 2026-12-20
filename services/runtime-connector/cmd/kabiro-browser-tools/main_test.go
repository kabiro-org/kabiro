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
		{[]string{"/usr/local/bin/kabiro-browser-worker", "--preview"}, modeBrowserWorker, []string{"--preview"}, true},
		{[]string{"/usr/local/bin/kabiro-browser-tools", "native-browser"}, modeNativeBrowser, []string{}, true},
		{[]string{"/usr/local/bin/kabiro-browser-tools", "unknown"}, "", nil, false},
		{nil, "", nil, false},
	} {
		mode, args, ok := resolveMode(tc.argv)
		if ok != tc.wantOK || mode != tc.wantMode || !slices.Equal(args, tc.wantArgs) {
			t.Fatalf("resolveMode(%q) = (%q,%q,%v)", tc.argv, mode, args, ok)
		}
	}
	for _, tc := range [][2]string{
		{"/usr/local/bin/kabiro-native-browser\x1fextra", "native Browser accepts only its fixed Kabiro bootstrap"},
		{"/usr/local/bin/kabiro-browser-worker\x1f--invalid", "browser worker accepts no command arguments"},
		{"/usr/local/bin/kabiro-browser-tools\x1funknown", "usage: kabiro-browser-tools <native-browser|browser-worker> [args...]"},
	} {
		child := exec.Command(os.Args[0], "-test.run=^TestBrowserToolsCLISubprocess$")
		child.Env = append(os.Environ(), "KABIRO_BROWSER_TOOLS_TEST_ARGV="+tc[0])
		out, err := child.CombinedOutput()
		if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 1 || strings.TrimSpace(string(out)) != tc[1] {
			t.Fatalf("argv=%q err=%v out=%q", tc[0], err, strings.TrimSpace(string(out)))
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
