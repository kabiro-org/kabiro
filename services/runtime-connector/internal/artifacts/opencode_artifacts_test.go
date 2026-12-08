package artifacts

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func mustOK(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func check(t testing.TB, ok bool, args ...any) {
	t.Helper()
	if !ok {
		t.Fatal(args...)
	}
}

func artifactTestRoot(t testing.TB) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	mustOK(t, err)
	return root
}

func writeArtifactFile(t testing.TB, root, name string, contents []byte, mode os.FileMode) {
	t.Helper()
	file := filepath.Join(root, filepath.FromSlash(name))
	mustOK(t, os.MkdirAll(filepath.Dir(file), 0755))
	if info, err := os.Lstat(file); err == nil && info.Mode().IsRegular() {
		mustOK(t, os.Chmod(file, 0600))
	}
	mustOK(t, os.WriteFile(file, contents, mode))
	mustOK(t, os.Chmod(file, mode))
}

func replaceSymlink(t testing.TB, path, target string) {
	t.Helper()
	mustOK(t, os.Remove(path))
	mustOK(t, os.Symlink(target, path))
}

func artifactTestPackage(t testing.TB) (string, []byte) {
	t.Helper()
	root := artifactTestRoot(t)
	for name, content := range map[string]string{
		"server/server.mjs":                                 "throw new Error('do not execute unverified server')",
		"server/config/opencode.json":                       `{"plugins":["-opencode.config.compatibility"]}`,
		"server/config/AGENTS.md":                           "# Fixed runtime policy\n",
		"server/node_modules/pkg/package.json":              `{"name":"pkg","main":"index.js"}`,
		"server/node_modules/pkg/index.js":                  "export const module = 'fixed';",
		"server/node_modules/@native/linux/binding.node":    "\x7fELFowned-native-module",
		"server/node_modules/@opencode/server/package.json": `{"name":"@opencode/server","version":"2.3.2"}`,
		"glibc/bun": "owned-glibc-bun", "musl/bun": "owned-musl-bun",
	} {
		mode := os.FileMode(0644)
		if strings.HasSuffix(name, "/bun") {
			mode = 0555
		}
		writeArtifactFile(t, root, name, []byte(content), mode)
	}
	mustOK(t, os.Mkdir(filepath.Join(root, "server/node_modules/.bin"), 0755))
	mustOK(t, os.Symlink("../pkg/index.js", filepath.Join(root, "server/node_modules/.bin/helper")))
	mustOK(t, os.Symlink("pkg", filepath.Join(root, "server/node_modules/linked-package")))
	manifest, err := OpenCodeArtifactsManifest(root)
	mustOK(t, err)
	writeArtifactFile(t, root, openCodeArtifactsManifestName, manifest, 0444)
	return root, manifest
}

func artifactTestInstalled(t testing.TB, source string, manifest []byte, libc string) string {
	t.Helper()
	root := artifactTestRoot(t)
	_, err := parseOpenCodeArtifactsManifest(manifest)
	mustOK(t, err)
	mustOK(t, filepath.WalkDir(filepath.Join(source, "server"), func(name string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := os.Lstat(name)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(source, name)
		if err != nil {
			return err
		}
		target := filepath.Join(root, rel)
		switch {
		case info.IsDir():
			if err := os.Mkdir(target, info.Mode().Perm()); err != nil {
				return err
			}
			return os.Chmod(target, info.Mode().Perm())
		case info.Mode().IsRegular():
			content, err := os.ReadFile(name)
			if err != nil {
				return err
			}
			if err := os.WriteFile(target, content, info.Mode().Perm()); err != nil {
				return err
			}
			return os.Chmod(target, info.Mode().Perm())
		case info.Mode()&os.ModeSymlink != 0:
			link, err := os.Readlink(name)
			if err != nil {
				return err
			}
			return os.Symlink(link, target)
		default:
			return errOpenCodeArtifacts
		}
	}))
	bun, err := os.ReadFile(filepath.Join(source, libc, "bun"))
	mustOK(t, err)
	writeArtifactFile(t, root, "bun", bun, 0555)
	return root
}

