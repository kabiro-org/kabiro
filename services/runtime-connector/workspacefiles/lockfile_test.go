package workspacefiles

import (
	"os"
	"path/filepath"
	"testing"
)

func TestComputeLockfileHashAndPreparationHash(t *testing.T) {
	dir := t.TempDir()

	emptyHash, err := ComputeLockfileHash(dir)
	if err != nil {
		t.Fatalf("ComputeLockfileHash on empty dir: %v", err)
	}
	if len(emptyHash) != 64 {
		t.Fatalf("expected 64-char sha256 hex, got %q", emptyHash)
	}
	// Deterministic repeat on empty directory.
	emptyHash2, err := ComputeLockfileHash(dir)
	if err != nil || emptyHash != emptyHash2 {
		t.Fatalf("empty lockfile hash not deterministic: %q vs %q (%v)", emptyHash, emptyHash2, err)
	}

	// Non-lockfiles must not change the hash.
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("hello"), 0644); err != nil {
		t.Fatal(err)
	}
	afterReadme, err := ComputeLockfileHash(dir)
	if err != nil || afterReadme != emptyHash {
		t.Fatalf("non-lockfile changed lockfile hash: %q vs %q (%v)", afterReadme, emptyHash, err)
	}

	// Adding and mutating every supported lockfile changes the hash deterministically.
	for _, tc := range []struct {
		name    string
		content string
	}{
		{"package-lock.json", `{"lockfileVersion":3}`},
		{"bun.lock", `{ "lockfileVersion": 1 }`},
		{"bun.lockb", "binary-lock-v1"},
		{"pnpm-lock.yaml", "lockfileVersion: '9.0'\n"},
		{"yarn.lock", "# yarn lockfile v1\n"},
		{"go.sum", "example.com/mod v1.0.0 h1:abc=\n"},
		{"Cargo.lock", "version = 3\n"},
		{"uv.lock", "version = 1\n"},
		{"poetry.lock", "[[package]]\n"},
		{"requirements.txt", "flask==3.0.0\n"},
		{"Gemfile.lock", "GEM\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := t.TempDir()
			base, err := ComputeLockfileHash(d)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(d, tc.name)
			if err := os.WriteFile(path, []byte(tc.content), 0644); err != nil {
				t.Fatal(err)
			}
			withFile, err := ComputeLockfileHash(d)
			if err != nil {
				t.Fatal(err)
			}
			if withFile == base {
				t.Fatalf("adding %s did not change lockfile hash", tc.name)
			}
			if err := os.WriteFile(path, []byte(tc.content+"-mutated"), 0644); err != nil {
				t.Fatal(err)
			}
			mutated, err := ComputeLockfileHash(d)
			if err != nil {
				t.Fatal(err)
			}
			if mutated == withFile {
				t.Fatalf("mutating %s did not change lockfile hash", tc.name)
			}
		})
	}

	// Preparation hash incorporates both command and lockfile hash.
	prepA := ComputePreparationHash([]string{"bun", "install"}, emptyHash)
	prepB := ComputePreparationHash([]string{"bun", "install", "--frozen-lockfile"}, emptyHash)
	prepC := ComputePreparationHash([]string{"bun", "install"}, "different-lockfile-hash")
	if prepA == prepB || prepA == prepC || prepB == prepC {
		t.Fatalf("preparation hash collided across command/lockfile changes: %q %q %q", prepA, prepB, prepC)
	}
	if got, err := ComputePreparationHashForCheckout(dir, []string{"bun", "install"}); err != nil || got != prepA {
		t.Fatalf("ComputePreparationHashForCheckout mismatch: got %q want %q (%v)", got, prepA, err)
	}
}
