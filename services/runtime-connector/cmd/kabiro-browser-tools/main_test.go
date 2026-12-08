package main

import (
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

func TestResolveModeDispatchesByArgv0OrSubcommand(t *testing.T) {
	cases := []struct {
		name     string
		argv     []string
		wantMode string
		wantArgs []string
		wantOK   bool
	}{
		{
			name:     "symlink native-browser",
			argv:     []string{"/usr/local/bin/kabiro-native-browser"},
			wantMode: modeNativeBrowser,
			wantArgs: []string{},
			wantOK:   true,
		},
		{
			name:     "symlink native-browser preserves extra args for validation",
			argv:     []string{"kabiro-native-browser", "--unexpected"},
			wantMode: modeNativeBrowser,
			wantArgs: []string{"--unexpected"},
			wantOK:   true,
		},
		{
			name:     "symlink browser-worker default",
			argv:     []string{"/usr/local/bin/kabiro-browser-worker"},
			wantMode: modeBrowserWorker,
			wantArgs: []string{},
			wantOK:   true,
		},
		{
			name:     "symlink browser-worker preview",
			argv:     []string{"/usr/local/bin/kabiro-browser-worker", "--preview"},
			wantMode: modeBrowserWorker,
			wantArgs: []string{"--preview"},
			wantOK:   true,
		},
		{
			name:     "symlink recording-encoder",
			argv:     []string{"/usr/local/bin/kabiro-recording-encoder", "-version"},
			wantMode: modeRecordingEncoder,
			wantArgs: []string{"-version"},
			wantOK:   true,
		},
		{
			name:     "subcommand native-browser",
			argv:     []string{"/usr/local/bin/kabiro-browser-tools", "native-browser"},
			wantMode: modeNativeBrowser,
			wantArgs: []string{},
			wantOK:   true,
		},
		{
			name:     "subcommand browser-worker preview",
			argv:     []string{"kabiro-browser-tools", "browser-worker", "--preview"},
			wantMode: modeBrowserWorker,
			wantArgs: []string{"--preview"},
			wantOK:   true,
		},
		{
			name:     "subcommand recording-encoder",
			argv:     []string{"kabiro-browser-tools", "recording-encoder", "-f", "image2pipe", "pipe:1"},
			wantMode: modeRecordingEncoder,
			wantArgs: []string{"-f", "image2pipe", "pipe:1"},
			wantOK:   true,
		},
		{
			name:   "empty argv rejected",
			argv:   nil,
			wantOK: false,
		},
		{
			name:   "missing subcommand rejected",
			argv:   []string{"/usr/local/bin/kabiro-browser-tools"},
			wantOK: false,
		},
		{
			name:   "unknown subcommand rejected",
			argv:   []string{"/usr/local/bin/kabiro-browser-tools", "unknown"},
			wantOK: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mode, args, ok := resolveMode(tc.argv)
			if ok != tc.wantOK || mode != tc.wantMode || !slices.Equal(args, tc.wantArgs) {
				t.Fatalf("resolveMode(%q) = (%q, %q, %v), want (%q, %q, %v)",
					tc.argv, mode, args, ok, tc.wantMode, tc.wantArgs, tc.wantOK)
			}
		})
	}
}

func TestBrowserToolsArgumentRejection(t *testing.T) {
	cases := []struct {
		name     string
		argv     []string
		wantText string
	}{
		{
			name:     "native-browser symlink extra arg",
			argv:     []string{"/usr/local/bin/kabiro-native-browser", "extra"},
			wantText: "native Browser accepts only its fixed Kabiro bootstrap",
		},
		{
			name:     "native-browser subcommand extra arg",
			argv:     []string{"/usr/local/bin/kabiro-browser-tools", "native-browser", "extra"},
			wantText: "native Browser accepts only its fixed Kabiro bootstrap",
		},
		{
			name:     "browser-worker symlink invalid arg",
			argv:     []string{"/usr/local/bin/kabiro-browser-worker", "--invalid"},
			wantText: "browser worker accepts no command arguments",
		},
		{
			name:     "browser-worker subcommand invalid arg",
			argv:     []string{"/usr/local/bin/kabiro-browser-tools", "browser-worker", "--preview", "extra"},
			wantText: "browser worker accepts no command arguments",
		},
		{
			name:     "unknown subcommand",
			argv:     []string{"/usr/local/bin/kabiro-browser-tools", "unknown"},
			wantText: "usage: kabiro-browser-tools <native-browser|browser-worker|recording-encoder> [args...]",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			child := exec.Command(os.Args[0], "-test.run=^TestBrowserToolsCLISubprocess$")
			child.Env = append(os.Environ(), "KABIRO_BROWSER_TOOLS_TEST_ARGV="+strings.Join(tc.argv, "\x1f"))
			output, err := child.CombinedOutput()
			exit, ok := err.(*exec.ExitError)
			if !ok || exit.ExitCode() != 1 || strings.TrimSpace(string(output)) != tc.wantText {
				t.Fatalf("unexpected CLI result: err=%v output=%q want=%q", err, strings.TrimSpace(string(output)), tc.wantText)
			}
		})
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