func TestOpenCodeArtifactsManifestIsCompleteCanonicalAndDeterministic(t *testing.T) {
	first, manifest := artifactTestPackage(t)
	second, another := artifactTestPackage(t)
	check(t, bytes.Equal(manifest, another), "creation order/root changed manifest")
	mustOK(t, filepath.WalkDir(second, func(name string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := os.Lstat(name)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return err
		}
		return os.Chtimes(name, time.Unix(1, 0), time.Unix(1, 0))
	}))
	another, err := OpenCodeArtifactsManifest(second)
	check(t, err == nil && bytes.Equal(manifest, another), "timestamp entered manifest", err)
	var parsed openCodeArtifactsManifest
	check(t, json.Unmarshal(manifest, &parsed) == nil && parsed.Version == 1 && len(manifest) < 4096 && !bytes.Contains(manifest, []byte(`"entries"`)) && validOpenCodeArtifactDigest(parsed.Server.SHA256) && parsed.Server.Count >= 3 && parsed.Glibc.SHA256 != parsed.Musl.SHA256, "invalid compact manifest")
	total, err := OpenCodeArtifactsSize(manifest)
	check(t, err == nil && total == parsed.Server.Size+parsed.Glibc.Size+parsed.Musl.Size, "payload size differs", total, err)
	for _, name := range []string{"manifest.json", ".git/kabiro-opencode.db", "admitted-skills/private", "sessions/private", "environment.json"} {
		writeArtifactFile(t, first, name, []byte("private-not-payload"), 0600)
	}
	cur, err := OpenCodeArtifactsManifest(first)
	check(t, err == nil && bytes.Equal(cur, manifest) && !bytes.Contains(cur, []byte("private-not-payload")), "manifest included private sibling", err)
	writeArtifactFile(t, second, "server/server.mjs", []byte("changed final addition"), 0644)
	cur, err = OpenCodeArtifactsManifest(second)
	check(t, err == nil && !bytes.Equal(cur, manifest), "changed server retained identity", err)
}

func TestOpenCodeArtifactsVerifySelectsOnlyTheExpectedInstalledVariant(t *testing.T) {
	source, manifest := artifactTestPackage(t)
	for _, pair := range [][2]string{{"musl", "glibc"}, {"glibc", "musl"}} {
		libc, other := pair[0], pair[1]
		t.Run(libc, func(t *testing.T) {
			root := artifactTestInstalled(t, source, manifest, libc)
			writeArtifactFile(t, root, "manifest.json", []byte("forged marker"), 0666)
			writeArtifactFile(t, root, "glibc/bun", []byte("untrusted spare variant"), 0644)
			writeArtifactFile(t, root, "musl/bun", []byte("untrusted spare variant"), 0644)
			mustOK(t, VerifyOpenCodeArtifacts(root, manifest, libc))
			check(t, VerifyOpenCodeArtifacts(root, manifest, other) != nil, "wrong libc accepted")
			for _, inv := range []string{"", "amd64", "GLIBC", "../musl"} {
				check(t, VerifyOpenCodeArtifacts(root, manifest, inv) != nil, "unknown variant accepted", inv)
			}
		})
	}
}

func TestOpenCodeArtifactsCompactIdentityBindsContentsPathsModesAndLinkTargets(t *testing.T) {
	flipByte := func(t *testing.T, root, name string, mode os.FileMode) {
		c, err := os.ReadFile(filepath.Join(root, name))
		mustOK(t, err)
		c[0] ^= 1
		writeArtifactFile(t, root, name, c, mode)
	}
	for _, tc := range []struct {
		name   string
		isBun  bool
		setup  func(*testing.T, string)
		mutate func(*testing.T, string)
	}{
		{"native-module", false, nil, func(t *testing.T, root string) { flipByte(t, root, "server/node_modules/@native/linux/binding.node", 0644) }},
		{"server-entry", false, nil, func(t *testing.T, root string) { flipByte(t, root, "server/server.mjs", 0644) }},
		{"bun", true, nil, func(t *testing.T, root string) { flipByte(t, root, "musl/bun", 0555) }},
		{"rename", false, nil, func(t *testing.T, root string) { p := filepath.Join(root, "server/node_modules/@native/linux/binding.node"); mustOK(t, os.Rename(p, p+".renamed")) }},
		{"directory-mode", false, nil, func(t *testing.T, root string) { p := filepath.Join(root, "server/config"); mustOK(t, os.Chmod(p, 0555)); t.Cleanup(func() { os.Chmod(p, 0755) }) }},
		{"link-target", false, func(t *testing.T, root string) { c, err := os.ReadFile(filepath.Join(root, "server/node_modules/pkg/index.js")); mustOK(t, err); writeArtifactFile(t, root, "server/node_modules/pkg/other.js", c, 0644) },
			func(t *testing.T, root string) { replaceSymlink(t, filepath.Join(root, "server/node_modules/.bin/helper"), "../pkg/other.js") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, before := artifactTestPackage(t)
			if tc.setup != nil {
				tc.setup(t, root)
				var err error
				before, err = OpenCodeArtifactsManifest(root)
				mustOK(t, err)
			}
			tc.mutate(t, root)
			after, err := OpenCodeArtifactsManifest(root)
			check(t, err == nil && !bytes.Equal(before, after), "changed payload retained identity", err)
			first, _ := parseOpenCodeArtifactsManifest(before)
			second, _ := parseOpenCodeArtifactsManifest(after)
			check(t, first.Server.Count == second.Server.Count && first.Server.Size == second.Server.Size, "count/size changed")
			check(t, !tc.isBun || first.Server == second.Server, "Bun changed server fingerprint")
		})
	}
}

func TestOpenCodeArtifactsVerifyRejectsChangedMissingExtraAndUnsafePayload(t *testing.T) {
	source, manifest := artifactTestPackage(t)
	for _, tc := range []struct {
		name   string
		mutate func(*testing.T, string, string, string)
	}{
		{"native-module", func(t *testing.T, root, _, _ string) { writeArtifactFile(t, root, "server/node_modules/@native/linux/binding.node", []byte("\x7fELFother-native-module"), 0644) }},
		{"bun", func(t *testing.T, root, _, _ string) { writeArtifactFile(t, root, "bun", []byte("other-musl-bun"), 0555) }},
		{"server-entry", func(t *testing.T, root, _, _ string) { writeArtifactFile(t, root, "server/server.mjs", []byte("changed server entry"), 0644) }},
		{"missing-file", func(t *testing.T, _, mod, _ string) { mustOK(t, os.Remove(mod)) }},
		{"missing-directory", func(t *testing.T, root, _, _ string) { mustOK(t, os.RemoveAll(filepath.Join(root, "server/config"))) }},
		{"extra-file", func(t *testing.T, root, _, _ string) { writeArtifactFile(t, root, "server/node_modules/extra.node", []byte("extra"), 0644) }},
		{"extra-directory", func(t *testing.T, root, _, _ string) { mustOK(t, os.Mkdir(filepath.Join(root, "server/extra"), 0755)) }},
		{"changed-mode", func(t *testing.T, _, mod, _ string) { mustOK(t, os.Chmod(mod, 0444)) }},
		{"writable-file", func(t *testing.T, _, mod, _ string) { mustOK(t, os.Chmod(mod, 0666)) }},
		{"writable-directory", func(t *testing.T, root, _, _ string) { mustOK(t, os.Chmod(filepath.Join(root, "server/node_modules"), 0777)) }},
		{"absolute-link", func(t *testing.T, root, _, out string) { replaceSymlink(t, filepath.Join(root, "server/node_modules/.bin/helper"), out) }},
		{"escaping-link", func(t *testing.T, root, _, _ string) { replaceSymlink(t, filepath.Join(root, "server/node_modules/.bin/helper"), "../../../../manifest.json") }},
		{"dangling-link", func(t *testing.T, root, _, _ string) { replaceSymlink(t, filepath.Join(root, "server/node_modules/.bin/helper"), "../pkg/missing") }},
		{"changed-relative-link", func(t *testing.T, root, _, _ string) { replaceSymlink(t, filepath.Join(root, "server/node_modules/.bin/helper"), "../pkg/package.json") }},
		{"server-symlink", func(t *testing.T, root, _, _ string) { mustOK(t, os.RemoveAll(filepath.Join(root, "server"))); mustOK(t, os.Symlink(filepath.Join(source, "server"), filepath.Join(root, "server"))) }},
		{"bun-symlink", func(t *testing.T, root, _, _ string) { replaceSymlink(t, filepath.Join(root, "bun"), filepath.Join(source, "musl/bun")) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := artifactTestInstalled(t, source, manifest, "musl")
			outside := filepath.Join(artifactTestRoot(t), "private-outside-file")
			mustOK(t, os.WriteFile(outside, []byte("private-outside-content"), 0644))
			tc.mutate(t, root, filepath.Join(root, "server/node_modules/@native/linux/binding.node"), outside)
			writeArtifactFile(t, root, "manifest.json", manifest, 0644)
			err := VerifyOpenCodeArtifacts(root, manifest, "musl")
			check(t, err != nil && !strings.Contains(err.Error(), outside) && !strings.Contains(err.Error(), "private-outside"), "unsafe payload accepted or leaked", err)
		})
	}
}

func TestOpenCodeArtifactsManifestRejectsUnsafeSourceTrees(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*testing.T, string, string) string
	}{
		{"missing-server-entry", func(t *testing.T, root, _ string) string { mustOK(t, os.Remove(filepath.Join(root, "server/server.mjs"))); return root }},
		{"empty-bun", func(t *testing.T, root, _ string) string { writeArtifactFile(t, root, "musl/bun", nil, 0555); return root }},
		{"writable", func(t *testing.T, root, mod string) string { mustOK(t, os.Chmod(mod, 0664)); return root }},
		{"setuid", func(t *testing.T, root, mod string) string { mustOK(t, os.Chmod(mod, os.ModeSetuid|0755)); return root }},
		{"fifo", func(t *testing.T, root, _ string) string { mustOK(t, unix.Mkfifo(filepath.Join(root, "server/pipe"), 0600)); return root }},
		{"large-file", func(t *testing.T, root, mod string) string { mustOK(t, os.Truncate(mod, openCodeArtifactsMaxFileBytes+1)); return root }},
		{"extra-variant-file", func(t *testing.T, root, _ string) string { writeArtifactFile(t, root, "glibc/private-data", []byte("not binary payload"), 0600); return root }},
		{"absolute-link", func(t *testing.T, root, _ string) string { mustOK(t, os.Symlink(filepath.Join(root, "server/server.mjs"), filepath.Join(root, "server/absolute"))); return root }},
		{"indirect-escape", func(t *testing.T, root, _ string) string {
			mustOK(t, os.Symlink("../../manifest.json", filepath.Join(root, "server/node_modules/outside")))
			mustOK(t, os.Symlink("node_modules/outside", filepath.Join(root, "server/indirect")))
			return root
		}},
		{"bun-symlink", func(t *testing.T, root, _ string) string { replaceSymlink(t, filepath.Join(root, "glibc/bun"), "../musl/bun"); return root }},
		{"root-symlink", func(t *testing.T, root, _ string) string { link := filepath.Join(artifactTestRoot(t), "alias"); mustOK(t, os.Symlink(root, link)); return link }},
		{"ancestor-symlink", func(t *testing.T, root, _ string) string { link := filepath.Join(artifactTestRoot(t), "ancestor"); mustOK(t, os.Symlink(filepath.Dir(root), link)); return filepath.Join(link, filepath.Base(root)) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, _ := artifactTestPackage(t)
			_, err := OpenCodeArtifactsManifest(tc.mutate(t, root, filepath.Join(root, "server/node_modules/@native/linux/binding.node")))
			check(t, err != nil, "unsafe source tree entered manifest")
		})
	}
}

func TestOpenCodeArtifactsExpectedManifestRejectsMalformedAndUnboundedInputs(t *testing.T) {
	source, manifest := artifactTestPackage(t)
	root := artifactTestInstalled(t, source, manifest, "musl")
	for _, tc := range []struct {
		name   string
		mutate func(*openCodeArtifactsManifest)
		raw    func([]byte) []byte
	}{
		{"version", func(m *openCodeArtifactsManifest) { m.Version++ }, nil},
		{"negative-size", func(m *openCodeArtifactsManifest) { m.Musl.Size = -1 }, nil},
		{"large-size", func(m *openCodeArtifactsManifest) { m.Musl.Size = openCodeArtifactsMaxFileBytes + 1 }, nil},
		{"total-size", func(m *openCodeArtifactsManifest) { m.Server.Size = openCodeArtifactsMaxPayloadBytes }, nil},
		{"unsafe-mode", func(m *openCodeArtifactsManifest) { m.Musl.Mode = 04755 }, nil},
		{"invalid-sha", func(m *openCodeArtifactsManifest) { m.Server.SHA256 = strings.Repeat("A", 64) }, nil},
		{"invalid-count", func(m *openCodeArtifactsManifest) { m.Server.Count = -1 }, nil},
		{"too-many-entries", func(m *openCodeArtifactsManifest) { m.Server.Count = openCodeArtifactsMaxEntries + 1 }, nil},
		{"empty-tree", func(m *openCodeArtifactsManifest) { m.Server.Size = 0 }, nil},
		{"missing-bun", func(m *openCodeArtifactsManifest) { m.Glibc = openCodeArtifactBinary{} }, nil},
		{"unknown-field", nil, func(b []byte) []byte { return bytes.Replace(b, []byte(`{"version":1,`), []byte(`{"private":"not-allowed","version":1,`), 1) }},
		{"duplicate-key", nil, func(b []byte) []byte { return bytes.Replace(b, []byte(`{"version":1,`), []byte(`{"version":0,"version":1,`), 1) }},
		{"trailing-json", nil, func(b []byte) []byte { return append(b, []byte(`{}`)...) }},
		{"too-large", nil, func([]byte) []byte { return bytes.Repeat([]byte(" "), OpenCodeArtifactsManifestMaxBytes+1) }},
		{"legacy-entries", nil, func([]byte) []byte { return []byte(`{"version":1,"entries":[]}`) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var parsed openCodeArtifactsManifest
			mustOK(t, json.Unmarshal(manifest, &parsed))
			if tc.mutate != nil {
				tc.mutate(&parsed)
			}
			content, err := json.Marshal(parsed)
			mustOK(t, err)
			if tc.raw != nil {
				content = tc.raw(content)
			}
			_, szErr := OpenCodeArtifactsSize(content)
			check(t, VerifyOpenCodeArtifacts(root, content, "musl") != nil && szErr != nil, "malformed manifest accepted")
		})
	}
}

func TestOpenCodeArtifactsInternalTreeHashIsSortedAndRejectsDuplicatePaths(t *testing.T) {
	root, _ := artifactTestPackage(t)
	dir, err := openOpenCodeArtifactsRoot(root)
	mustOK(t, err)
	defer dir.Close()
	var scan openCodeArtifactScan
	mustOK(t, scan.server(dir))
	first, err := scan.fingerprint()
	mustOK(t, err)
	sort.Slice(scan.entries, func(i, j int) bool { return scan.entries[i].Path > scan.entries[j].Path })
	second, err := scan.fingerprint()
	check(t, err == nil && first == second, "order changed digest", err)
	scan.entries = append(scan.entries, scan.entries[0])
	_, err = scan.fingerprint()
	check(t, err != nil, "duplicate entry accepted")
}

func BenchmarkOpenCodeArtifactsQualifiedExport(b *testing.B) {
	_, source, _, ok := runtime.Caller(0)
	check(b, ok, "source location unavailable")
	root := filepath.Clean(filepath.Join(filepath.Dir(source), "../../../../.kabiro/test-results/agent-preview-readiness-20261123/packaged-tools-complete"))
	if _, err := os.Stat(root); os.IsNotExist(err) {
		b.Skip("requires the explicitly exported qualified ARM package")
	}
	var manifest []byte
	var err error
	b.ResetTimer()
	started := time.Now()
	for range b.N {
		manifest, err = OpenCodeArtifactsManifest(root)
		mustOK(b, err)
	}
	creation := time.Since(started)
	b.StopTimer()
	parsed, err := parseOpenCodeArtifactsManifest(manifest)
	mustOK(b, err)
	size, err := OpenCodeArtifactsSize(manifest)
	check(b, err == nil && len(manifest) < 4096, "compact manifest invalid", err)
	b.ReportMetric(float64(len(manifest)), "manifest-bytes")
	b.ReportMetric(float64(size), "payload-bytes")
	b.ReportMetric(float64(parsed.Server.Count), "server-entries")
	b.ReportMetric(float64(creation.Milliseconds())/float64(b.N), "creation-ms")
	installed := filepath.Join(root, "bun")
	for _, libc := range []string{"musl", "glibc"} {
		orig, err := os.Stat(filepath.Join(root, libc, "bun"))
		mustOK(b, err)
		mustOK(b, os.Link(filepath.Join(root, libc, "bun"), installed))
		t0 := time.Now()
		verifyErr := VerifyOpenCodeArtifacts(root, manifest, libc)
		elapsed := time.Since(t0)
		cur, sErr := os.Lstat(installed)
		check(b, sErr == nil && os.SameFile(orig, cur), "link identity changed")
		mustOK(b, os.Remove(installed))
		mustOK(b, verifyErr)
		b.ReportMetric(float64(elapsed.Milliseconds()), libc+"-verify-ms")
	}
}

func TestReadOpenCodeArtifactsManifestReturnsCanonicalPublicDigest(t *testing.T) {
	root, manifest := artifactTestPackage(t)
	writeArtifactFile(t, root, openCodeArtifactsManifestName, append(append([]byte(nil), manifest...), '\n'), 0444)
	content, digest, err := ReadOpenCodeArtifactsManifest(root)
	sum := sha256.Sum256(manifest)
	check(t, err == nil && bytes.Equal(content, manifest) && digest == hex.EncodeToString(sum[:]), "manifest digest mismatch", digest, err)
	for _, tc := range []struct {
		name   string
		mutate func(*testing.T, string, string, []byte)
	}{
		{"writable", func(t *testing.T, _, name string, _ []byte) { mustOK(t, os.Chmod(name, 0666)) }},
		{"symlink", func(t *testing.T, _, name string, _ []byte) { mustOK(t, os.Rename(name, name+".other")); mustOK(t, os.Symlink("manifest.json.other", name)) }},
		{"oversized", func(t *testing.T, _, name string, _ []byte) { mustOK(t, os.Chmod(name, 0644)); mustOK(t, os.Truncate(name, OpenCodeArtifactsManifestMaxBytes+1)) }},
		{"malformed", func(t *testing.T, root, _ string, m []byte) { writeArtifactFile(t, root, openCodeArtifactsManifestName, append(m, []byte("{}")...), 0444) }},
		{"missing", func(t *testing.T, _, name string, _ []byte) { mustOK(t, os.Remove(name)) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, m := artifactTestPackage(t)
			tc.mutate(t, root, filepath.Join(root, openCodeArtifactsManifestName), m)
			c, d, err := ReadOpenCodeArtifactsManifest(root)
			check(t, err != nil && c == nil && d == "", "unavailable manifest established identity", d, err)
		})
	}
}

func TestResetOpenCodeArtifactsRemovesOnlyOwnedPayloadWithoutFollowingLinks(t *testing.T) {
	source, manifest := artifactTestPackage(t)
	root := artifactTestInstalled(t, source, manifest, "musl")
	untouched := []string{".git/kabiro-opencode.db", "admitted-skills/skill.md", "sessions/session.db", "manifest.json", "glibc/bun", "musl/bun", "environment.json"}
	for _, name := range untouched {
		writeArtifactFile(t, root, name, []byte("retained private sibling"), 0600)
	}
	outside := artifactTestRoot(t)
	writeArtifactFile(t, outside, "session.db", []byte("retained outside target"), 0600)
	mustOK(t, os.Symlink(outside, filepath.Join(root, "server/outside")))
	mustOK(t, ResetOpenCodeArtifacts(root))
	mustOK(t, ResetOpenCodeArtifacts(root))
	for _, name := range []string{"server", "bun"} {
		_, err := os.Lstat(filepath.Join(root, name))
		check(t, os.IsNotExist(err), "reset retained payload", name)
	}
	for _, name := range untouched {
		c, err := os.ReadFile(filepath.Join(root, name))
		check(t, err == nil && string(c) == "retained private sibling", "reset touched sibling", name)
	}
	c, err := os.ReadFile(filepath.Join(outside, "session.db"))
	check(t, err == nil && string(c) == "retained outside target", "reset followed payload symlink")
	mustOK(t, os.Symlink(outside, filepath.Join(root, "server")))
	mustOK(t, os.Symlink(filepath.Join(outside, "session.db"), filepath.Join(root, "bun")))
	mustOK(t, ResetOpenCodeArtifacts(root))
	_, err = os.Stat(filepath.Join(outside, "session.db"))
	mustOK(t, err)
}

func TestResetOpenCodeArtifactsRefusesRedirectedRootsAndWrongPayloadShapes(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*testing.T, string) string
	}{
		{"root-symlink", func(t *testing.T, orig string) string { a := filepath.Join(artifactTestRoot(t), "alias"); mustOK(t, os.Symlink(orig, a)); return a }},
		{"ancestor-symlink", func(t *testing.T, orig string) string { l := filepath.Join(artifactTestRoot(t), "ancestor"); mustOK(t, os.Symlink(filepath.Dir(orig), l)); return filepath.Join(l, filepath.Base(orig)) }},
		{"writable-root", func(t *testing.T, orig string) string { mustOK(t, os.Chmod(orig, 0777)); return orig }},
		{"bun-directory", func(t *testing.T, orig string) string { mustOK(t, os.Remove(filepath.Join(orig, "bun"))); mustOK(t, os.Mkdir(filepath.Join(orig, "bun"), 0755)); return orig }},
		{"server-file", func(t *testing.T, orig string) string { mustOK(t, os.RemoveAll(filepath.Join(orig, "server"))); writeArtifactFile(t, orig, "server", []byte("not a server tree"), 0644); return orig }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source, manifest := artifactTestPackage(t)
			orig := artifactTestInstalled(t, source, manifest, "musl")
			err := ResetOpenCodeArtifacts(tc.mutate(t, orig))
			_, sErr := os.Lstat(filepath.Join(orig, "server"))
			check(t, err != nil && sErr == nil, "unsafe reset admitted or modified original")
		})
	}
	for _, root := range []string{"/", ".", "../opencode", ""} {
		check(t, ResetOpenCodeArtifacts(root) != nil, "unbounded root accepted", root)
	}
}

func TestResetOpenCodeArtifactsAllowsAnAbsentFirstBootPayloadButNotRedirectedAncestors(t *testing.T) {
	root := artifactTestRoot(t)
	mustOK(t, ResetOpenCodeArtifacts(filepath.Join(root, "missing", "opencode")))
	_, sErr := os.Lstat(filepath.Join(root, "missing"))
	check(t, os.IsNotExist(sErr), "reset created directory")
	alias := filepath.Join(root, "alias")
	mustOK(t, os.Symlink(root, alias))
	check(t, ResetOpenCodeArtifacts(filepath.Join(alias, "missing")) != nil, "absent leaf hid redirected ancestor")
}
